import { execFile, spawn } from "node:child_process";
import { accessSync, constants as fsConstants, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { MissingCodexLoginError, isCodexLoginNeeded, resolveCodexUsageToken } from "./codex-auth.ts";

/** Seat spend against a dollar allowance, shown beside the percent meter. */
export type SpentMoney = { used: number; allowance: number };

export type RateWindow = {
	label: string;
	usedPercent: number;
	resetDescription?: string;
	resetAt?: string;
	spent?: SpentMoney;
};

export type LimitState = {
	status: "idle" | "loading" | "ready" | "error";
	windows: RateWindow[];
	fetchedAt?: number;
	/** Last fetch attempt reserved before the fetch; cleared by the next success write. */
	attemptedAt?: number;
	/** Absolute retry deadline in epoch milliseconds, shared by CLI, overlay and powerbar. */
	retryAt?: number;
	retrySource?: "retry-after" | "local-backoff";
	planType?: OpenAIPlanType;
	plan?: string;
	planFetchedAt?: number;
	planAttemptedAt?: number;
	planError?: string;
	failureAt?: number;
	error?: string;
};

/** A money figure without a real limit denominator, e.g. spend or usage. */
export type MoneyLine = { label: string; text: string };
/** A meter that always means consumed (B1), carrying an explicit money detail. */
export type BalanceInfo = { usedPercent: number; detail: string };
/**
 * Plan reset grants a provider reports as still available: how many, and the
 * soonest expiry of the counted ones. Grant ids and grant details stay out.
 */
export type ResetCredits = { available: number; until?: string };
export const OPENAI_PLAN_TYPES = ["prolite"] as const;
export type OpenAIPlanType = (typeof OPENAI_PLAN_TYPES)[number];

export function parseOpenAIPlanType(value: unknown): OpenAIPlanType | undefined {
	return typeof value === "string" && (OPENAI_PLAN_TYPES as readonly string[]).includes(value)
		? value as OpenAIPlanType
		: undefined;
}

/** Everything `/limits` renders for one provider. */
export type ProviderLimits = { windows: RateWindow[]; money?: MoneyLine[]; balance?: BalanceInfo; resets?: ResetCredits; planType?: OpenAIPlanType } & PlanInfo;

/**
 * The Claude / Grok plan label is its own read with its own status: `plan` is the
 * last label read, `planFetchedAt` when, and a failed read leaves `planError`
 * (with `planAttemptedAt`) beside the previous label instead of costing the limits.
 */
export type PlanInfo = { plan?: string; planFetchedAt?: number; planAttemptedAt?: number; planError?: string };
const PLAN_LABEL_PROVIDERS = ["anthropic", "xai", "radius"];
const PLAN_OK_MS = 6 * 60 * 60_000;
const PLAN_RETRY_MS = 60 * 60_000;

export function planInfoOf(source: PlanInfo | undefined): PlanInfo {
	if (!source) return {};
	const { plan, planFetchedAt, planAttemptedAt, planError } = source;
	return {
		...(typeof plan === "string" && plan ? { plan } : {}),
		...(typeof planFetchedAt === "number" ? { planFetchedAt } : {}),
		...(typeof planAttemptedAt === "number" ? { planAttemptedAt } : {}),
		...(typeof planError === "string" && planError ? { planError } : {}),
	};
}

function planFieldsFor(provider: string, source: PlanInfo | undefined): PlanInfo {
	return PLAN_LABEL_PROVIDERS.includes(provider) ? planInfoOf(source) : {};
}

export type UsageProvider = "openai" | "anthropic" | "xai" | "radius" | "google-antigravity" | "fireworks";

const CACHE_PATHS: Record<string, string> = {
	openai: join(homedir(), ".pi", "cache", "powerbar-openai-usage.json"),
	anthropic: join(homedir(), ".pi", "cache", "powerbar-anthropic-usage.json"),
	xai: join(homedir(), ".pi", "cache", "powerbar-xai-usage.json"),
	radius: join(homedir(), ".pi", "cache", "powerbar-radius-usage.json"),
	"google-antigravity": join(homedir(), ".pi", "cache", "powerbar-google-antigravity-usage.json"),
	fireworks: join(homedir(), ".pi", "cache", "powerbar-fireworks-usage.json"),
	"opencode-go": join(homedir(), ".pi", "cache", "limits-opencode-go-usage.json"),
	openrouter: join(homedir(), ".pi", "cache", "limits-openrouter-usage.json"),
	baseten: join(homedir(), ".pi", "cache", "limits-baseten-usage.json"),
};
export const CACHE_TTL_MS = 60_000;

function migrateAntigravityCache(): void {
	const oldPath = join(homedir(), ".pi", "cache", "limits-published-google-antigravity.json");
	const newPath = CACHE_PATHS["google-antigravity"]!;
	if (existsSync(oldPath) && !existsSync(newPath)) {
		try {
			const old = JSON.parse(readFileSync(oldPath, "utf8"));
			if (Array.isArray(old.windows) && typeof old.fetchedAt === "number") {
				writeCachePath(newPath, { windows: old.windows, fetchedAt: old.fetchedAt });
			}
		} finally {
			rmSync(oldPath, { force: true });
		}
	} else if (existsSync(oldPath)) {
		rmSync(oldPath, { force: true });
	}
}

const FAILURE_BACKOFF_MS = 5 * 60_000;
const RATE_LIMIT_BACKOFF_MS = 15 * 60_000;
const LIMITS_LOCK_WAIT_SECONDS = 2;
const API_TIMEOUT_MS = 10_000;
const execFileAsync = promisify(execFile);
export const POWERBAR_METER_WIDTH = 12;

/** The plan meter for the active model's provider, or undefined when it has none. */
export function getUsageProvider(ctx: Pick<ExtensionContext, "model" | "modelRegistry">): UsageProvider | undefined {
	if (ctx.model?.provider === "google-antigravity") return "google-antigravity";
	// The active OpenAI route (`openai/*`) draws on the ChatGPT plan and shows the
	// limits-owned Codex-plan meter. The dormant `openai-codex` built-in is no
	// longer an inference route; saved legacy sessions simply show no meter.
	if (ctx.model?.provider === "openai" || ctx.model?.provider === "anthropic") {
		return ctx.model.provider === "anthropic" ? "anthropic" : "openai";
	}
	// xAI subscription meters exist only for Pi-managed OAuth. An account with
	// just an `XAI_API_KEY` is not a plan provider and must not show meters.
	if (ctx.model?.provider === "xai" && hasUsageCredentials("xai")) return "xai";
	// Radius seat meters exist only for Pi-managed OAuth, like xAI.
	if (ctx.model?.provider === "radius" && hasUsageCredentials("radius")) return "radius";
	// The Fireworks meter reads with the registry's configured Fireworks key.
	if (ctx.model?.provider === "fireworks" && ctx.modelRegistry.getProviderAuthStatus("fireworks")?.configured === true) return "fireworks";
	return undefined;
}

export function isTruthyEnvFlag(value: string | undefined): boolean {
	return !!value && ["1", "true", "yes"].includes(value.toLowerCase());
}

function formatReset(date: Date, now = Date.now(), showSeconds = false): string {
	const diffMs = date.getTime() - now;
	if (showSeconds && diffMs < 60_000) return `${Math.max(0, Math.floor(diffMs / 1000))}s`;
	if (diffMs < 0) return "now";
	const diffMins = Math.floor(diffMs / 60_000);
	if (diffMins < 60) return `${diffMins}m`;
	const hours = Math.floor(diffMins / 60);
	const mins = diffMins % 60;
	if (hours < 24) return mins > 0 ? `${hours}h${mins}m` : `${hours}h`;
	const days = Math.floor(hours / 24);
	const remHours = hours % 24;
	return remHours > 0 ? `${days}d${remHours}h` : `${days}d`;
}

/** Outside observations can carry absolute prose; use the timestamp at paint time. */
export function windowResetText(window: RateWindow, now: number, showSeconds = false): string | undefined {
	return window.resetAt ? formatReset(new Date(window.resetAt), now, showSeconds) : window.resetDescription;
}

/** Google rolls an unused Antigravity 5h window's reset forward by a whole window. */
const FIVE_HOURS_MS = 5 * 60 * 60_000;
const PLACEHOLDER_DRIFT_MS = 5 * 60_000;

/** An unused 5h window reports a rolled-forward placeholder instead of a real reset. */
export function unusedFiveHourWindow(provider: string, window: RateWindow, fetchedAt: number | undefined, now: number): boolean {
	if (provider !== "google-antigravity" || fetchedAt === undefined || window.usedPercent !== 0 || !window.resetAt) return false;
	if (!window.label.endsWith(" 5h")) return false;
	const resetAt = Date.parse(window.resetAt);
	return Number.isFinite(resetAt) && resetAt > now && Math.abs(resetAt - (fetchedAt + FIVE_HOURS_MS)) <= PLACEHOLDER_DRIFT_MS;
}

/** Dollar spend for a window, e.g. "$7.09 of $42". */
export function windowSpentText(spent: SpentMoney | undefined, compact = false): string | undefined {
	if (!spent) return undefined;
	const used = `$${spent.used.toFixed(2)}`;
	const allowance = `$${Number.isInteger(spent.allowance) ? spent.allowance.toFixed(0) : spent.allowance.toFixed(2)}`;
	return compact ? `${used}/${allowance}` : `${used} of ${allowance}`;
}

function getWindowLabel(windowSeconds?: number, fallbackWindowSeconds?: number): string {
	const safeWindowSeconds =
		typeof windowSeconds === "number" && windowSeconds > 0
			? windowSeconds
			: typeof fallbackWindowSeconds === "number" && fallbackWindowSeconds > 0
				? fallbackWindowSeconds
				: 0;
	if (!safeWindowSeconds) return "0h";
	const windowHours = Math.round(safeWindowSeconds / 3600);
	if (windowHours >= 144) return "Week";
	if (windowHours >= 24) return "Day";
	return `${windowHours}h`;
}

function pushWindow(
	windows: RateWindow[],
	prefix: string | undefined,
	window: { reset_at?: number; limit_window_seconds?: number; used_percent?: number } | undefined,
	fallbackWindowSeconds?: number,
): void {
	if (!window) return;
	const resetDate = window.reset_at ? new Date(window.reset_at * 1000) : undefined;
	const label = getWindowLabel(window.limit_window_seconds, fallbackWindowSeconds);
	windows.push({
		label: prefix ? `${prefix} ${label}` : label,
		usedPercent: window.used_percent || 0,
		resetDescription: resetDate ? formatReset(resetDate) : undefined,
		resetAt: resetDate?.toISOString(),
	});
}

function addRateWindows(windows: RateWindow[], rateLimit: any, prefix?: string): void {
	pushWindow(windows, prefix, rateLimit?.primary_window, 10_800);
	pushWindow(windows, prefix, rateLimit?.secondary_window, 86_400);
}

function normalizeTokens(value: string): string[] {
	return value.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim().split(" ").filter(Boolean);
}

export function filterPowerbarWindows(windows: RateWindow[]): RateWindow[] {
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
		const exactMatch = modelTokens.every((token) => labelTokens.includes(token))
			&& modelTokens.length * 2 > labelTokens.length;
		// Anthropic's usage endpoint exposes family windows as just "Opus" or
		// "Sonnet", while model ids include the provider and version tokens.
		const familyMatch = !exactMatch
			&& labelTokens.length === 1
			&& labelTokens.some((token) => modelTokens.includes(token));
		(exactMatch || familyMatch ? matched : rest).push(window);
	}
	return matched.length === 0 || matched.length === windows.length ? windows : [...matched, ...rest];
}

/** Provider-wide 5h and Week lead, except a Fable pane prioritizes its own meter. */
export function prioritizeWindowsForModel(windows: RateWindow[], modelId?: string): RateWindow[] {
	const ordered = prioritizeModelWindows(windows, modelId);
	const fable = normalizeTokens(modelId ?? "").includes("fable")
		? ordered.filter((window) => window.label === "Fable")
		: [];
	const core = (["5h", "Week"] as const).flatMap((label) => ordered.filter((window) => window.label === label));
	const prioritized = fable.length > 0
		? [...ordered.filter((window) => window.label === "5h"), ...fable, ...core.filter((window) => window.label !== "5h")]
		: core;
	return [...prioritized, ...ordered.filter((window) => !prioritized.includes(window))];
}

function getAgentDir(): string {
	return process.env.PI_CODING_AGENT_DIR || join(homedir(), ".pi", "agent");
}

function loadAnthropicCredentials(): { accessToken?: string } {
	const envAccessToken = (
		process.env.ANTHROPIC_OAUTH_TOKEN ||
		process.env.ANTHROPIC_ACCESS_TOKEN ||
		process.env.CLAUDE_CODE_OAUTH_TOKEN
	)?.trim();
	if (envAccessToken) return { accessToken: envAccessToken };

	try {
		const authPath = join(getAgentDir(), "auth.json");
		if (!existsSync(authPath)) return {};
		const data = JSON.parse(readFileSync(authPath, "utf8"));
		if (data.anthropic?.access) return { accessToken: data.anthropic.access };
	} catch {
		// Ignore malformed auth files; the UI will show no credentials/error state.
	}
	return {};
}

/**
 * Pi-managed xAI OAuth presence only. An expired-but-refreshable grant counts as
 * configured, because the registry refreshes the token at fetch time and the
 * token itself is never read or copied here. API-key auth (`auth.json`
 * `xai.type=api_key` or an `XAI_API_KEY` env var) is deliberately ignored so an
 * api-key account never selects the plan provider.
 */
function hasXaiOAuth(): boolean {
	try {
		const authPath = join(getAgentDir(), "auth.json");
		if (!existsSync(authPath)) return false;
		const entry = JSON.parse(readFileSync(authPath, "utf8")).xai;
		if (entry?.type !== "oauth") return false;
		return (typeof entry.access === "string" && entry.access.length > 0)
			|| (typeof entry.refresh === "string" && entry.refresh.length > 0);
	} catch {
		// Ignore malformed auth files; the UI will show no credentials/error state.
		return false;
	}
}

/**
 * Pi-managed Radius OAuth only: this is the presence check that selects the
 * meter. The token itself comes from the model registry at fetch time, which
 * runs Pi's own locked OAuth refresh; credentials are never copied out of
 * `auth.json`. An API key or `RADIUS_API_KEY` is not a seat and shows no meter.
 */
function hasRadiusOAuth(): boolean {
	try {
		const authPath = join(getAgentDir(), "auth.json");
		if (!existsSync(authPath)) return false;
		const entry = JSON.parse(readFileSync(authPath, "utf8")).radius;
		return entry?.type === "oauth" && typeof entry.access === "string" && entry.access.length > 0;
	} catch {
		// Ignore malformed auth files; the UI will show no credentials/error state.
		return false;
	}
}

/**
 * Pi-managed plan credentials. Anthropic reads its own token from `auth.json` or
 * the environment; xAI and Radius are presence checks only, because their tokens
 * come from the model registry at fetch time (`getProviderAuth().apiKey` reports
 * OAuth accounts as unconfigured, so a presence check comes first). The OpenAI
 * Codex-plan meter is not one of them: its limits-owned sign-in is checked
 * asynchronously by the SDK (`hasCodexLimitsLogin`), so this reports false for
 * `openai`.
 */
export function hasUsageCredentials(provider: UsageProvider): boolean {
	if (provider === "google-antigravity") return hasAgyBinary();
	if (provider === "anthropic") return !!loadAnthropicCredentials().accessToken;
	if (provider === "xai") return hasXaiOAuth();
	if (provider === "radius") return hasRadiusOAuth();
	return false;
}

function hasAgyBinary(): boolean {
	for (const directory of (process.env.PATH ?? "").split(":")) {
		if (!directory) continue;
		try { accessSync(join(directory, "agy"), fsConstants.X_OK); return true; } catch {}
	}
	return false;
}

migrateAntigravityCache();

/**
 * One window by exact label ("Week": Anthropic seven_day, Codex secondary
 * window; "5h": Anthropic five_hour, Codex primary window; "Fable": the named
 * Anthropic Fable window) when the reading still belongs to the current window,
 * i.e. its reset is in the future. A missing, malformed or already-reset reading
 * is unknown and returns undefined; callers choose which labels to inspect.
 */
export function currentWindowUsage(windows: readonly RateWindow[], label: "Week" | "5h" | "Fable", now = Date.now()): { usedPercent: number; resetDescription: string } | undefined {
	const week = windows.find((window) => window.label === label);
	if (!week || typeof week.usedPercent !== "number" || !Number.isFinite(week.usedPercent) || !week.resetAt) return undefined;
	const resetAt = Date.parse(week.resetAt);
	if (!Number.isFinite(resetAt) || resetAt <= now) return undefined;
	return { usedPercent: week.usedPercent, resetDescription: formatReset(new Date(resetAt)) };
}

/** A stored reset figure is used only when it still carries a real count. */
function resetCreditsOf(value: unknown): ResetCredits | undefined {
	if (!value || typeof value !== "object") return undefined;
	const available = nonNegative((value as { available?: unknown }).available);
	if (available === undefined) return undefined;
	const until = (value as { until?: unknown }).until;
	const expiresAt = typeof until === "string" ? Date.parse(until) : NaN;
	return { available, ...(Number.isFinite(expiresAt) ? { until: new Date(expiresAt).toISOString() } : {}) };
}

export function readCachedLimits(provider: string): (LimitState & Pick<ProviderLimits, "money" | "balance" | "planType" | "resets">) | undefined {
	try {
		const cachePath = CACHE_PATHS[provider];
		if (!cachePath || !existsSync(cachePath)) return undefined;
		const parsed = JSON.parse(readFileSync(cachePath, "utf8"));
		if (!Array.isArray(parsed.windows)) return undefined;
		const planType = provider === "openai" ? parseOpenAIPlanType(parsed.planType) : undefined;
		return {
			status: "ready",
			windows: parsed.windows,
			money: Array.isArray(parsed.money) ? parsed.money : undefined,
			balance: parsed.balance && typeof parsed.balance === "object" ? parsed.balance : undefined,
			resets: resetCreditsOf(parsed.resets),
			...(planType ? { planType } : {}),
			...planFieldsFor(provider, parsed),
			fetchedAt: typeof parsed.fetchedAt === "number" ? parsed.fetchedAt : undefined,
			attemptedAt: typeof parsed.attemptedAt === "number" ? parsed.attemptedAt : undefined,
			failureAt: typeof parsed.failureAt === "number" ? parsed.failureAt : undefined,
			retryAt: typeof parsed.retryAt === "number" ? parsed.retryAt : undefined,
			retrySource: parsed.retrySource === "retry-after" || parsed.retrySource === "local-backoff" ? parsed.retrySource : undefined,
			error: typeof parsed.error === "string" && parsed.error ? parsed.error : undefined,
		};
	} catch {
		return undefined;
	}
}

/** Replace a cache file in one rename so a concurrent reader never sees a partial write. */
function writeCachePath(path: string, content: object): void {
	mkdirSync(join(homedir(), ".pi", "cache"), { recursive: true });
	const temporary = `${path}.${process.pid}.tmp`;
	writeFileSync(temporary, JSON.stringify(content, null, 2) + "\n");
	renameSync(temporary, path);
}

function writeCacheFile(provider: string, content: object): void {
	const path = CACHE_PATHS[provider];
	if (!path) throw new Error(`unknown limits cache provider: ${provider}`);
	writeCachePath(path, content);
}

export function writeCachedLimits(provider: string, data: ProviderLimits): void {
	try {
		const current = readCachedLimits(provider);
		const deadline = current?.retryAt !== undefined && current.retryAt > Date.now()
			? { retryAt: current.retryAt, retrySource: current.retrySource }
			: {};
		const { windows, money, balance, resets } = data;
		const planType = provider === "openai" ? parseOpenAIPlanType(data.planType) : undefined;
		writeCacheFile(provider, { fetchedAt: Date.now(), windows, money, balance, ...(resets ? { resets } : {}), ...(planType ? { planType } : {}), ...planFieldsFor(provider, data), ...deadline });
	} catch {
		// Cache failures should not affect the UI.
	}
}

/**
 * Record a fetch attempt in the provider's existing cache file BEFORE fetching,
 * keeping the last successful fetchedAt/windows/money/balance untouched (a
 * provider never cached gets `attemptedAt` and empty windows only). Nothing is
 * rewritten after the fetch, so a concurrent successful write is never clobbered
 * by a stale copy; the success writer replaces the file without `attemptedAt`.
 * Throws if the marker cannot be stored, so the retry budget is never silently void.
 */
export function reserveLimitsAttempt(provider: string, attemptedAt = Date.now()): void {
	const current = readCachedLimits(provider);
	writeCacheFile(provider, {
		fetchedAt: current?.fetchedAt,
		windows: current?.windows ?? [],
		money: current?.money,
		balance: current?.balance,
		...(current?.resets ? { resets: current.resets } : {}),
		...(provider === "openai" && current?.planType ? { planType: current.planType } : {}),
		...planFieldsFor(provider, current),
		attemptedAt: Math.max(current?.attemptedAt ?? 0, attemptedAt),
		...(current?.failureAt !== undefined ? { failureAt: current.failureAt } : {}),
		...(current?.retryAt !== undefined ? { retryAt: current.retryAt, retrySource: current.retrySource } : {}),
		...(current?.error ? { error: current.error } : {}),
	});
}

function recordLimitsFailure(provider: string, failedAt: number, deadline: { retryAt?: number; retrySource?: "retry-after" | "local-backoff" }, message: string): void {
	const current = readCachedLimits(provider);
	const keepCurrentDeadline = current?.retryAt !== undefined && (deadline.retryAt === undefined || current.retryAt >= deadline.retryAt);
	const retry = keepCurrentDeadline
		? { retryAt: current.retryAt, retrySource: current.retrySource }
		: deadline.retryAt === undefined ? {} : { retryAt: deadline.retryAt, retrySource: deadline.retrySource };
	writeCacheFile(provider, {
		fetchedAt: current?.fetchedAt,
		windows: current?.windows ?? [],
		money: current?.money,
		balance: current?.balance,
		...(current?.resets ? { resets: current.resets } : {}),
		...(provider === "openai" && current?.planType ? { planType: current.planType } : {}),
		...planFieldsFor(provider, current),
		attemptedAt: Math.max(current?.attemptedAt ?? 0, failedAt),
		failureAt: Math.max(current?.failureAt ?? 0, failedAt),
		error: message,
		...retry,
	});
}

class MissingUsageCredentialsError extends Error {
	constructor(provider: UsageProvider) {
		super(`no ${provider} credentials`);
		this.name = "MissingUsageCredentialsError";
	}
}

class UsageHttpError extends Error {
	readonly status: number;
	readonly retryAfterMs?: number;

	constructor(status: number, retryAfterMs?: number, detail?: string) {
		super(detail ? `HTTP ${status}: ${detail}` : `HTTP ${status}`);
		this.name = "UsageHttpError";
		this.status = status;
		this.retryAfterMs = retryAfterMs;
	}
}

function parseRetryAfter(value: string | null): number | undefined {
	if (!value) return undefined;
	const seconds = Number(value.trim());
	if (Number.isFinite(seconds) && seconds >= 0) return seconds * 1000;
	const timestamp = Date.parse(value);
	return Number.isFinite(timestamp) ? Math.max(0, timestamp - Date.now()) : undefined;
}

function createUsageHttpError(response: Response): UsageHttpError {
	return new UsageHttpError(response.status, parseRetryAfter(response.headers.get("Retry-After")));
}

export function getUsageFailureDeadline(error: unknown, failedAt = Date.now()): { retryAt?: number; retrySource?: "retry-after" | "local-backoff" } {
	// Missing or non-limits credentials resolve locally; a sign-in can appear at
	// any later event, so it is retried rather than backed off.
	if (error instanceof MissingUsageCredentialsError || error instanceof MissingCodexLoginError) return {};
	const localDeadline = failedAt + (error instanceof UsageHttpError && error.status === 429 ? RATE_LIMIT_BACKOFF_MS : FAILURE_BACKOFF_MS);
	if (error instanceof UsageHttpError && error.status === 429 && error.retryAfterMs !== undefined) {
		const observedDeadline = failedAt + error.retryAfterMs;
		return observedDeadline > localDeadline
			? { retryAt: observedDeadline, retrySource: "retry-after" }
			: { retryAt: localDeadline, retrySource: "local-backoff" };
	}
	return { retryAt: localDeadline, retrySource: "local-backoff" };
}

export function getUsageFailureRetryAt(error: unknown, failedAt = Date.now()): number | undefined {
	return getUsageFailureDeadline(error, failedAt).retryAt;
}

export class LimitsRefreshBlockedError extends Error {
	constructor(readonly cache: ReturnType<typeof readCachedLimits>) {
		super("provider refresh is before retry-not-before");
		this.name = "LimitsRefreshBlockedError";
	}
}

export class LimitsRefreshContentionError extends Error {
	constructor() {
		super("provider refresh contention");
		this.name = "LimitsRefreshContentionError";
	}
}

export class LimitsRefreshLockError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "LimitsRefreshLockError";
	}
}

export class LimitsRefreshCachedError extends Error {
	constructor(readonly cache: ReturnType<typeof readCachedLimits>) {
		super("provider cache is within max-age");
		this.name = "LimitsRefreshCachedError";
	}
}

/** A flock on the existing cache-directory inode; no lock file or durable state is created. */
async function withLimitsCacheLock<T>(task: () => T | Promise<T>): Promise<T> {
	const directory = join(homedir(), ".pi", "cache");
	try {
		mkdirSync(directory, { recursive: true });
	} catch (error) {
		throw new LimitsRefreshLockError(`Cannot prepare quota cache directory ${directory}: ${error instanceof Error ? error.message : String(error)}`);
	}
	const release = await new Promise<() => void>((resolve, reject) => {
		let child: ReturnType<typeof spawn>;
		try {
			child = spawn("flock", ["-x", "-w", String(LIMITS_LOCK_WAIT_SECONDS), "-E", "75", directory, "sh", "-c", "echo locked; exec cat"], { stdio: ["pipe", "pipe", "pipe"] });
		} catch (error) {
			reject(new LimitsRefreshLockError(`Cannot start flock for quota cache transaction: ${error instanceof Error ? error.message : String(error)}`));
			return;
		}
		let settled = false;
		let stderr = "";
		const finish = (fn: () => void) => { if (settled) return; settled = true; fn(); };
		child.stdout?.on("data", (chunk) => { if (String(chunk).includes("locked")) finish(() => resolve(() => child.stdin?.end())); });
		child.stderr?.on("data", (chunk) => { stderr += String(chunk); });
		child.on("error", (error) => finish(() => reject(new LimitsRefreshLockError(`Cannot start flock for quota cache transaction: ${error.message}`))));
		child.on("close", (code, signal) => finish(() => reject(code === 75
			? new LimitsRefreshContentionError()
			: new LimitsRefreshLockError(`flock could not acquire quota cache transaction (${signal ?? code}): ${stderr.trim() || "no diagnostic output"}`))));
	});
	try { return await task(); } finally { release(); }
}

/** Eligibility plus reservation, provider I/O, and result merge are distinct phases. */
export async function refreshLimitsProvider<T>(
	provider: string,
	fetch: () => Promise<T>,
	onSuccess: (result: T, fetchedAt: number) => void,
	options: { maxAgeMs?: number; force?: boolean; now?: () => number; signal?: AbortSignal } = {},
): Promise<T> {
	const now = options.now ?? Date.now;
	if (options.signal?.aborted) throw options.signal.reason ?? new Error("provider refresh aborted");
	await withLimitsCacheLock(() => {
		if (options.signal?.aborted) throw options.signal.reason ?? new Error("provider refresh aborted");
		const cache = readCachedLimits(provider);
		if (cache?.retryAt !== undefined && cache.retryAt > now()) throw new LimitsRefreshBlockedError(cache);
		if (options.maxAgeMs && !options.force && cache?.fetchedAt !== undefined && cache.fetchedAt <= now() && now() - cache.fetchedAt < options.maxAgeMs) {
			throw new LimitsRefreshCachedError(cache);
		}
		reserveLimitsAttempt(provider, now());
	});
	if (options.signal?.aborted) throw options.signal.reason ?? new Error("provider refresh aborted");
	let result: T;
	try {
		result = await fetch();
	} catch (error) {
		if (!options.signal?.aborted && !isCodexLoginNeeded(error)) {
			await withLimitsCacheLock(() => recordLimitsFailure(provider, now(), getUsageFailureDeadline(error, now()), error instanceof Error ? error.message : String(error)));
		}
		throw error;
	}
	if (!options.signal?.aborted) await withLimitsCacheLock(() => onSuccess(result, now()));
	return result;
}

/**
 * An auth-invalid OpenAI reading must not stay cached and keep gating launches:
 * a failed sign-in or a 401/403 removes only the `openai` cache. Other providers
 * keep their caches and stale-high policy.
 */
async function clearCachedLimits(provider: string): Promise<void> {
	const cachePath = CACHE_PATHS[provider];
	if (!cachePath) return;
	try {
		await withLimitsCacheLock(() => rmSync(cachePath, { force: true }));
	} catch {
		// A cache that cannot be removed is still never treated as authority here.
	}
}

/**
 * The Codex plan reports its reset grants inline in the usage reply as
 * `available_count` (this account reports `applicable_available_count` the same),
 * so the count costs no second request. No end date travels there and the
 * separate credits endpoint returns an empty list on this account, so `until`
 * stays absent rather than guessed.
 */
function mapCodexResets(value: unknown): ResetCredits | undefined {
	if (!value || typeof value !== "object") return undefined;
	const available = nonNegative((value as { available_count?: unknown }).available_count);
	return available === undefined ? undefined : { available };
}

export async function fetchCodexPlanLimits(signal?: AbortSignal): Promise<ProviderLimits> {
	try {
		return await fetchCodexLimitsOnce(signal);
	} catch (error) {
		if (isCodexLoginNeeded(error)) await clearCachedLimits("openai");
		throw error;
	}
}

async function fetchCodexLimitsOnce(signal?: AbortSignal): Promise<ProviderLimits> {
	const accessToken = await resolveCodexUsageToken();
	const controller = new AbortController();
	const abort = () => controller.abort();
	if (signal?.aborted) controller.abort();
	else signal?.addEventListener("abort", abort, { once: true });
	const timeout = setTimeout(() => controller.abort(), API_TIMEOUT_MS);
	try {
		const headers: Record<string, string> = {
			Authorization: `Bearer ${accessToken}`,
			Accept: "application/json",
		};
		const res = await fetch("https://chatgpt.com/backend-api/wham/usage", {
			headers,
			signal: controller.signal,
		});
		if (res.status === 401 || res.status === 403) throw new MissingCodexLoginError();
		if (!res.ok) throw createUsageHttpError(res);
		const data = await res.json() as {
			plan_type?: unknown;
			rate_limit?: unknown;
			additional_rate_limits?: Array<{ limit_name?: string; metered_feature?: string; rate_limit?: unknown }>;
			rate_limit_reset_credits?: unknown;
		};
		const windows: RateWindow[] = [];
		addRateWindows(windows, data.rate_limit);
		if (Array.isArray(data.additional_rate_limits)) {
			for (const entry of data.additional_rate_limits) {
				const prefix = typeof entry.limit_name === "string" && entry.limit_name.trim()
					? entry.limit_name.trim()
					: typeof entry.metered_feature === "string" && entry.metered_feature.trim()
						? entry.metered_feature.trim()
						: "Additional";
				addRateWindows(windows, entry.rate_limit, prefix);
			}
		}
		const planType = parseOpenAIPlanType(data.plan_type);
		const resets = mapCodexResets(data.rate_limit_reset_credits);
		return { windows, ...(resets ? { resets } : {}), ...(planType ? { planType } : {}) };
	} finally {
		clearTimeout(timeout);
		signal?.removeEventListener("abort", abort);
	}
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

export type AnthropicUsageResponse = {
	five_hour?: AnthropicUsageWindow | null;
	seven_day?: AnthropicUsageWindow | null;
	seven_day_opus?: AnthropicUsageWindow | null;
	seven_day_sonnet?: AnthropicUsageWindow | null;
	limits?: AnthropicUsageLimit[];
	cedar_ember?: AnthropicCedarEmber | null;
};

/** One reset grant; only the fields the resets count needs. */
type AnthropicResetGrant = {
	resets_left?: unknown;
	ends_at?: unknown;
	paused?: unknown;
	usable_now?: unknown;
};

type AnthropicCedarEmber = {
	eligible?: unknown;
	grants?: unknown;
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

/**
 * Reset grants the Claude plan reports (`cedar_ember`). Only a usable grant
 * counts: `cedar_ember.eligible` is true, the grant is not `paused`, its
 * `usable_now` is true and it has `resets_left` above zero; `until` is the
 * soonest `ends_at` among those counted grants. A reply with no `cedar_ember`
 * (the endpoint answers null to any other client identity) or `eligible:false`
 * reports nothing at all, never a zero; an eligible reply with no usable grant
 * reports the real 0.
 */
export function mapAnthropicResets(data: AnthropicUsageResponse): ResetCredits | undefined {
	const cedar = data.cedar_ember;
	if (!cedar || typeof cedar !== "object" || cedar.eligible !== true || !Array.isArray(cedar.grants)) return undefined;
	let available = 0;
	let until: number | undefined;
	for (const grant of cedar.grants as AnthropicResetGrant[]) {
		if (!grant || typeof grant !== "object" || grant.paused === true || grant.usable_now !== true) continue;
		const resetsLeft = nonNegative(grant.resets_left);
		if (resetsLeft === undefined || resetsLeft === 0) continue;
		available += resetsLeft;
		const endsAt = typeof grant.ends_at === "string" ? Date.parse(grant.ends_at) : NaN;
		if (Number.isFinite(endsAt) && (until === undefined || endsAt < until)) until = endsAt;
	}
	return { available, ...(until === undefined ? {} : { until: new Date(until).toISOString() }) };
}

function nonNegative(value: unknown): number | undefined {
	return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;
}

/** Shared JSON fetch for api-key pay-as-you-go providers, with size/timeout/abort bounds. */
async function fetchProviderJson(ctx: ExtensionContext, provider: string, url: string, signal?: AbortSignal): Promise<any> {
	const auth = await ctx.modelRegistry.getProviderAuth(provider);
	const apiKey = auth?.auth?.apiKey;
	if (!apiKey) throw new Error(`no ${provider} credentials`);
	const controller = new AbortController();
	const abort = () => controller.abort();
	if (signal?.aborted) controller.abort();
	else signal?.addEventListener("abort", abort, { once: true });
	const timeout = setTimeout(() => controller.abort(), API_TIMEOUT_MS);
	try {
		const headers: Record<string, string> = { Accept: "application/json", Authorization: `Bearer ${apiKey}` };
		for (const [key, value] of Object.entries(auth?.auth?.headers ?? {})) {
			if (typeof value === "string") headers[key] = value;
		}
		const res = await fetch(url, { headers, redirect: "error", signal: controller.signal });
		if (!res.ok) throw createUsageHttpError(res);
		const text = await res.text();
		if (text.length > 1_000_000) throw new Error("response too large");
		return JSON.parse(text);
	} finally {
		clearTimeout(timeout);
		signal?.removeEventListener("abort", abort);
	}
}

/**
 * OpenCode Go is not officially documented but `GET /opencode.ai/zen/go/v1/usage`
 * is live and key-authenticated (the same endpoint opencode-quota reads via the
 * API key). Response: `{ usage: { rolling|weekly|monthly: { status, percent, resetsAt } } }`.
 * An exhausted window reports `status: "rate-limited"` with its percent, so a
 * window is kept whenever it carries a percent, whatever its status.
 */
export function mapOpenCodeGoUsage(data: any, now = Date.now()): ProviderLimits {
	const usage = data?.usage;
	const windows: RateWindow[] = [];
	for (const [label, key] of [["5h", "rolling"], ["Week", "weekly"], ["Month", "monthly"]] as const) {
		const item = usage?.[key];
		const percent = nonNegative(item?.percent);
		if (percent === undefined) continue;
		const resetAt = typeof item.resetsAt === "string" ? Date.parse(item.resetsAt) : NaN;
		windows.push({
			label,
			usedPercent: Math.min(100, percent),
			resetDescription: Number.isFinite(resetAt) ? formatReset(new Date(resetAt), now, true) : undefined,
			resetAt: Number.isFinite(resetAt) ? new Date(resetAt).toISOString() : undefined,
		});
	}
	return { windows };
}

/** Balance renders as consumed (B1): percent used of the limit. Spend renders as money. */
export function mapOpenRouterUsage(data: any): ProviderLimits {
	const d = data?.data ?? data;
	const limit = nonNegative(d?.limit);
	const remaining = nonNegative(d?.limit_remaining);
	const used = nonNegative(d?.usage);
	let balance: BalanceInfo | undefined;
	if (limit !== undefined && limit > 0 && remaining !== undefined) {
		const consumed = Math.max(0, limit - remaining);
		balance = { usedPercent: Math.min(100, (consumed / limit) * 100), detail: `$${consumed.toFixed(2)} of $${limit.toFixed(2)} used` };
	} else if (limit !== undefined && limit > 0 && used !== undefined) {
		balance = { usedPercent: Math.min(100, (used / limit) * 100), detail: `$${used.toFixed(2)} of $${limit.toFixed(2)} used` };
	}
	const parts: string[] = [];
	const daily = nonNegative(d?.usage_daily);
	const weekly = nonNegative(d?.usage_weekly);
	const monthly = nonNegative(d?.usage_monthly);
	if (daily !== undefined) parts.push(`$${daily.toFixed(2)} today`);
	if (weekly !== undefined) parts.push(`$${weekly.toFixed(2)} week`);
	if (monthly !== undefined) parts.push(`$${monthly.toFixed(2)} month`);
	return { windows: [], money: parts.length ? [{ label: "Spend", text: parts.join(" · ") }] : undefined, balance };
}

/** Baseten `/v1/billing/usage_summary`; shape not publicly schematized so read a numeric month total defensively. */
export function mapBasetenUsage(data: any): ProviderLimits {
	const month = data?.month ?? data?.current_month ?? data;
	const total = nonNegative(
		month?.total ?? data?.total_usage ?? data?.month_usage
		?? data?.model_apis_usage?.total ?? data?.dedicated_usage?.total ?? data?.training_usage?.total
		?? data?.usage,
	);
	return { windows: [], money: total !== undefined ? [{ label: "Month usage", text: `$${total.toFixed(2)}` }] : undefined };
}

export async function fetchOpenCodeGoLimits(ctx: ExtensionContext, signal?: AbortSignal): Promise<ProviderLimits> {
	return mapOpenCodeGoUsage(await fetchProviderJson(ctx, "opencode-go", "https://opencode.ai/zen/go/v1/usage", signal));
}

export async function fetchOpenRouterLimits(ctx: ExtensionContext, signal?: AbortSignal): Promise<ProviderLimits> {
	return mapOpenRouterUsage(await fetchProviderJson(ctx, "openrouter", "https://openrouter.ai/api/v1/key", signal));
}

export async function fetchBasetenLimits(ctx: ExtensionContext, signal?: AbortSignal): Promise<ProviderLimits> {
	return mapBasetenUsage(await fetchProviderJson(ctx, "baseten", "https://api.baseten.co/v1/billing/usage_summary", signal));
}

export type ClaudeVersionRunner = () => Promise<{ stdout: string }>;
export type ClaudeVersionFileReader = () => Promise<string | undefined>;

function parseClaudeCodeVersion(output: string): string | undefined {
	return output.match(/\b(\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?)\b/)?.[1];
}

const runClaudeVersion: ClaudeVersionRunner = async () => {
	return await execFileAsync("claude", ["--version"], {
		encoding: "utf8",
		timeout: 1000,
	}) as { stdout: string };
};

const readClaudeVersionFile: ClaudeVersionFileReader = async () => {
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

export async function resolveClaudeCodeVersion(
	run: ClaudeVersionRunner = runClaudeVersion,
	readFallback: ClaudeVersionFileReader = readClaudeVersionFile,
): Promise<string | undefined> {
	try {
		const version = parseClaudeCodeVersion((await run()).stdout);
		if (version) {
			cachedClaudeCodeVersion = version;
			claudeCodeVersionResolved = true;
			return version;
		}
	} catch {
		// Fall through to the cheap local version file.
	}
	try {
		cachedClaudeCodeVersion = await readFallback();
	} catch {
		cachedClaudeCodeVersion = undefined;
	}
	claudeCodeVersionResolved = true;
	return cachedClaudeCodeVersion;
}

/** Test hook: forget the process-wide resolved version so the next call re-resolves. */
export function resetClaudeCodeVersionForTests(): void {
	cachedClaudeCodeVersion = undefined;
	claudeCodeVersionPromise = undefined;
	claudeCodeVersionResolved = false;
}

/**
 * Resolve once per process. Version lookup never rejects into the usage-fetch
 * error path: a failure degrades to `unknown` and must not trigger backoff.
 */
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

/**
 * The plan endpoints answer `cedar_ember` (the reset grants) only to the Claude
 * CLI identity; `claude-code/<v>` gets null there, live-verified. Awaited rather
 * than sync: a bad User-Agent lands in an aggressively
 * rate-limited bucket, so the very first request should not ship `unknown`
 * when a real version is cheaply available. Resolution is async and never
 * blocks the event loop.
 */
async function getAnthropicUserAgent(): Promise<string> {
	const configuredVersion = process.env.CLAUDE_CODE_VERSION?.trim();
	if (!configuredVersion && !cachedClaudeCodeVersion) await ensureClaudeCodeVersion();
	return `claude-cli/${configuredVersion || cachedClaudeCodeVersion || "unknown"} (external, cli)`;
}

/** Whether the plan label needs a read now: missing or past 6h, and not retried within an hour of a failure. */
function planReadDue(cached: PlanInfo | undefined, now = Date.now()): boolean {
	if (cached?.plan && cached.planFetchedAt !== undefined && now - cached.planFetchedAt < PLAN_OK_MS) return false;
	return !(cached?.planError && cached.planAttemptedAt !== undefined && now - cached.planAttemptedAt < PLAN_RETRY_MS);
}

/** Read the plan label when due; a failure is recorded as `planError` and never throws. */
async function resolvePlan(provider: string, read: () => Promise<string>): Promise<PlanInfo> {
	const cached = readCachedLimits(provider);
	if (!planReadDue(cached)) return planInfoOf(cached);
	const attemptedAt = Date.now();
	try {
		const plan = await read();
		return { plan, planFetchedAt: Date.now(), planAttemptedAt: attemptedAt };
	} catch (error) {
		const detail = error instanceof UsageHttpError ? `HTTP ${error.status}` : error instanceof Error ? error.message : "plan unavailable";
		return { ...planInfoOf(cached), planAttemptedAt: attemptedAt, planError: detail };
	}
}

async function getJson(url: string, init: RequestInit, signal: AbortSignal): Promise<any> {
	const res = await fetch(url, { ...init, signal });
	if (!res.ok) throw createUsageHttpError(res);
	return await res.json();
}

/** organization_type "claude_pro" -> "Pro"; "claude_max" with rate_limit_tier "..._max_20x" -> "Max 20x". */
export function mapAnthropicPlan(data: any): string {
	const org = data?.organization;
	const type = typeof org?.organization_type === "string" ? org.organization_type.replace(/^claude_/, "") : "";
	if (!type) throw new Error("no plan in profile");
	const multiple = typeof org.rate_limit_tier === "string" ? org.rate_limit_tier.match(/_(\d+x)$/)?.[1] : undefined;
	return type.charAt(0).toUpperCase() + type.slice(1) + (multiple ? ` ${multiple}` : "");
}

export function mapXaiPlan(data: any): string {
	for (const value of [data?.subscription_tier_display, data?.subscription_tier]) {
		if (typeof value === "string" && value.trim()) return value.trim();
	}
	throw new Error("no plan in settings");
}

export async function fetchAnthropicLimits(signal?: AbortSignal): Promise<ProviderLimits> {
	const { accessToken } = loadAnthropicCredentials();
	if (!accessToken) throw new MissingUsageCredentialsError("anthropic");
	const controller = new AbortController();
	const abort = () => controller.abort();
	if (signal?.aborted) controller.abort();
	else signal?.addEventListener("abort", abort, { once: true });
	const timeout = setTimeout(() => controller.abort(), API_TIMEOUT_MS);
	try {
		const res = await fetch("https://api.anthropic.com/api/oauth/usage?cedar_ember=1&skip_spend=1", {
			method: "GET",
			headers: {
				Authorization: `Bearer ${accessToken}`,
				"anthropic-beta": "oauth-2025-04-20",
				"User-Agent": await getAnthropicUserAgent(),
				"Content-Type": "application/json",
			},
			signal: controller.signal,
		});
		if (!res.ok) throw createUsageHttpError(res);
		const data = await res.json() as AnthropicUsageResponse;
		const windows = mapAnthropicUsage(data);
		const resets = mapAnthropicResets(data);
		const plan = await resolvePlan("anthropic", async () => mapAnthropicPlan(await getJson("https://api.anthropic.com/api/oauth/profile", {
			method: "GET",
			headers: {
				Authorization: `Bearer ${accessToken}`,
				"anthropic-beta": "oauth-2025-04-20",
				"User-Agent": await getAnthropicUserAgent(),
				"Content-Type": "application/json",
			},
		}, controller.signal)));
		return { windows, ...(resets ? { resets } : {}), ...plan };
	} finally {
		clearTimeout(timeout);
	}
}

const XAI_CLI_SETTINGS_URL = "https://cli-chat-proxy.grok.com/v1/settings";
const XAI_CLI_BILLING_URL = "https://cli-chat-proxy.grok.com/v1/billing?format=credits";
const XAI_ERROR_DETAIL_LIMIT = 300;

/**
 * The unofficial cli-chat-proxy accepts the stored bearer token as-is; it needs
 * no client-version branding headers (verified live: every header variant returns
 * 200 with the same payload) and no user id round-trip.
 */
function xaiProxyHeaders(accessToken: string): Record<string, string> {
	return {
		Authorization: `Bearer ${accessToken}`,
		Accept: "application/json",
	};
}

/** A 403 explains itself in the body; that sentence is the error, not the bare code. */
async function xaiHttpError(response: Response): Promise<UsageHttpError> {
	if (response.status !== 403) return createUsageHttpError(response);
	const text = await response.text().catch(() => "");
	let detail = text;
	try {
		const parsed = JSON.parse(text);
		if (typeof parsed?.error === "string") detail = parsed.error;
		else if (typeof parsed?.message === "string") detail = parsed.message;
	} catch {
		// A non-JSON body is already the message.
	}
	const line = detail.replace(/\s+/g, " ").trim().slice(0, XAI_ERROR_DETAIL_LIMIT);
	return new UsageHttpError(403, parseRetryAfter(response.headers.get("Retry-After")), line || undefined);
}

function centsValue(value: unknown): number | undefined {
	if (typeof value === "number") return nonNegative(value);
	if (value && typeof value === "object" && typeof (value as { val?: unknown }).val === "number") {
		return nonNegative((value as { val: number }).val);
	}
	return undefined;
}

function xaiPeriodLabel(type: unknown): string {
	const stem = typeof type === "string" ? type.replace(/^USAGE_PERIOD_TYPE_/i, "").toLowerCase() : "";
	if (stem.includes("week")) return "Week";
	if (stem.includes("month")) return "Month";
	if (stem.includes("day")) return "Day";
	if (stem.includes("hour") || stem.includes("five")) return "5h";
	return "Usage";
}

/**
 * Map the unofficial cli-chat-proxy `billing?format=credits` snapshot to at most
 * one window. The proxy reports a single current period (`USAGE_PERIOD_TYPE_WEEKLY`
 * or `..._MONTHLY`). Unified-billing snapshots omit `creditUsagePercent`; percent
 * falls back to `used / monthlyLimit` when the limit is positive, then to 0% only
 * when the payload's `currentPeriod` contains now (protobuf omits zeroes, so a
 * running period reports no percent at 0% used). An ended period, or a legacy
 * `billingPeriodEnd`-only snapshot, without a percent is unknown: no window, never
 * a fabricated 0%. No second meter is synthesized.
 */
export function mapXaiUsage(data: any, now = Date.now()): RateWindow[] {
	const config = data?.config && typeof data.config === "object" ? data.config : data;
	if (!config || typeof config !== "object") return [];
	const percent = nonNegative(config.creditUsagePercent);
	const monthlyLimit = centsValue(config.monthlyLimit);
	const used = centsValue(config.used);
	const ratio = monthlyLimit !== undefined && monthlyLimit > 0 && used !== undefined
		? (used / monthlyLimit) * 100
		: undefined;
	const period = config.currentPeriod && typeof config.currentPeriod === "object" ? config.currentPeriod : undefined;
	const periodRunning = !!period && Date.parse(period.start) <= now && Date.parse(period.end) > now;
	const usedPercent = percent ?? ratio ?? (periodRunning ? 0 : undefined);
	if (usedPercent === undefined) return [];
	const end = typeof period?.end === "string"
		? period.end
		: typeof config.billingPeriodEnd === "string" ? config.billingPeriodEnd : undefined;
	const resetDate = end ? new Date(end) : undefined;
	const hasReset = resetDate !== undefined && Number.isFinite(resetDate.getTime());
	return [{
		label: xaiPeriodLabel(period?.type),
		usedPercent: Math.min(100, usedPercent),
		resetDescription: hasReset ? formatReset(resetDate) : undefined,
		resetAt: hasReset ? resetDate.toISOString() : undefined,
	}];
}

/**
 * xAI Grok plan meter. The OAuth access token comes from Pi's model registry,
 * which refreshes an expired grant itself (exactly as for Radius); the token is
 * never copied out of `auth.json` here. Meter selection still requires a stored
 * xAI OAuth account (`hasUsageCredentials`), so an API-key account never reaches
 * this unofficial cli-chat-proxy reading.
 */
export async function fetchXaiLimits(ctx: Pick<ExtensionContext, "modelRegistry">, signal?: AbortSignal): Promise<ProviderLimits> {
	const accessToken = (await ctx.modelRegistry.getProviderAuth("xai"))?.auth?.apiKey;
	if (!accessToken) throw new MissingUsageCredentialsError("xai");
	const controller = new AbortController();
	const abort = () => controller.abort();
	if (signal?.aborted) controller.abort();
	else signal?.addEventListener("abort", abort, { once: true });
	const timeout = setTimeout(() => controller.abort(), API_TIMEOUT_MS);
	try {
		const read = async (url: string) => {
			const res = await fetch(url, {
				headers: xaiProxyHeaders(accessToken),
				redirect: "error",
				signal: controller.signal,
			});
			if (!res.ok) throw await xaiHttpError(res);
			return await res.json();
		};
		const windows = mapXaiUsage(await read(XAI_CLI_BILLING_URL));
		const plan = await resolvePlan("xai", async () => mapXaiPlan(await read(XAI_CLI_SETTINGS_URL)));
		return { windows, ...plan };
	} finally {
		clearTimeout(timeout);
		signal?.removeEventListener("abort", abort);
	}
}

const RADIUS_GATEWAY = "https://radius.pi.dev";

function radiusText(value: unknown, what: string): string {
	if (typeof value !== "string" || !value) throw new Error(`no ${what} in Radius response`);
	return value;
}

/**
 * Map the Radius membership + billing reads to the seat's monthly allowance.
 * `Month` is the seat's `used / allowance` (capped at 100; overflow draws on the
 * prepaid balance), carries the dollar spend beside the percent, and resets at
 * `membership.current_period_end`. The plan is the seat's tier label
 * (Light/Pro/Heavy/Max). The prepaid credit balance is a money row. A principal
 * without a seat, or a seat with no positive allowance, fails.
 */
export function mapRadiusUsage(principalId: string, membership: any, billing: any, now = Date.now()): ProviderLimits {
	const seat = Array.isArray(membership?.seats) ? membership.seats.find((candidate: any) => candidate?.principal_id === principalId) : undefined;
	if (!seat) throw new Error("no Radius seat for this account");
	const allowance = nonNegative(seat.allowance);
	const used = nonNegative(seat.used);
	if (allowance === undefined || allowance <= 0 || used === undefined) throw new Error("no Radius seat allowance");
	const end = Date.parse(membership?.membership?.current_period_end);
	const hasReset = Number.isFinite(end);
	const tier = Array.isArray(membership?.tiers) ? membership.tiers.find((candidate: any) => candidate?.id === seat.tier) : undefined;
	const available = nonNegative(billing?.balance?.available);
	return {
		windows: [{
			label: "Month",
			usedPercent: Math.min(100, (used / allowance) * 100),
			resetDescription: hasReset ? formatReset(new Date(end), now) : undefined,
			resetAt: hasReset ? new Date(end).toISOString() : undefined,
			spent: { used, allowance },
		}],
		money: available === undefined ? undefined : [{ label: "Prepaid", text: `$${available.toFixed(2)} available` }],
		...(typeof tier?.label === "string" && tier.label ? { plan: tier.label, planFetchedAt: now } : {}),
	};
}

/**
 * Radius seat meter. The OAuth access token comes from Pi's model registry, which
 * refreshes an expired grant itself (as in a session); `/v1/context` names the
 * organization and principal, `billing/membership` the seat and `billing` the balance.
 */
export async function fetchRadiusLimits(ctx: Pick<ExtensionContext, "modelRegistry">, signal?: AbortSignal): Promise<ProviderLimits> {
	const accessToken = (await ctx.modelRegistry.getProviderAuth("radius"))?.auth?.apiKey;
	if (!accessToken) throw new MissingUsageCredentialsError("radius");
	const controller = new AbortController();
	const abort = () => controller.abort();
	if (signal?.aborted) controller.abort();
	else signal?.addEventListener("abort", abort, { once: true });
	const timeout = setTimeout(() => controller.abort(), API_TIMEOUT_MS);
	try {
		const read = (path: string) => getJson(`${RADIUS_GATEWAY}${path}`, {
			headers: { Authorization: `Bearer ${accessToken}`, Accept: "application/json" },
			redirect: "error",
		}, controller.signal);
		const context = await read("/v1/context");
		const org = encodeURIComponent(radiusText(context?.organization?.id, "organization"));
		const principalId = radiusText(context?.actor?.principal_id, "principal");
		const [membership, billing] = await Promise.all([read(`/v1/organizations/${org}/billing/membership`), read(`/v1/organizations/${org}/billing`)]);
		return mapRadiusUsage(principalId, membership, billing);
	} finally {
		clearTimeout(timeout);
		signal?.removeEventListener("abort", abort);
	}
}

const FIREWORKS_API = "https://api.fireworks.ai";
const FIREWORKS_SOURCE = "Fireworks internal routes";
const FIREWORKS_BODY_LIMIT = 1_000_000;
const FIREWORKS_ID = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const RFC3339 = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/;

/** Any missing or changed field makes the whole Fireworks reading unavailable; nothing is estimated. */
function fireworksUnavailable(reason: string): never {
	throw new Error(`Fireworks usage unavailable: ${reason}`);
}

function fireworksObject(value: unknown, what: string): Record<string, unknown> {
	if (!value || typeof value !== "object" || Array.isArray(value)) fireworksUnavailable(`${what} is not an object`);
	return value as Record<string, unknown>;
}

function fireworksTime(value: unknown, what: string): number {
	const at = typeof value === "string" && RFC3339.test(value) ? Date.parse(value) : NaN;
	if (!Number.isFinite(at)) fireworksUnavailable(`${what} is not an RFC3339 time`);
	return at;
}

function fireworksPercent(value: unknown, what: string): number {
	const percent = nonNegative(value);
	if (percent === undefined) fireworksUnavailable(`${what} is not a non-negative number`);
	return Math.min(100, percent);
}

function fireworksWindow(label: string, usedPercent: number, endAt: number | undefined, now: number): RateWindow {
	return {
		label,
		usedPercent,
		resetDescription: endAt === undefined ? undefined : formatReset(new Date(endAt), now),
		resetAt: endAt === undefined ? undefined : new Date(endAt).toISOString(),
	};
}

/** The one ACTIVE or CANCELING plan; none or several is unavailable. */
export function fireworksActivePlan(plans: unknown): Record<string, unknown> {
	const body = fireworksObject(plans, "nexusPlans response");
	if (!Array.isArray(body.nexusPlans)) fireworksUnavailable("nexusPlans is not an array");
	if (typeof body.nextPageToken === "string" && body.nextPageToken) fireworksUnavailable("nexusPlans has another page");
	const live = body.nexusPlans.filter((plan) => {
		const state = fireworksObject(plan, "plan").state;
		return state === "ACTIVE" || state === "CANCELING";
	});
	if (live.length !== 1) fireworksUnavailable(`${live.length} live Fireworks plans, expected exactly 1`);
	const plan = fireworksObject(live[0], "plan");
	if (typeof plan.overageEnabled !== "boolean") fireworksUnavailable("plan overageEnabled is not a boolean");
	return plan;
}

/** The user id: final segment of the single matching user's `accounts/{a}/users/{u}` name. */
export function fireworksUserId(users: unknown, account: string): string {
	const body = fireworksObject(users, "users response");
	if (!Array.isArray(body.users) || body.users.length !== 1) fireworksUnavailable("users lookup did not return exactly 1 user");
	const name = fireworksObject(body.users[0], "user").name;
	const match = typeof name === "string" ? /^accounts\/([^/]+)\/users\/([^/]+)$/.exec(name) : null;
	if (!match || match[1] !== account || !FIREWORKS_ID.test(match[2]!)) fireworksUnavailable("user name has an unexpected form");
	return match[2]!;
}

/**
 * Map the Fireworks usage reads to display rows. `Month` is `monthly.usedPercent`
 * (0-100) resetting at `monthly.endTime`; `Rolling` appears only when
 * `rollingWindow` is an object with a numeric `usedPercent`. Overage maps the
 * prefixed `overageStatus` enum (ACTIVE allowed, DISABLED off, UNSPECIFIED
 * unconfirmed, anything else unavailable) and adds " · in use" only when ACTIVE
 * and Month or Rolling is at 100% or more;
 * Ultra-fast is shown only while `active` with a future `windowEndTime`. The
 * unofficial internal routes can change without notice: a changed shape throws.
 */
export function mapFireworksNexus(usage: unknown, ultrafast: unknown, now = Date.now()): ProviderLimits {
	const body = fireworksObject(usage, "nexusPlanUsage response");
	const monthly = fireworksObject(body.monthly, "monthly usage");
	const windows = [fireworksWindow("Month", fireworksPercent(monthly.usedPercent, "monthly.usedPercent"), fireworksTime(monthly.endTime, "monthly.endTime"), now)];
	if (body.rollingWindow !== null && body.rollingWindow !== undefined) {
		const rolling = fireworksObject(body.rollingWindow, "rollingWindow");
		const end = rolling.endTime === undefined || rolling.endTime === null ? undefined : fireworksTime(rolling.endTime, "rollingWindow.endTime");
		windows.push(fireworksWindow("Rolling", fireworksPercent(rolling.usedPercent, "rollingWindow.usedPercent"), end, now));
	}
	if (typeof body.overageStatus !== "string") fireworksUnavailable("overageStatus is not a string");
	const status = body.overageStatus;
	const overageLabel: Record<string, string> = { OVERAGE_STATUS_ACTIVE: "allowed", OVERAGE_STATUS_DISABLED: "off", OVERAGE_STATUS_UNSPECIFIED: "unconfirmed" };
	const overage = !Object.hasOwn(overageLabel, status)
		? "unavailable"
		: `${overageLabel[status]}${status === "OVERAGE_STATUS_ACTIVE" && windows.some((window) => window.usedPercent >= 100) ? " · in use" : ""}`;

	const fast = fireworksObject(ultrafast, "nexusUltrafastStatus response");
	if (typeof fast.active !== "boolean" || typeof fast.featureAvailable !== "boolean") fireworksUnavailable("Ultra-fast active/featureAvailable are not booleans");
	const money: MoneyLine[] = [{ label: "Overage", text: overage }];
	if (fast.active) {
		const end = fast.featureAvailable && typeof fast.windowEndTime === "string" && RFC3339.test(fast.windowEndTime) ? Date.parse(fast.windowEndTime) : NaN;
		money.push({ label: "Ultra-fast", text: Number.isFinite(end) && end > now ? `on · until ${new Date(end).toISOString().slice(0, 16).replace("T", " ")} UTC` : "unavailable" });
	}
	money.push({ label: "Source", text: FIREWORKS_SOURCE });
	return { windows, money };
}

/**
 * Fireworks plan meter from five read-only GETs to https://api.fireworks.ai,
 * authenticated with the registry's Fireworks key (memory only, never logged):
 * `/verifyApiKey` (its response headers name the account and developer email),
 * the account's `nexusPlans`, a single-user lookup by that email,
 * `users/{u}/nexusPlanUsage` and `nexusUltrafastStatus`. Every read must be an
 * exact HTTP 200 with the expected shape; a failure is the error, never a
 * fallback or estimate.
 */
export async function fetchFireworksLimits(ctx: Pick<ExtensionContext, "modelRegistry">, signal?: AbortSignal): Promise<ProviderLimits> {
	const apiKey = (await ctx.modelRegistry.getProviderAuth("fireworks"))?.auth?.apiKey;
	if (!apiKey) throw new MissingUsageCredentialsError("fireworks");
	const controller = new AbortController();
	const abort = () => controller.abort();
	if (signal?.aborted) controller.abort();
	else signal?.addEventListener("abort", abort, { once: true });
	const timeout = setTimeout(() => controller.abort(), API_TIMEOUT_MS);
	try {
		const get = async (route: string, path: string): Promise<Response> => {
			const res = await fetch(`${FIREWORKS_API}${path}`, {
				method: "GET",
				headers: { Authorization: `Bearer ${apiKey}`, Accept: "application/json" },
				redirect: "error",
				signal: controller.signal,
			});
			if (!res.ok) throw createUsageHttpError(res);
			if (res.status !== 200) fireworksUnavailable(`${route} returned HTTP ${res.status}`);
			return res;
		};
		const getBody = async (route: string, path: string): Promise<unknown> => {
			const text = await (await get(route, path)).text();
			if (text.length > FIREWORKS_BODY_LIMIT) fireworksUnavailable(`${route} response too large`);
			try { return JSON.parse(text); } catch { return fireworksUnavailable(`${route} is not JSON`); }
		};
		const identity = await get("verifyApiKey", "/verifyApiKey");
		const account = identity.headers.get("x-fireworks-account-id");
		const email = identity.headers.get("x-fireworks-developer-email");
		await identity.body?.cancel();
		if (!account || !FIREWORKS_ID.test(account) || !email) fireworksUnavailable("verifyApiKey did not name the account and developer email");
		const root = `/v1/accounts/${account}`;
		const filter = encodeURIComponent(`email="${email}"`);
		const [plans, users, ultrafast] = await Promise.all([
			getBody("nexusPlans", `${root}/nexusPlans`),
			getBody("users", `${root}/users?filter=${filter}&pageSize=2`),
			getBody("nexusUltrafastStatus", `${root}/nexusUltrafastStatus`),
		]);
		fireworksActivePlan(plans);
		const usage = await getBody("nexusPlanUsage", `${root}/users/${fireworksUserId(users, account)}/nexusPlanUsage`);
		return mapFireworksNexus(usage, ultrafast);
	} finally {
		clearTimeout(timeout);
		controller.abort();
		signal?.removeEventListener("abort", abort);
	}
}
