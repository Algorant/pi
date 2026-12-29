import type { ExtensionAPI, ExtensionContext, Theme } from "@earendil-works/pi-coding-agent";
import { homedir } from "node:os";
import { basename } from "node:path";
import { truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import { CACHE_TTL_MS, formatReset, readCachedProvider, type RateWindow } from "../pi-providers/shared.ts";
import { QUOTA_FEEDS, refreshAllQuotas } from "../pi-providers/index.ts";

export const POWERBAR_METER_WIDTH = 12;
type UsageProvider = "openai" | "anthropic" | "xai" | "radius" | "google-antigravity" | "fireworks";
type LimitState = { status: "idle" | "loading" | "ready" | "error"; windows: RateWindow[]; fetchedAt?: number; error?: string };
type UsageTotals = { input: number; output: number; cost: number };
const USAGE_PROVIDERS = new Set<UsageProvider>(["openai", "anthropic", "google-antigravity", "xai", "radius", "fireworks"]);

// Small helpers carried over from main's quota service and model-alias.
const FIREWORKS_DEEPSEEK_ALIAS = "fireworks/deepseek-v4.1-flash-1214-uf";
const FIREWORKS_DEEPSEEK_TARGET = "fireworks/accounts/fireworks/routers/deepseek-v4p1-flash-1214-ultrafast";
const ALIAS_ENTRIES = [[FIREWORKS_DEEPSEEK_ALIAS, FIREWORKS_DEEPSEEK_TARGET]] as const;
type ModelIdentity = { provider: string; id: string };
type Registry = Pick<ExtensionContext["modelRegistry"], "find">;
function splitModel(value: string): ModelIdentity {
	const separator = value.indexOf("/");
	return { provider: value.slice(0, separator), id: value.slice(separator + 1) };
}
function exactModel(registry: Registry, value: string, where: string): ModelIdentity {
	const expected = splitModel(value);
	const found = registry.find(expected.provider, expected.id);
	if (!found) throw new Error(`${where}: model ${value} is missing from the Pi registry.`);
	if (found.provider !== expected.provider || found.id !== expected.id) throw new Error(`${where}: registry identity collision for ${value}; found ${found.provider}/${found.id}.`);
	return expected;
}
function footerModelName(registry: Registry, model: ModelIdentity | undefined): string | undefined {
	if (!model) return undefined;
	for (const [alias, target] of ALIAS_ENTRIES) {
		const identity = splitModel(target);
		if (model.provider !== identity.provider || model.id !== identity.id) continue;
		const aliasIdentity = splitModel(alias);
		if (registry.find(aliasIdentity.provider, aliasIdentity.id)) return undefined;
		try { exactModel(registry, target, "Powerbar"); } catch { return undefined; }
		return alias;
	}
	return undefined;
}
function modelDisplayName(ctx: ExtensionContext, model: { provider: string; id: string } | undefined): string {
	const alias = footerModelName(ctx.modelRegistry, model ? { provider: model.provider, id: model.id } : undefined);
	if (alias) return alias;
	if (!model) return "no-model";
	const id = model.provider === "fireworks" ? model.id.replace(/^accounts\/fireworks\/(?:routers|models)\//, "") : model.id;
	return model.provider !== "anthropic" && model.provider !== "openai" ? `${model.provider}/${id}` : id;
}
function normalizeTokens(value: string): string[] {
	return value.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim().split(" ").filter(Boolean);
}
function filterPowerbarWindows(windows: RateWindow[]): RateWindow[] {
	return windows.filter((window) => !normalizeTokens(window.label).includes("spark"));
}
function prioritizeModelWindows(windows: RateWindow[], modelId?: string): RateWindow[] {
	if (!modelId || windows.length <= 1) return windows;
	const modelTokens = normalizeTokens(modelId);
	if (modelTokens.length === 0) return windows;
	const matched: RateWindow[] = [];
	const rest: RateWindow[] = [];
	for (const window of windows) {
		const labelTokens = normalizeTokens(window.label);
		const exactMatch = modelTokens.every((token) => labelTokens.includes(token)) && modelTokens.length * 2 > labelTokens.length;
		const familyMatch = !exactMatch && labelTokens.length === 1 && labelTokens.some((token) => modelTokens.includes(token));
		(exactMatch || familyMatch ? matched : rest).push(window);
	}
	return matched.length === 0 || matched.length === windows.length ? windows : [...matched, ...rest];
}
function prioritizeWindowsForModel(windows: RateWindow[], modelId?: string): RateWindow[] {
	const ordered = prioritizeModelWindows(windows, modelId);
	const fable = normalizeTokens(modelId ?? "").includes("fable") ? ordered.filter((window) => window.label === "Fable") : [];
	const core = (["5h", "Week"] as const).flatMap((label) => ordered.filter((window) => window.label === label));
	const prioritized = fable.length > 0
		? [...ordered.filter((window) => window.label === "5h"), ...fable, ...core.filter((window) => window.label !== "5h")]
		: core;
	return [...prioritized, ...ordered.filter((window) => !prioritized.includes(window))];
}
function windowResetText(window: RateWindow, now: number, showSeconds = false): string | undefined {
	return window.resetAt ? formatReset(new Date(window.resetAt), now, showSeconds) : window.resetDescription;
}
const FIVE_HOURS_MS = 5 * 60 * 60_000;
const PLACEHOLDER_DRIFT_MS = 5 * 60_000;
function unusedFiveHourWindow(provider: string, window: RateWindow, fetchedAt: number | undefined, now: number): boolean {
	if (provider !== "google-antigravity" || fetchedAt === undefined || window.usedPercent !== 0 || !window.resetAt) return false;
	if (!window.label.endsWith(" 5h")) return false;
	const resetAt = Date.parse(window.resetAt);
	return Number.isFinite(resetAt) && resetAt > now && Math.abs(resetAt - (fetchedAt + FIVE_HOURS_MS)) <= PLACEHOLDER_DRIFT_MS;
}

/**
 * Session usage is accumulated forward from a cursor instead of rescanned on
 * every paint. SessionManager.getLeafId() guards the shallow getEntries() copy;
 * its tail ID is tracked separately so /tree leaves do not trigger repeat copies.
 */
function createUsageAccumulator() {
	let totals: UsageTotals = { input: 0, output: 0, cost: 0 };
	let cursor = 0;
	let sessionId: string | undefined;
	let lastObservedLeafId: string | null | undefined;
	let lastEntriesTailId: string | undefined;
	return {
		reset() {
			totals = { input: 0, output: 0, cost: 0 };
			cursor = 0;
			sessionId = undefined;
			lastObservedLeafId = undefined;
			lastEntriesTailId = undefined;
		},
		consume(ctx: ExtensionContext): UsageTotals {
			const manager = ctx.sessionManager;
			const currentSessionId = manager.getSessionId();
			const leafId = manager.getLeafId();
			if (sessionId === currentSessionId && leafId === lastObservedLeafId) return totals;
			if (sessionId !== currentSessionId) {
				totals = { input: 0, output: 0, cost: 0 };
				cursor = 0;
				lastEntriesTailId = undefined;
			}
			const entries = manager.getEntries();
			if (entries.length < cursor || (cursor > 0 && entries[cursor - 1]?.id !== lastEntriesTailId)) {
				totals = { input: 0, output: 0, cost: 0 };
				cursor = 0;
			}
			for (let index = cursor; index < entries.length; index += 1) {
				const entry = entries[index];
				if (entry?.type !== "message") continue;
				const message = entry.message;
				if (message.role !== "assistant" && message.role !== "toolResult") continue;
				const usage = message.usage;
				if (!usage) continue;
				totals.input += usage.input ?? 0;
				totals.output += usage.output ?? 0;
				totals.cost += usage.cost?.total ?? 0;
			}
			cursor = entries.length;
			sessionId = currentSessionId;
			lastObservedLeafId = leafId;
			lastEntriesTailId = entries.at(-1)?.id;
			return totals;
		},
	};
}
function formatTokens(count: number): string {
	if (!Number.isFinite(count) || count <= 0) return "0";
	if (count < 1_000) return String(Math.round(count));
	if (count < 10_000) return `${(count / 1_000).toFixed(1)}k`;
	if (count < 1_000_000) return `${Math.round(count / 1_000)}k`;
	return `${(count / 1_000_000).toFixed(1)}M`;
}
function formatCwd(cwd: string): string {
	const home = homedir();
	if (home.length === 0 || home === "/") return cwd;
	if (cwd === home) return "~";
	const prefix = `${home}/`;
	if (cwd.startsWith(prefix)) return `~/${cwd.slice(prefix.length)}`;
	return cwd;
}
function getContextStats(ctx: ExtensionContext): { tokens?: number; percent?: number } | undefined {
	const usage = ctx.getContextUsage?.();
	if (!usage) return undefined;
	const tokens = typeof usage.tokens === "number" ? usage.tokens : undefined;
	const limit = typeof usage.contextWindow === "number" ? usage.contextWindow : undefined;
	const percent = typeof usage.percent === "number" ? usage.percent : tokens && limit ? (tokens / limit) * 100 : undefined;
	if ((tokens === undefined || tokens === 0) && (percent === undefined || percent === 0)) return undefined;
	return { tokens, percent: percent !== undefined && Number.isFinite(percent) ? percent : undefined };
}
function formatContextBar(stats: { tokens?: number; percent?: number } | undefined, theme: Theme, tier: FooterTier): string | undefined {
	if (!stats) return undefined;
	const pct = stats.percent ?? 0;
	const tokenText = stats.tokens !== undefined ? formatTokens(stats.tokens) : "?";
	return [
		theme.fg("dim", tokenText),
		renderMiniBar(pct, theme, tier.barWidth),
		theme.fg(limitColor(pct), tier.wholePercent ? `${Math.round(pct)}%` : `${pct.toFixed(1)}%`),
	].join(" ");
}
function limitColor(pct: number): "muted" | "warning" | "error" {
	if (pct >= 80) return "error";
	if (pct >= 60) return "warning";
	return "muted";
}
function renderMiniBar(pct: number, theme: Theme, width = 8): string {
	const clamped = Math.max(0, Math.min(100, pct));
	const filled = Math.round((clamped / 100) * width);
	const color = limitColor(clamped);
	return theme.fg(color, "█".repeat(filled)) + theme.fg("dim", "░".repeat(width - filled));
}
function shortLimitLabel(label: string): string {
	const window = /(?:^| )(5h|Day|Week|Month|Fable)$/.exec(label)?.[1] ?? label;
	return window === "Week" ? "W" : window;
}
type FooterTier = { barWidth: number; resets: boolean; wholePercent: boolean; tokens: boolean; cost: boolean; cwd: "full" | "basename" | "none" };
const FOOTER_TIERS: readonly FooterTier[] = [
	{ barWidth: POWERBAR_METER_WIDTH, resets: true, wholePercent: false, tokens: true, cost: true, cwd: "full" },
	{ barWidth: 8, resets: false, wholePercent: true, tokens: true, cost: true, cwd: "full" },
	{ barWidth: 8, resets: false, wholePercent: true, tokens: false, cost: true, cwd: "basename" },
	{ barWidth: 4, resets: false, wholePercent: true, tokens: false, cost: false, cwd: "none" },
];
const MAX_POWERBAR_WINDOWS = 2;
function formatLimits(ctx: ExtensionContext, theme: Theme, state: LimitState, tier: FooterTier, separator: string, provider: UsageProvider | undefined): string | undefined {
	if (state.status === "loading" && state.windows.length === 0) return theme.fg("dim", "limits …");
	if (state.status === "error" && state.windows.length === 0) return theme.fg("warning", "limits ?");
	const windows = prioritizeWindowsForModel(filterPowerbarWindows(state.windows), ctx.model?.id).slice(0, MAX_POWERBAR_WINDOWS);
	if (windows.length === 0) return undefined;
	const now = Date.now();
	const rendered = windows.map((window) => {
		const pct = Math.round(window.usedPercent);
		const resetText = unusedFiveHourWindow(provider, window, state.fetchedAt, now)
			? undefined
			: window.resetDescription ?? windowResetText(window, now);
		const reset = tier.resets && resetText ? theme.fg("dim", resetText) : "";
		return [
			theme.fg("dim", shortLimitLabel(window.label)),
			renderMiniBar(pct, theme, tier.barWidth),
			theme.fg(limitColor(pct), `${pct}%`),
			reset,
		].filter(Boolean).join(" ");
	}).join(separator);
	return rendered;
}
let footerStatus: () => string | undefined = () => undefined;
function buildLine(
	pi: ExtensionAPI,
	ctx: ExtensionContext,
	theme: Theme,
	width: number,
	limits: LimitState,
	totals: UsageTotals,
	contextStats: { tokens?: number; percent?: number } | undefined,
	provider: UsageProvider | undefined,
): string {
	if (width <= 1) return " ".slice(0, width);
	const rightGutter = Math.min(3, width - 1);
	const model = ctx.model;
	const modelName = modelDisplayName(ctx, model);
	const thinking = model?.reasoning ? ` · ${pi.getThinkingLevel()}` : "";
	const separator = theme.fg("dim", " │ ");
	const modelText = theme.fg("muted", `${modelName}${thinking}`);
	const cwdBudget = width >= 110 ? 34 : width >= 90 ? 24 : 16;
	const contentWidth = Math.max(0, width - rightGutter);
	const activeLimits = limits;
	// Kept at every width: the rest of the left side gives way first.
	const status = footerStatus();
	const silent = status ? theme.fg("accent", status) : "";
	const silentWidth = silent ? visibleWidth(separator) + visibleWidth(silent) : 0;
	const compose = (tier: FooterTier) => {
		const cwdText = tier.cwd === "full" ? formatCwd(ctx.cwd) : basename(ctx.cwd) || ctx.cwd;
		const identity = [
			theme.fg("accent", "π"),
			tier.cwd === "none" ? "" : theme.fg("dim", truncateToWidth(cwdText, cwdBudget, "…")),
		].filter(Boolean).join(" ");
		const tokenParts: string[] = [];
		if (tier.tokens) tokenParts.push(`↑${formatTokens(totals.input)}`, `↓${formatTokens(totals.output)}`);
		if (tier.cost && totals.cost > 0) tokenParts.push(`$${totals.cost.toFixed(2)}`);
		const tokens = tokenParts.length > 0 ? theme.fg("dim", tokenParts.join(" ")) : "";
		const left = [identity, tokens, formatContextBar(contextStats, theme, tier)].filter(Boolean).join(separator);
		const limitsText = formatLimits(ctx, theme, activeLimits, tier, separator, provider);
		const right = limitsText ? `${limitsText}${separator}${modelText}` : modelText;
		return { left, right };
	};
	const lastTier = FOOTER_TIERS[FOOTER_TIERS.length - 1]!;
	let { left, right } = compose(lastTier);
	for (const tier of FOOTER_TIERS) {
		const candidate = compose(tier);
		if (visibleWidth(candidate.left) + silentWidth + visibleWidth(candidate.right) + 1 <= contentWidth) {
			({ left, right } = candidate);
			break;
		}
	}
	const rightWidth = visibleWidth(right);
	left = truncateToWidth(left, Math.max(0, contentWidth - rightWidth - 1 - silentWidth), "…");
	if (silent) left = [left, silent].filter(Boolean).join(separator);
	const padding = Math.max(1, contentWidth - visibleWidth(left) - rightWidth);
	return `${truncateToWidth(`${left}${" ".repeat(padding)}${right}`, contentWidth)}${" ".repeat(rightGutter)}`;
}
function resolveUsageProvider(ctx: ExtensionContext): UsageProvider | undefined {
	const provider = ctx.model?.provider;
	if (!provider || !USAGE_PROVIDERS.has(provider as UsageProvider)) return undefined;
	const feed = QUOTA_FEEDS.find((candidate) => candidate.provider === provider);
	try { return feed?.configured(ctx) ? provider as UsageProvider : undefined; } catch { return undefined; }
}
/** `status`: a word kept on the footer at every width (Tern passes its Silent mode); nothing by default. */
export function registerPowerbar(pi: ExtensionAPI, status: () => string | undefined = () => undefined) {
	footerStatus = status;
	let currentCtx: ExtensionContext | undefined;
	const limitsByProvider = new Map<UsageProvider, LimitState>();
	const usage = createUsageAccumulator();
	let currentUsageProvider: UsageProvider | undefined;
	let refreshing = false;
	let contextStats: { tokens?: number; percent?: number } | undefined;
	let live = true;
	function getLimitState(provider: UsageProvider | undefined): LimitState {
		if (!provider) return { status: "idle", windows: [] };
		const existing = limitsByProvider.get(provider);
		if (existing) return existing;
		const cached = readCachedProvider(provider);
		const state: LimitState = cached
			? { status: "ready", windows: cached.windows ?? [], ...(cached.fetchedAt !== undefined ? { fetchedAt: cached.fetchedAt } : {}) }
			: { status: "idle", windows: [] };
		limitsByProvider.set(provider, state);
		return state;
	}
	function resolveCurrentUsageProvider(ctx: ExtensionContext): UsageProvider | undefined {
		const next = resolveUsageProvider(ctx);
		if (next !== currentUsageProvider) {
			currentUsageProvider = next;
			limitsByProvider.clear();
		}
		return next;
	}
	function refresh() {
		const ctx = currentCtx;
		if (!ctx) return;
		try { if (!ctx.hasUI) return; } catch (error) {
			if (error instanceof Error && error.message.startsWith("This extension ctx is stale after session replacement or reload.")) return;
			throw error;
		}
		contextStats = getContextStats(ctx);
		resolveCurrentUsageProvider(ctx);
		ctx.ui.setFooter((_tui, theme) => ({
			render(width: number): string[] {
				if (!live) return [""];
				const current = currentCtx;
				if (!current) return [""];
				try {
					const totals = usage.consume(current);
					return [buildLine(pi, current, theme, width, getLimitState(currentUsageProvider), totals, contextStats, currentUsageProvider)];
				} catch {
					return [""];
				}
			},
			invalidate() {},
		}));
	}
	function scheduleLimitRefresh(ctx: ExtensionContext) {
		try {
			const provider = resolveCurrentUsageProvider(ctx);
			if (!provider) return;
			if (process.env.PI_OFFLINE === "1") return;
			if (refreshing) return;
			const feed = QUOTA_FEEDS.find((candidate) => candidate.provider === provider);
			const cached = readCachedProvider(provider);
			const now = Date.now();
			// The widget or another agent may have fetched newer numbers already.
			if (!refreshing && cached?.fetchedAt !== undefined && cached.fetchedAt > (getLimitState(provider).fetchedAt ?? 0)) {
				limitsByProvider.set(provider, { status: "ready", windows: cached.windows, fetchedAt: cached.fetchedAt });
				refresh();
			}
			if (cached?.retryAt !== undefined && cached.retryAt > now) return;
			const maxAgeMs = feed?.minAgeMs ?? CACHE_TTL_MS;
			if (cached?.fetchedAt !== undefined && now - cached.fetchedAt < maxAgeMs) return;
			limitsByProvider.set(provider, { ...getLimitState(provider), status: "loading", error: undefined });
			refresh();
			refreshing = true;
			refreshAllQuotas(ctx)
				.then((results) => {
					for (const result of results) {
						if (!result.configured || !USAGE_PROVIDERS.has(result.provider as UsageProvider)) continue;
						const entry = result.entry;
						const next: LimitState = { status: result.ok ? "ready" : "error", windows: entry?.windows ?? [] };
						if (entry?.fetchedAt !== undefined) next.fetchedAt = entry.fetchedAt;
						if (!result.ok) next.error = result.reason;
						limitsByProvider.set(result.provider as UsageProvider, next);
					}
				})
				.catch((error) => {
					limitsByProvider.set(provider, { ...getLimitState(provider), status: "error", error: error instanceof Error ? error.message : "usage unavailable" });
				})
				.finally(() => { refreshing = false; refresh(); });
		} catch { /* stale ctx after reload */ }
	}
	pi.on("session_start", async (_event, ctx) => {
		currentCtx = ctx;
		usage.reset();
		refresh();
		setTimeout(() => scheduleLimitRefresh(ctx), 0).unref?.();
	});
	pi.on("session_shutdown", async (_event, ctx) => {
		live = false;
		contextStats = undefined;
		try { if (ctx.hasUI) ctx.ui.setFooter(undefined); } catch { /* already replaced */ }
		limitsByProvider.clear();
		usage.reset();
		currentCtx = undefined;
		currentUsageProvider = undefined;
		refreshing = false;
	});
	pi.on("model_select", async (_event, ctx) => {
		currentCtx = ctx;
		refresh();
		scheduleLimitRefresh(ctx);
	});
	for (const eventName of ["thinking_level_select", "message_end", "tool_result", "turn_end"] as const) {
		pi.on(eventName as any, async (_event: unknown, ctx: ExtensionContext) => {
			currentCtx = ctx;
			refresh();
			if (eventName === "message_end" || eventName === "turn_end") scheduleLimitRefresh(ctx);
		});
	}
}
