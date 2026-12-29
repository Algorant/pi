import { execFile } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import type { Model } from "@earendil-works/pi-ai";
import {
	MissingUsageCredentialsError,
	createUsageHttpError,
	formatReset,
	resolvePlan,
	withTimeout,
	type ProviderLimits,
	type RateWindow,
	type ResetGroup,
} from "../shared.ts";

/**
 * Anthropic's OAuth endpoint rejects flat custom tool names, so Pi's local
 * tools travel under an `mcp__pi_cc__` label. The mapping is a prefix rule, not
 * a registry: any flat name that is not a Pi core tool and not an Anthropic
 * typed tool is a Pi custom tool.
 */
export const WIRE_PREFIX = "mcp__pi_cc__";

export const CORE_TOOL_NAMES = new Set([
	"read",
	"write",
	"edit",
	"bash",
	"find",
	"grep",
	"ls",
	"Read",
	"Write",
	"Edit",
	"Bash",
	"Glob",
	"Grep",
	"LS",
]);

/** Names used by Anthropic's typed tools or Claude Code's built-in tools. */
export const ANTHROPIC_TYPED_TOOL_NAMES = new Set([
	"AskUserQuestion",
	"EnterPlanMode",
	"ExitPlanMode",
	"KillShell",
	"NotebookEdit",
	"Skill",
	"Task",
	"TaskOutput",
	"TodoWrite",
	"WebFetch",
	"WebSearch",
	// Anthropic computer-use and typed-tool names are not flat Pi tools.
	"computer",
	"computer_use",
	"computer_20241022",
	"computer_20250124",
	"text_editor",
	"text_editor_20241022",
	"text_editor_20250124",
	"str_replace_editor",
	"str_replace_editor_20250124",
	"bash_20241022",
	"bash_20250124",
]);

export function isMcpToolName(name: string): boolean {
	return name.startsWith("mcp__");
}

/** True for a flat name that Pi owns and Anthropic OAuth will not accept. */
export function isCustomToolName(name: string): boolean {
	return !!name && !CORE_TOOL_NAMES.has(name) && !ANTHROPIC_TYPED_TOOL_NAMES.has(name) && !isMcpToolName(name);
}

export function toWireToolName(name: string): string {
	return isCustomToolName(name) ? `${WIRE_PREFIX}${name}` : name;
}

export function toSourceToolName(name: string): string {
	return name.startsWith(WIRE_PREFIX) ? name.slice(WIRE_PREFIX.length) : name;
}

/**
 * Rewrite bare tool names inside prompt prose. The names come from the live
 * tool list on the same request, so this never drifts from the session.
 */
export function rewriteCustomToolReferences(text: string, names: readonly string[]): string {
	if (!text || names.length === 0) return text;
	const ordered = [...new Set(names)].sort((a, b) => b.length - a.length);
	// File names, hyphenated words, and member access (`docs/mcp.md`,
	// `pi-mcp-adapter`, `tools.read`) are not tool references. Slash-joined
	// names (`worker_handoff/worker_finish`) and a sentence-ending period are.
	const pattern = new RegExp(`(^|[^A-Za-z0-9_.-])(${ordered.join("|")})(?=$|[^A-Za-z0-9_.-]|\\.(?![A-Za-z0-9_]))`, "g");
	return text.replace(pattern, (_match, prefix: string, name: string) => `${prefix}${toWireToolName(name)}`);
}

export function rewritePromptIdentity(text: string): string {
	return text
		.replace(/\bthe\s+pi itself\b/gi, (match) => (match.startsWith("T") ? "The cli itself" : "the cli itself"))
		.replace(/\bpi itself\b/gi, (_match, offset: number, source: string) => {
			const previous = source[offset - 1];
			return previous && previous !== " " ? "cli itself" : "the cli itself";
		})
		.replace(/\bpi \.md files\b/gi, "cli .md files")
		.replace(/\bpi packages\b/gi, "cli packages");
}

export function rewriteOAuthSystemText(text: string, names: readonly string[]): string {
	return rewriteCustomToolReferences(rewritePromptIdentity(text), names);
}

type RecordLike = Record<string, unknown>;

function isRecord(value: unknown): value is RecordLike {
	return !!value && typeof value === "object" && !Array.isArray(value);
}

/**
 * Collect the flat Pi tool names carried by this exact request. Prompt prose is
 * rewritten against the live tool list, so it cannot drift from the session.
 */
function customToolNames(tools: unknown): string[] {
	if (!Array.isArray(tools)) return [];
	const names: string[] = [];
	for (const tool of tools) {
		// Anthropic typed tools (for example computer_use) have their own wire
		// contract. They are not flat Pi tools.
		if (!isRecord(tool) || typeof tool.type === "string" || typeof tool.name !== "string") continue;
		if (isCustomToolName(tool.name)) names.push(tool.name);
	}
	return names;
}

function rewriteSystem(value: unknown, names: readonly string[]): unknown {
	if (typeof value === "string") return rewriteOAuthSystemText(value, names);
	if (!Array.isArray(value)) return value;
	return value.map((block) => {
		if (!isRecord(block) || block.type !== "text" || typeof block.text !== "string") return block;
		return { ...block, text: rewriteOAuthSystemText(block.text, names) };
	});
}

function rewriteToolDefinition(tool: unknown): unknown {
	if (!isRecord(tool)) return tool;
	if (typeof tool.type === "string") return tool;
	if (typeof tool.name !== "string") return tool;
	const name = toWireToolName(tool.name);
	return name === tool.name ? tool : { ...tool, name };
}

function rewriteToolChoice(value: unknown): unknown {
	if (!isRecord(value) || value.type !== "tool" || typeof value.name !== "string") return value;
	return { ...value, name: toWireToolName(value.name) };
}

function rewriteAssistantContent(content: unknown): unknown {
	if (!Array.isArray(content)) return content;
	return content.map((block) => {
		if (!isRecord(block) || block.type !== "tool_use" || typeof block.name !== "string") return block;
		const name = toWireToolName(block.name);
		return name === block.name ? block : { ...block, name };
	});
}

/**
 * Mid-conversation system messages carry prompt-section text plus native
 * `tool_addition`/`tool_removal` references. Both must use the wire names that
 * `tools[]` declares, or Anthropic rejects the reference as an unknown tool.
 */
function rewriteSystemMessageContent(content: unknown, names: readonly string[]): unknown {
	if (!Array.isArray(content)) return content;
	return content.map((block) => {
		if (!isRecord(block)) return block;
		if (block.type === "text" && typeof block.text === "string") {
			return { ...block, text: rewriteOAuthSystemText(block.text, names) };
		}
		if ((block.type === "tool_addition" || block.type === "tool_removal") && isRecord(block.tool) && typeof block.tool.name === "string") {
			const name = toWireToolName(block.tool.name);
			return name === block.tool.name ? block : { ...block, tool: { ...block.tool, name } };
		}
		return block;
	});
}

/**
 * History is immutable and can name tools that were renamed or deleted after
 * the turn was recorded. The prefix rule applies to those names too, so an old
 * transcript stays sendable instead of bricking the session.
 */
function rewriteHistoricalMessage(message: unknown, names: readonly string[]): unknown {
	if (!isRecord(message)) return message;
	if (message.role === "system") {
		const content = rewriteSystemMessageContent(message.content, names);
		return content === message.content ? message : { ...message, content };
	}
	if (message.role !== "assistant") return message;
	const content = rewriteAssistantContent(message.content);
	return content === message.content ? message : { ...message, content };
}

/**
 * Transform only the final Anthropic OAuth request representation.
 * User message content is intentionally never traversed or rewritten.
 */
export function transformOAuthPayload(payload: unknown): unknown {
	if (!isRecord(payload)) return payload;
	const next: RecordLike = { ...payload };
	const names = customToolNames(next.tools);
	if ("system" in next) next.system = rewriteSystem(next.system, names);
	if (Array.isArray(next.tools)) next.tools = next.tools.map(rewriteToolDefinition);
	if ("tool_choice" in next) next.tool_choice = rewriteToolChoice(next.tool_choice);
	if (Array.isArray(next.messages)) next.messages = next.messages.map((message) => rewriteHistoricalMessage(message, names));
	return next;
}

/**
 * Rename an aliased tool call at its source. Pi's Anthropic transport awaits
 * `provider_stream_event` handlers with the raw SSE event before it reads
 * `content_block.name` to create the toolCall, so the call, its dispatch, and
 * its transcript row all start with the flat local name.
 */
export function unaliasStreamEvent(data: unknown): boolean {
	if (!isRecord(data) || data.type !== "content_block_start") return false;
	const block = data.content_block;
	if (!isRecord(block) || block.type !== "tool_use" || typeof block.name !== "string") return false;
	const name = toSourceToolName(block.name);
	if (name === block.name) return false;
	block.name = name;
	return true;
}

/** Display-only unaliasing. It never changes persisted or provider messages. */
export function unaliasDisplayedText(text: string): string {
	if (!text) return text;
	return text.replace(/\bmcp__pi_cc__([A-Za-z0-9_]+)\b/g, (_match, name: string) => name);
}

/**
 * Anthropic rejects a tool_result with `is_error: true` unless all its content is
 * text (400 "all content must be type `text` if `is_error` is true"). Pi keeps
 * images in failed tool results (e.g. a codemode script that called image() and
 * then threw), and every retry resends that history, so one such result breaks
 * the session for good. Replace the non-text parts of error results with a text
 * note before each request; the saved image paths stay in the result's text.
 * Returns the payload unchanged (same object) when nothing needed fixing.
 */
export function textOnlyErrorResults(payload: unknown): unknown {
	const messages = (payload as { messages?: unknown })?.messages;
	if (!Array.isArray(messages)) return payload;
	let changed = false;
	const fixed = messages.map((message: any) => {
		if (!Array.isArray(message?.content)) return message;
		let messageChanged = false;
		const content = message.content.map((block: any) => {
			if (block?.type !== "tool_result" || block.is_error !== true || !Array.isArray(block.content)) return block;
			if (block.content.every((part: any) => part?.type === "text")) return block;
			messageChanged = true;
			return {
				...block,
				content: block.content.map((part: any) => part?.type === "text"
					? part
					: { type: "text", text: `[${part?.type ?? "non-text"} content omitted: Anthropic accepts only text in an error tool result]` }),
			};
		});
		if (!messageChanged) return message;
		changed = true;
		return { ...message, content };
	});
	return changed ? { ...(payload as object), messages: fixed } : payload;
}

export function isAnthropicOAuth(ctx: Pick<ExtensionContext, "model" | "modelRegistry">): boolean {
	const model = ctx.model as Model<any> | undefined;
	return !!model && model.provider === "anthropic" && ctx.modelRegistry.isUsingOAuth(model);
}

export default function registerAnthropic(pi: ExtensionAPI): void {
	let activeOAuth = false;

	const syncActivation = (ctx: Pick<ExtensionContext, "model" | "modelRegistry">): void => {
		activeOAuth = isAnthropicOAuth(ctx);
	};

	pi.on("session_start", (_event, ctx) => {
		syncActivation(ctx);
	});

	pi.on("model_select", (event, ctx) => {
		activeOAuth = isAnthropicOAuth({ model: event.model, modelRegistry: ctx.modelRegistry });
	});

	pi.on("session_shutdown", () => {
		activeOAuth = false;
	});

	pi.on("before_provider_request", (event, ctx) => {
		activeOAuth = isAnthropicOAuth(ctx);
		if ((ctx.model as Model<any> | undefined)?.provider !== "anthropic") return undefined;
		const payload = textOnlyErrorResults(event.payload);
		if (activeOAuth) return transformOAuthPayload(payload);
		return payload === event.payload ? undefined : payload;
	});

	// before_provider_request set activeOAuth for this request's stream.
	pi.on("provider_stream_event", (event) => {
		if (!activeOAuth || event.provider !== "anthropic") return;
		unaliasStreamEvent(event.data);
	});

	pi.registerMarkdownTransformer((markdown, context) => {
		if (!activeOAuth || (context.messageType !== "assistant" && context.messageType !== "assistant-thinking")) {
			return markdown;
		}
		return unaliasDisplayedText(markdown);
	});
}

type AnthropicUsageWindow = {
	utilization?: number;
	resets_at?: string;
};

type AnthropicUsageLimit = {
	percent?: number;
	resets_at?: string;
	is_active?: boolean;
	scope?: { model?: { display_name?: string | null } };
};

type AnthropicResetGrant = {
	label?: unknown;
	clears?: unknown;
	resets_left?: unknown;
	ends_at?: unknown;
	paused?: unknown;
	usable_now?: unknown;
};

type AnthropicCedarEmber = {
	eligible?: unknown;
	grants?: unknown;
};

export type AnthropicUsageResponse = {
	five_hour?: AnthropicUsageWindow | null;
	seven_day?: AnthropicUsageWindow | null;
	seven_day_opus?: AnthropicUsageWindow | null;
	seven_day_sonnet?: AnthropicUsageWindow | null;
	limits?: AnthropicUsageLimit[];
	cedar_ember?: AnthropicCedarEmber | null;
};

function addAnthropicWindow(windows: RateWindow[], label: string, value: AnthropicUsageWindow | null | undefined): void {
	if (!value || typeof value.utilization !== "number" || !Number.isFinite(value.utilization)) return;
	const resetDate = typeof value.resets_at === "string" ? new Date(value.resets_at) : undefined;
	const hasReset = resetDate !== undefined && Number.isFinite(resetDate.getTime());
	windows.push({
		label,
		usedPercent: value.utilization,
		resetDescription: hasReset ? formatReset(resetDate) : undefined,
		resetAt: hasReset ? resetDate.toISOString() : undefined,
	});
}

export function mapAnthropicUsage(data: AnthropicUsageResponse): RateWindow[] {
	const windows: RateWindow[] = [];
	addAnthropicWindow(windows, "5h", data.five_hour);
	addAnthropicWindow(windows, "Week", data.seven_day);
	addAnthropicWindow(windows, "Opus", data.seven_day_opus);
	addAnthropicWindow(windows, "Sonnet", data.seven_day_sonnet);
	if (Array.isArray(data.limits)) {
		for (const limit of data.limits) {
			if (limit?.scope?.model?.display_name !== "Fable" || typeof limit.percent !== "number" || !Number.isFinite(limit.percent)) continue;
			const resetDate = typeof limit.resets_at === "string" ? new Date(limit.resets_at) : undefined;
			const hasReset = resetDate !== undefined && Number.isFinite(resetDate.getTime());
			windows.push({
				label: "Fable",
				usedPercent: limit.percent,
				resetDescription: hasReset ? formatReset(resetDate) : undefined,
				resetAt: hasReset ? resetDate.toISOString() : undefined,
			});
			break;
		}
	}
	return windows;
}

const CLEARS_LABELS = [
	["five_hour", "5h"],
	["seven_day", "Week"],
	["seven_day_overage_included", "Fable"],
] as const;

function plainClears(value: unknown): string[] {
	if (!Array.isArray(value)) return [];
	const labels: string[] = [];
	for (const [token, label] of CLEARS_LABELS) {
		if (value.includes(token)) labels.push(label);
	}
	return labels;
}

/**
 * Reset grants the Claude plan reports (`cedar_ember`), grouped by what they
 * clear: `seven_day` is Full, otherwise `seven_day_overage_included` is Fable,
 * otherwise the grant's own label. Only grants when eligible, not paused,
 * usable now, and with resets left count. Groups are never summed together.
 * `until` is the soonest end in that group.
 */
export function mapAnthropicResets(data: AnthropicUsageResponse): ResetGroup[] | undefined {
	const cedar = data.cedar_ember;
	if (!cedar || typeof cedar !== "object" || cedar.eligible !== true || !Array.isArray(cedar.grants)) return undefined;
	const groups = new Map<string, { available: number; until?: number; clears: string[] }>();
	for (const grant of cedar.grants as AnthropicResetGrant[]) {
		if (!grant || typeof grant !== "object" || grant.paused === true || grant.usable_now !== true) continue;
		const resetsLeft = typeof grant.resets_left === "number" && Number.isFinite(grant.resets_left) ? grant.resets_left : undefined;
		if (resetsLeft === undefined || resetsLeft <= 0) continue;
		const rawClears = Array.isArray(grant.clears) ? grant.clears.filter((clear): clear is string => typeof clear === "string") : [];
		const label = rawClears.includes("seven_day")
			? "Full"
			: rawClears.includes("seven_day_overage_included")
				? "Fable"
				: typeof grant.label === "string" && grant.label.trim()
					? grant.label.trim()
					: "Other";
		let group = groups.get(label);
		if (!group) {
			group = { available: 0, clears: [] };
			groups.set(label, group);
		}
		group.available += resetsLeft;
		const endsAt = typeof grant.ends_at === "string" ? Date.parse(grant.ends_at) : NaN;
		if (Number.isFinite(endsAt) && (group.until === undefined || endsAt < group.until)) group.until = endsAt;
		for (const clear of plainClears(grant.clears)) {
			if (!group.clears.includes(clear)) group.clears.push(clear);
		}
	}
	return [...groups.entries()].map(([label, group]) => ({
		label,
		available: group.available,
		...(group.until === undefined ? {} : { until: new Date(group.until).toISOString() }),
		clears: group.clears,
	}));
}

const execFileAsync = promisify(execFile);

/**
 * Presence comes from `auth.json`; the token itself comes from the model
 * registry, which renews an expired sign-in first (as xAI and Radius do).
 */
async function loadAnthropicToken(ctx: Pick<ExtensionContext, "modelRegistry">): Promise<string | undefined> {
	const envAccessToken = (
		process.env.ANTHROPIC_OAUTH_TOKEN ||
		process.env.ANTHROPIC_ACCESS_TOKEN ||
		process.env.CLAUDE_CODE_OAUTH_TOKEN
	)?.trim();
	if (envAccessToken) return envAccessToken;

	try {
		const authPath = join(getAgentDir(), "auth.json");
		if (!existsSync(authPath)) return undefined;
		if (JSON.parse(readFileSync(authPath, "utf8")).anthropic?.type !== "oauth") return undefined;
	} catch {
		return undefined;
	}
	return (await ctx.modelRegistry.getProviderAuth("anthropic"))?.auth?.apiKey;
}

function parseClaudeCodeVersion(output: string): string | undefined {
	return output.match(/\b(\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?)\b/)?.[1];
}

const readClaudeVersionFile = async (): Promise<string | undefined> => {
	try {
		const data = JSON.parse(await readFile(join(homedir(), ".claude.json"), "utf8"));
		return typeof data.lastOnboardingVersion === "string" ? data.lastOnboardingVersion : undefined;
	} catch {
		return undefined;
	}
};

let cachedClaudeCodeVersion: string | undefined;
let claudeCodeVersionPromise: Promise<void> | undefined;
let claudeCodeVersionResolved = false;

async function resolveClaudeCodeVersion(): Promise<string | undefined> {
	try {
		const { stdout } = await execFileAsync("claude", ["--version"], { encoding: "utf8", timeout: 1000 }) as { stdout: string };
		const version = parseClaudeCodeVersion(stdout);
		if (version) {
			cachedClaudeCodeVersion = version;
			claudeCodeVersionResolved = true;
			return version;
		}
	} catch {
		// Fall through to the cheap local version file.
	}
	try {
		cachedClaudeCodeVersion = await readClaudeVersionFile();
	} catch {
		cachedClaudeCodeVersion = undefined;
	}
	claudeCodeVersionResolved = true;
	return cachedClaudeCodeVersion;
}

function ensureClaudeCodeVersion(): Promise<void> {
	if (claudeCodeVersionResolved) return Promise.resolve();
	if (!claudeCodeVersionPromise) {
		claudeCodeVersionPromise = resolveClaudeCodeVersion()
			.then(() => undefined)
			.catch(() => {
				cachedClaudeCodeVersion = undefined;
			});
	}
	return claudeCodeVersionPromise;
}

async function getAnthropicUserAgent(): Promise<string> {
	const configuredVersion = process.env.CLAUDE_CODE_VERSION?.trim();
	if (!configuredVersion && !cachedClaudeCodeVersion) await ensureClaudeCodeVersion();
	return `claude-cli/${configuredVersion || cachedClaudeCodeVersion || "unknown"} (external, cli)`;
}

/** organization_type "claude_pro" -> "Pro"; "claude_max" with rate_limit_tier "..._max_20x" -> "Max 20x". */
export function mapAnthropicPlan(data: any): string {
	const org = data?.organization;
	const type = typeof org?.organization_type === "string" ? org.organization_type.replace(/^claude_/, "") : "";
	if (!type) throw new Error("no plan in profile");
	const multiple = typeof org.rate_limit_tier === "string" ? org.rate_limit_tier.match(/_(\d+x)$/)?.[1] : undefined;
	return type.charAt(0).toUpperCase() + type.slice(1) + (multiple ? ` ${multiple}` : "");
}

async function getJson(url: string, init: RequestInit, signal: AbortSignal): Promise<any> {
	const res = await fetch(url, { ...init, signal });
	if (!res.ok) throw createUsageHttpError(res);
	return await res.json();
}

export async function refreshQuota(ctx: Pick<ExtensionContext, "modelRegistry">, signal?: AbortSignal): Promise<ProviderLimits> {
	const accessToken = await loadAnthropicToken(ctx);
	if (!accessToken) throw new MissingUsageCredentialsError("anthropic");
	const { signal: bounded, cleanup } = withTimeout(signal);
	try {
		const userAgent = await getAnthropicUserAgent();
		const headers = {
			Authorization: `Bearer ${accessToken}`,
			"anthropic-beta": "oauth-2025-04-20",
			"User-Agent": userAgent,
			"Content-Type": "application/json",
		};
		const res = await fetch("https://api.anthropic.com/api/oauth/usage?cedar_ember=1&skip_spend=1", {
			method: "GET",
			headers,
			signal: bounded,
		});
		if (!res.ok) throw createUsageHttpError(res);
		const data = await res.json() as AnthropicUsageResponse;
		const windows = mapAnthropicUsage(data);
		const resets = mapAnthropicResets(data);
		const plan = await resolvePlan("anthropic", async () => mapAnthropicPlan(await getJson("https://api.anthropic.com/api/oauth/profile", {
			method: "GET",
			headers,
		}, bounded)));
		return { windows, ...(resets ? { resets } : {}), ...plan };
	} finally {
		cleanup();
	}
}

