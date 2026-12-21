import type { ExtensionAPI, ExtensionContext, Theme } from "@earendil-works/pi-coding-agent";
import { homedir } from "node:os";
import { basename } from "node:path";
import { truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import { OPENAI_FAST_STATE_EVENT, type OpenAIFastState } from "../pi-providers/openai/events.ts";
import { QUIET_STATE_EVENT, type QuietState } from "./quiet-mode";
import { footerModelName } from "../pi-providers/model-alias.ts";
import {
	currentWindowUsage, fetchAnthropicLimits, fetchCodexPlanLimits, fetchXaiLimits, fetchRadiusLimits, fetchAntigravityLimits, filterPowerbarWindows, getUsageFailureDeadline, LimitsRefreshBlockedError, LimitsRefreshCachedError, LimitsRefreshContentionError,
	getUsageProvider, isCodexLoginNeeded, planInfoOf, LIMITS_LOGIN_HINT, mapAnthropicUsage, prioritizeWindowsForModel, resetClaudeCodeVersionForTests, resolveClaudeCodeVersion,
	readCachedLimits, refreshLimitsProvider, writeCachedLimits, fetchFireworksLimits, LimitsRefreshLockError, isTruthyEnvFlag, CACHE_TTL_MS, POWERBAR_METER_WIDTH, unusedFiveHourWindow, windowResetText,
	type LimitState, type ProviderLimits, type RateWindow, type UsageProvider,
} from "../pi-providers/quota/index.ts";

export { POWERBAR_METER_WIDTH };

const PLAN_FETCHERS: Record<UsageProvider, (ctx: ExtensionContext, signal?: AbortSignal) => Promise<ProviderLimits | RateWindow[]>> = {
	anthropic: (_ctx, signal) => fetchAnthropicLimits(signal),
	openai: (_ctx, signal) => fetchCodexPlanLimits(signal),
	xai: (ctx, signal) => fetchXaiLimits(ctx, signal),
	radius: (ctx, signal) => fetchRadiusLimits(ctx, signal),
	"google-antigravity": (_ctx, signal) => fetchAntigravityLimits(signal),
	fireworks: (ctx, signal) => fetchFireworksLimits(ctx, signal),
};

type UsageTotals = { input: number; output: number; cost: number };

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
	const percent = typeof usage.percent === "number"
		? usage.percent
		: tokens && limit ? (tokens / limit) * 100 : undefined;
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
	// A pool-qualified window ("Gemini models Week") shows only its window word.
	const window = /(?:^| )(5h|Day|Week|Month|Fable)$/.exec(label)?.[1] ?? label;
	return window === "Week" ? "W" : window;
}

/**
 * Priority ladder: the first tier whose whole line fits is used. Context, 5h,
 * weekly and the model are in every tier; only detail is shed.
 */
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
	if (state.status === "error" && state.windows.length === 0) return theme.fg("warning", state.error === LIMITS_LOGIN_HINT ? LIMITS_LOGIN_HINT : "limits ?");
	const windows = prioritizeWindowsForModel(filterPowerbarWindows(state.windows), ctx.model?.id).slice(0, MAX_POWERBAR_WINDOWS);
	if (windows.length === 0) return undefined;

	const now = Date.now();
	const rendered = windows.map((window) => {
		const pct = Math.round(window.usedPercent);
		// An unused 5h window's reset is Google's rolled-forward placeholder, not a
		// real reset, so it shows no countdown here exactly as /limits shows none.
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

// A footer AI-plan quota bar is never hidden because its reading is old; only an expired reset or no reading removes it. “That should never apply to my footer's quota bar things for ai plans.” CACHE_TTL_MS only throttles refreshes.

function codexWeekLimits(snapshot: LimitState | undefined): LimitState {
	const now = Date.now();
	const fetchedAt = snapshot?.fetchedAt ?? 0;
	const week = snapshot && fetchedAt > 0 && fetchedAt <= now ? currentWindowUsage(snapshot.windows, "Week", now) : undefined;
	if (!week || week.usedPercent < 0 || week.usedPercent > 100) return { status: "idle", windows: [] };
	return { status: "ready", windows: [{ label: "Week", ...week }] };
}

function buildLine(
	pi: ExtensionAPI,
	ctx: ExtensionContext,
	theme: Theme,
	width: number,
	limits: LimitState,
	codexWeekSnapshot: LimitState | undefined,
	fast: OpenAIFastState,
	totals: UsageTotals,
	contextStats: { tokens?: number; percent?: number } | undefined,
	quiet: boolean,
	provider: UsageProvider | undefined,
): string {
	if (width <= 1) return " ".slice(0, width);
	// Herdr repaints a VS16 emoji at the right edge as a monochrome text glyph
	// with only one reserved column. Leave three columns for this footer.
	const rightGutter = Math.min(3, width - 1);
	const model = ctx.model;
	const modelId = model?.id ?? "no-model";
	const alias = footerModelName(ctx.modelRegistry, model ? { provider: model.provider, id: model.id } : undefined);
	const modelName = alias ?? (model && model.provider !== "anthropic" && model.provider !== "openai" ? `${model.provider}/${modelId}` : modelId);
	const thinking = model?.reasoning ? ` · ${pi.getThinkingLevel()}` : "";
	const fastIndicator = fast.enabled && fast.eligible ? " ⚡️" : "";

	const separator = theme.fg("dim", " │ ");
	const modelText = `${theme.fg("muted", `${modelName}${thinking}`)}${fastIndicator}`;
	const cwdBudget = width >= 110 ? 34 : width >= 90 ? 24 : 16;
	const contentWidth = Math.max(0, width - rightGutter);
	const codexWeek = model?.provider === "openai-codex" ? codexWeekLimits(codexWeekSnapshot) : undefined;
	const activeLimits = codexWeek ?? limits;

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
		const quietLabel = quiet ? theme.fg("accent", "Quiet") : "";
		const left = [identity, tokens, formatContextBar(contextStats, theme, tier), quietLabel].filter(Boolean).join(separator);
		const limitsText = formatLimits(ctx, theme, activeLimits, tier, separator, provider);
		const right = limitsText ? `${limitsText}${separator}${modelText}` : modelText;
		return { left, right };
	};

	const lastTier = FOOTER_TIERS[FOOTER_TIERS.length - 1]!;
	let { left, right } = compose(lastTier);
	for (const tier of FOOTER_TIERS) {
		const candidate = compose(tier);
		if (visibleWidth(candidate.left) + visibleWidth(candidate.right) + 1 <= contentWidth) {
			({ left, right } = candidate);
			break;
		}
	}
	const rightWidth = visibleWidth(right);
	// Narrower than the last tier: keep quota meters and model, clip the left side.
	left = truncateToWidth(left, Math.max(0, contentWidth - rightWidth - 1), "…");
	const padding = Math.max(1, contentWidth - visibleWidth(left) - rightWidth);
	return `${truncateToWidth(`${left}${" ".repeat(padding)}${right}`, contentWidth)}${" ".repeat(rightGutter)}`;
}

export function registerPowerbar(pi: ExtensionAPI) {
	let currentCtx: ExtensionContext | undefined;
	const limitsByProvider = new Map<UsageProvider, LimitState>();
	let codexWeekSnapshot: LimitState | undefined;
	let fast: OpenAIFastState = { enabled: false, eligible: false };
	// Session-local quiet-mode state published by ./quiet-mode.ts; only this session's state shows.
	let quiet: QuietState = { sessionId: "", on: false };
	const refreshInFlight = new Map<UsageProvider, Promise<void>>();
	const refreshControllers = new Map<UsageProvider, AbortController>();
	const usage = createUsageAccumulator();
	let currentUsageProvider: UsageProvider | undefined;
	let providerGeneration = 0;
	// ctx.getContextUsage() walks the conversation, so it is measured once per event:
	// calling it from the footer made every keystroke pay for a 33k-entry session.
	let contextStats: { tokens?: number; percent?: number } | undefined;
	// Cleared on session_shutdown, so a render from a replaced instance paints nothing.
	let live = true;

	function getLimitState(provider: UsageProvider | undefined): LimitState {
		if (!provider) return { status: "idle", windows: [] };
		const existing = limitsByProvider.get(provider);
		if (existing) return existing;
		const cached = readCachedLimits(provider) ?? { status: "idle" as const, windows: [] };
		limitsByProvider.set(provider, cached);
		return cached;
	}

	// Codex only borrows the plan's cached Week; it does not join the refresh routing.
	function readCodexWeekSnapshot(ctx: ExtensionContext) {
		codexWeekSnapshot = ctx.model?.provider === "openai-codex" ? readCachedLimits("openai") : undefined;
	}

	// The powerbar owns the footer slot rather than a belowEditor widget so that no
	// built-in footer renders beneath it. It always renders exactly one line.
	function resolveCurrentUsageProvider(ctx: ExtensionContext): UsageProvider | undefined {
		const next = getUsageProvider(ctx);
		if (next !== currentUsageProvider) {
			currentUsageProvider = next;
			providerGeneration += 1;
			limitsByProvider.clear();
			for (const controller of refreshControllers.values()) controller.abort();
			refreshControllers.clear();
			refreshInFlight.clear();
		}
		return next;
	}

	function refresh() {
		const ctx = currentCtx;
		if (!ctx) return;
		// Reload can invalidate the context before session_shutdown runs. Read the
		// UI capability at this boundary because that getter itself may throw.
		try { if (!ctx.hasUI) return; } catch (error) {
			if (error instanceof Error && error.message.startsWith("This extension ctx is stale after session replacement or reload.")) return;
			throw error;
		}
		// Resolved once per refresh (event-driven) so OAuth presence is not
		// re-read from disk on every footer paint. The context bar is the same:
		// ctx.getContextUsage() walks the conversation, so it is measured here and
		// reused by every paint until the next event.
		contextStats = getContextStats(ctx);
		resolveCurrentUsageProvider(ctx);
		ctx.ui.setFooter((_tui, theme) => ({
			// A footer installed before a reload outlives it, and the ctx captured at
			// install time throws once the session is replaced: this render must never
			// take the process down, so it paints one empty line instead.
			render(width: number): string[] {
				if (!live) return [""];
				const current = currentCtx;
				if (!current) return [""];
				try {
					const totals = usage.consume(current);
					const quietNow = quiet.on && quiet.sessionId === current.sessionManager.getSessionId();
					return [buildLine(pi, current, theme, width, getLimitState(currentUsageProvider), codexWeekSnapshot, fast, totals, contextStats, quietNow, currentUsageProvider)];
				} catch {
					return [""];
				}
			},
			invalidate() {},
		}));
	}

	/** Called from timers too, where a throw would end the process: a ctx replaced by a reload just skips the refresh. */
	function scheduleLimitRefresh(ctx: ExtensionContext, force = false) {
		try { scheduleLimitRefreshOrThrow(ctx, force); } catch { /* stale ctx after a reload */ }
	}

	function scheduleLimitRefreshOrThrow(ctx: ExtensionContext, force = false) {
		const provider = resolveCurrentUsageProvider(ctx);
		if (!provider) return;
		const generation = providerGeneration;
		if (isTruthyEnvFlag(process.env.PI_OFFLINE)) return;
		if (refreshInFlight.has(provider)) return;
		const limits = getLimitState(provider);
		const now = Date.now();
		if (limits.retryAt && now < limits.retryAt) return;
		if (!force && limits.fetchedAt && now - limits.fetchedAt < CACHE_TTL_MS) return;
		const loadingState = { ...limits, status: "loading" as const, retryAt: undefined };
		limitsByProvider.set(provider, loadingState);
		refresh();
		const fetcher = PLAN_FETCHERS[provider];
		const controller = new AbortController();
		refreshControllers.set(provider, controller);
		let refreshPromise: Promise<void>;
		refreshPromise = refreshLimitsProvider(
			provider,
			() => fetcher(ctx, controller.signal),
			(raw, fetchedAt) => {
				if (generation !== providerGeneration) return;
				const windows = Array.isArray(raw) ? raw : raw.windows;
				const planType = provider === "openai" && !Array.isArray(raw) ? raw.planType : undefined;
				const planInfo = Array.isArray(raw) ? {} : planInfoOf(raw);
				const limits: LimitState = { status: "ready", windows, ...(planType ? { planType } : {}), ...planInfo, fetchedAt };
				limitsByProvider.set(provider, limits);
				// The cache is shared with /limits: keep the balance, money and reset rows a provider reads.
				const extra = Array.isArray(raw) ? {} : { money: raw.money, balance: raw.balance, resets: raw.resets };
				writeCachedLimits(provider, { windows, ...extra, ...(planType ? { planType } : {}), ...planInfo });
			},
			{ signal: controller.signal },
		)
			.catch((err) => {
				if (generation !== providerGeneration) return;
				if (err instanceof LimitsRefreshLockError) {
					limitsByProvider.set(provider, { ...(readCachedLimits(provider) ?? loadingState), status: "error", error: err.message });
					return;
				}
				const deadline = getUsageFailureDeadline(err);
				const cached = readCachedLimits(provider);
				if (err instanceof LimitsRefreshBlockedError || err instanceof LimitsRefreshCachedError) {
					const state = err.cache ?? cached ?? loadingState;
					limitsByProvider.set(provider, { ...state, status: err instanceof LimitsRefreshCachedError ? "ready" : "error", error: err instanceof LimitsRefreshCachedError ? undefined : "retry-not-before is active" });
					return;
				}
				if (err instanceof LimitsRefreshContentionError) {
					limitsByProvider.set(provider, { ...(cached ?? loadingState), status: "error", error: "refresh contention", contention: true });
					return;
				}
				// An auth-invalid reading is unknown: do not keep painting its old numbers.
				limitsByProvider.set(provider, isCodexLoginNeeded(err)
					? { status: "error", windows: [], error: LIMITS_LOGIN_HINT }
					: {
						...loadingState,
						status: "error",
						failureAt: cached?.failureAt ?? (deadline.retryAt === undefined ? undefined : Date.now()),
						retryAt: cached?.retryAt ?? deadline.retryAt,
						retrySource: cached?.retrySource ?? deadline.retrySource,
						error: err instanceof Error ? err.message : "usage unavailable",
					});
			})
			.finally(() => {
				if (refreshInFlight.get(provider) === refreshPromise) refreshInFlight.delete(provider);
				if (refreshControllers.get(provider) === controller) refreshControllers.delete(provider);
				refresh();
			});
		refreshInFlight.set(provider, refreshPromise);
	}

	pi.events.on(QUIET_STATE_EVENT, (value: unknown) => {
		if (!value || typeof value !== "object") return;
		const candidate = value as Partial<QuietState>;
		if (typeof candidate.on !== "boolean" || typeof candidate.sessionId !== "string") return;
		quiet = { sessionId: candidate.sessionId, on: candidate.on };
		refresh();
	});

	pi.events.on(OPENAI_FAST_STATE_EVENT, (value: unknown) => {
		if (!value || typeof value !== "object") return;
		const candidate = value as Partial<OpenAIFastState>;
		if (typeof candidate.enabled !== "boolean" || typeof candidate.eligible !== "boolean") return;
		fast = {
			enabled: candidate.enabled,
			eligible: candidate.eligible,
			...(typeof candidate.provider === "string" ? { provider: candidate.provider } : {}),
			...(typeof candidate.modelId === "string" ? { modelId: candidate.modelId } : {}),
		};
		refresh();
	});

	pi.on("session_start", async (_event, ctx) => {
		currentCtx = ctx;
		usage.reset();
		readCodexWeekSnapshot(ctx);
		refresh();
		setTimeout(() => scheduleLimitRefresh(ctx), 0).unref?.();
	});

	pi.on("session_shutdown", async (_event, ctx) => {
		// The instance is done: its footer must stop painting before the session it
		// was bound to is replaced, and a cleared footer is not this instance's to keep.
		live = false;
		contextStats = undefined;
		try { if (ctx.hasUI) ctx.ui.setFooter(undefined); } catch { /* already replaced */ }
		for (const controller of refreshControllers.values()) controller.abort();
		refreshControllers.clear();
		refreshInFlight.clear();
		providerGeneration += 1;
		limitsByProvider.clear();
		usage.reset();
		currentCtx = undefined;
		codexWeekSnapshot = undefined;
		currentUsageProvider = undefined;
		fast = { enabled: false, eligible: false };
	});

	pi.on("model_select", async (_event, ctx) => {
		currentCtx = ctx;
		readCodexWeekSnapshot(ctx);
		refresh();
		scheduleLimitRefresh(ctx);
	});

	for (const eventName of ["thinking_level_select", "message_end", "tool_result", "turn_end"] as const) {
		pi.on(eventName as any, async (_event: unknown, ctx: ExtensionContext) => {
			currentCtx = ctx;
			if (eventName === "turn_end") readCodexWeekSnapshot(ctx);
			refresh();

			// Keep subscription limits fresh during active sessions without blocking UI.
			// scheduleLimitRefresh() is TTL-guarded by CACHE_TTL_MS and ignores in-flight fetches,
			// so calling it on common activity events is normally just a cheap freshness check.
			if (eventName === "message_end" || eventName === "turn_end") {
				scheduleLimitRefresh(ctx);
			}
		});
	}
}
