import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { CACHE_TTL_MS, readCachedProvider, refreshProviderQuota, withQuotaLock, type CacheEntry, type ProviderLimits } from "./shared.ts";
import registerAnthropic, { refreshQuota as refreshAnthropicQuota } from "./providers/anthropic.ts";
import registerOpenAI, { refreshQuota as refreshOpenAIQuota } from "./providers/openai.ts";
import registerAntigravity, { refreshQuota as refreshAntigravityQuota } from "./providers/antigravity.ts";
import { hasXaiOAuth, refreshQuota as refreshXaiQuota } from "./providers/xai.ts";
import { refreshQuota as refreshFireworksQuota } from "./providers/fireworks.ts";
import { refreshQuota as refreshOpenCodeGoQuota } from "./providers/opencode-go.ts";
import { registerCacheRewriteWarning } from "./cache-rewrite-warning.ts";
import { hasRadiusOAuth, refreshQuota as refreshRadiusQuota } from "./providers/radius.ts";

export type QuotaFeed = {
	provider: string;
	configured: (ctx: ExtensionContext) => boolean;
	refresh: (ctx: ExtensionContext, signal?: AbortSignal) => Promise<ProviderLimits>;
	/** Minimum age before an automatic fetch asks this provider again; defaults to CACHE_TTL_MS (5 min). */
	minAgeMs?: number;
};

export const QUOTA_FEEDS: QuotaFeed[] = [
	{ provider: "openai", configured: () => true, refresh: (_ctx, signal) => refreshOpenAIQuota(signal) },
	{ provider: "anthropic", configured: () => true, refresh: (ctx, signal) => refreshAnthropicQuota(ctx, signal), minAgeMs: 15 * 60_000 },
	{ provider: "google-antigravity", configured: () => true, refresh: (_ctx, signal) => refreshAntigravityQuota(signal) },
	{ provider: "xai", configured: () => hasXaiOAuth(), refresh: (ctx, signal) => refreshXaiQuota(ctx, signal) },
	{ provider: "radius", configured: () => hasRadiusOAuth(), refresh: (ctx, signal) => refreshRadiusQuota(ctx, signal) },
	{
		provider: "fireworks",
		configured: (ctx) => ctx.modelRegistry.getProviderAuthStatus("fireworks")?.configured === true,
		refresh: (ctx, signal) => refreshFireworksQuota(ctx, signal),
	},
	{
		provider: "opencode-go",
		configured: (ctx) => ctx.modelRegistry.getProviderAuthStatus("opencode-go")?.configured === true,
		refresh: (ctx, signal) => refreshOpenCodeGoQuota(ctx, signal),
	},
];

export const PROVIDER_TIMEOUT_MS = 15_000;

export type QuotaRefreshResult = {
	provider: string;
	configured: boolean;
	ok: boolean;
	reason?: string;
	entry?: CacheEntry;
};

function errorReason(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

function cachedResult(provider: string, entry: CacheEntry | undefined): QuotaRefreshResult {
	if (entry?.error) return { provider, configured: true, ok: false, reason: entry.error, entry };
	if (entry?.fetchedAt !== undefined) return { provider, configured: true, ok: true, reason: "cached", entry };
	return { provider, configured: true, ok: false, reason: "no reading", entry };
}

/**
 * Fetch every configured provider in parallel, each with its own timeout, and
 * merge results through refreshProviderQuota's cache writer. One failure never
 * blocks another. The cross-process lock means a second run started while this
 * one is in flight waits and reads the cache instead of fetching twice.
 * `maxAgeMs: 0` skips the normal cache age while still honouring retryAt.
 */
export async function refreshAllQuotas(
	ctx: Pick<ExtensionContext, "modelRegistry">,
	options: { maxAgeMs?: number; now?: () => number; timeoutMs?: number } = {},
): Promise<QuotaRefreshResult[]> {
	const now = options.now ?? Date.now;
	const startedAt = now();
	const timeoutMs = options.timeoutMs ?? PROVIDER_TIMEOUT_MS;
	const { value } = await withQuotaLock(async (waited) => {
		return await Promise.all(
			QUOTA_FEEDS.map(async (feed): Promise<QuotaRefreshResult> => {
				let configured = false;
				try {
					configured = feed.configured(ctx as ExtensionContext);
				} catch {
					configured = false;
				}
				if (!configured) return { provider: feed.provider, configured: false, ok: false, reason: "not configured" };
				if (waited) return cachedResult(feed.provider, readCachedProvider(feed.provider));
				const maxAgeMs = options.maxAgeMs ?? feed.minAgeMs ?? CACHE_TTL_MS;
				const controller = new AbortController();
				let timedOut = false;
				const timeoutError = new Error(`timed out after ${Math.round(timeoutMs / 1000)}s`);
				let rejectTimeout: (error: Error) => void = () => {};
				const timeoutPromise = new Promise<never>((_, reject) => {
					rejectTimeout = reject;
				});
				const timer = setTimeout(() => {
					timedOut = true;
					controller.abort();
					rejectTimeout(timeoutError);
				}, timeoutMs);
				try {
					const entry = await refreshProviderQuota(
						feed.provider,
						() =>
							Promise.race([
								feed.refresh(ctx as ExtensionContext, controller.signal).catch((error) => {
									throw timedOut ? timeoutError : error;
								}),
								timeoutPromise,
							]),
						{ maxAgeMs, now },
					);
					const fetchedNow = entry?.fetchedAt !== undefined && entry.fetchedAt >= startedAt;
					if (fetchedNow) return { provider: feed.provider, configured: true, ok: true, entry };
					return cachedResult(feed.provider, entry);
				} catch (error) {
					return {
						provider: feed.provider,
						configured: true,
						ok: false,
						reason: timedOut ? timeoutError.message : errorReason(error),
						entry: readCachedProvider(feed.provider),
					};
				} finally {
					clearTimeout(timer);
				}
			}),
		);
	});
	return value;
}

export default function providers(pi: ExtensionAPI): void {
	registerAnthropic(pi);
	registerOpenAI(pi);
	registerAntigravity(pi);
	registerCacheRewriteWarning(pi);
	pi.on("session_start", (_event, ctx) => {
		if (process.env.PI_OFFLINE === "1") return;
		void refreshAllQuotas(ctx);
	});
}
