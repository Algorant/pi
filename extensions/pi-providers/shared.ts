import { closeSync, existsSync, mkdirSync, openSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";

/** Seat spend against a dollar allowance, shown beside the percent meter. */
export type SpentMoney = { used: number; allowance: number };

export type RateWindow = {
	label: string;
	usedPercent: number;
	resetDescription?: string;
	resetAt?: string;
	spent?: SpentMoney;
};

/** A money figure without a real limit denominator, e.g. spend or usage. */
export type MoneyLine = { label: string; text: string };
/** A meter that always means consumed, carrying an explicit money detail. */
export type BalanceInfo = { usedPercent: number; detail: string };
/** One group of plan reset grants a provider reports as still available. */
export type ResetGroup = {
	label: string;
	available: number;
	until?: string;
	clears: string[];
};

export type PlanInfo = { plan?: string; planFetchedAt?: number; planAttemptedAt?: number; planError?: string };

/** Everything one provider feeds into the shared quota cache. */
export type ProviderLimits = {
	windows: RateWindow[];
	money?: MoneyLine[];
	balance?: BalanceInfo;
	resets?: ResetGroup[];
	planType?: string;
} & PlanInfo;

export type CacheEntry = ProviderLimits & {
	fetchedAt?: number;
	attemptedAt?: number;
	failureAt?: number;
	retryAt?: number;
	retrySource?: "retry-after" | "local-backoff";
	error?: string;
};

export type QuotaCache = {
	version: 1;
	updatedAt: number;
	providers: Record<string, CacheEntry>;
};

export const QUOTA_CACHE_PATH = join(homedir(), ".local", "state", "tern-usage", "quota.json");
export const CACHE_TTL_MS = 5 * 60_000;
export const API_TIMEOUT_MS = 10_000;

const FAILURE_BACKOFF_MS = 5 * 60_000;
const RATE_LIMIT_BACKOFF_MS = 15 * 60_000;
const PLAN_OK_MS = 6 * 60 * 60_000;
const PLAN_RETRY_MS = 60 * 60_000;

export function nonNegative(value: unknown): number | undefined {
	return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;
}

export function formatReset(date: Date, now = Date.now(), showSeconds = false): string {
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

export function readQuotaCache(): QuotaCache {
	try {
		if (!existsSync(QUOTA_CACHE_PATH)) return { version: 1, updatedAt: 0, providers: {} };
		const parsed = JSON.parse(readFileSync(QUOTA_CACHE_PATH, "utf8"));
		if (!parsed || typeof parsed !== "object" || typeof parsed.providers !== "object" || parsed.providers === null || Array.isArray(parsed.providers)) {
			return { version: 1, updatedAt: 0, providers: {} };
		}
		return { version: 1, updatedAt: typeof parsed.updatedAt === "number" ? parsed.updatedAt : 0, providers: parsed.providers };
	} catch {
		return { version: 1, updatedAt: 0, providers: {} };
	}
}

export function readCachedProvider(provider: string): CacheEntry | undefined {
	const entry = readQuotaCache().providers[provider];
	if (!entry || typeof entry !== "object" || !Array.isArray(entry.windows)) return undefined;
	return entry;
}

/** Replace the cache file in one rename so a concurrent reader never sees a partial write. */
function writeQuotaCache(cache: QuotaCache): void {
	mkdirSync(dirname(QUOTA_CACHE_PATH), { recursive: true });
	const temporary = `${QUOTA_CACHE_PATH}.${process.pid}.tmp`;
	writeFileSync(temporary, `${JSON.stringify(cache, null, 2)}\n`);
	renameSync(temporary, QUOTA_CACHE_PATH);
}

// Serialize read-modify-write updates within this process so parallel provider
// refreshes never clobber each other's cache entries.
let cacheChain: Promise<void> = Promise.resolve();
function updateCache(mutate: (cache: QuotaCache) => void): Promise<void> {
	const run = async () => {
		const cache = readQuotaCache();
		mutate(cache);
		cache.updatedAt = Date.now();
		writeQuotaCache(cache);
	};
	const next = cacheChain.then(run, run);
	cacheChain = next.catch(() => {});
	return next;
}

const LOCK_STALE_MS = 2 * 60_000;
const LOCK_TIMEOUT_MS = 60_000;

function lockHolderAlive(pid: number): boolean {
	if (!Number.isFinite(pid) || pid <= 0) return false;
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		return (error as NodeJS.ErrnoException).code === "EPERM";
	}
}

/**
 * Cross-process lock around one quota refresh run. A second run waits for the
 * first and reports `waited: true`, so it can read the fresh cache instead of
 * fetching every provider a second time. The lock is an atomic lock file and
 * a dead holder or one older than two minutes is reclaimed.
 */
export async function withQuotaLock<T>(fn: (waited: boolean) => Promise<T>): Promise<{ value: T; waited: boolean }> {
	const lockPath = `${QUOTA_CACHE_PATH}.lock`;
	mkdirSync(dirname(QUOTA_CACHE_PATH), { recursive: true });
	const startedAt = Date.now();
	let waited = false;
	for (;;) {
		let acquired = false;
		try {
			const fd = openSync(lockPath, "wx");
			try {
				writeFileSync(fd, `${process.pid}\n`);
			} finally {
				closeSync(fd);
			}
			acquired = true;
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
		}
		if (acquired) {
			try {
				return { value: await fn(waited), waited };
			} finally {
				try { unlinkSync(lockPath); } catch {}
			}
		}
		waited = true;
		try {
			const stat = statSync(lockPath);
			const pid = Number(readFileSync(lockPath, "utf8").trim());
			if (!lockHolderAlive(pid) || Date.now() - stat.mtimeMs > LOCK_STALE_MS) {
				try { unlinkSync(lockPath); } catch {}
				continue;
			}
		} catch {}
		if (Date.now() - startedAt > LOCK_TIMEOUT_MS) throw new Error("another quota refresh is still running");
		await new Promise((resolve) => setTimeout(resolve, 100));
	}
}

export class MissingUsageCredentialsError extends Error {
	constructor(provider: string) {
		super(`no ${provider} credentials`);
		this.name = "MissingUsageCredentialsError";
	}
}

export class UsageHttpError extends Error {
	readonly status: number;
	readonly retryAfterMs?: number;

	constructor(status: number, retryAfterMs?: number, detail?: string) {
		super(detail ? `HTTP ${status}: ${detail}` : `HTTP ${status}`);
		this.name = "UsageHttpError";
		this.status = status;
		this.retryAfterMs = retryAfterMs;
	}
}

export function parseRetryAfter(value: string | null): number | undefined {
	if (!value) return undefined;
	const seconds = Number(value.trim());
	if (Number.isFinite(seconds) && seconds >= 0) return seconds * 1000;
	const timestamp = Date.parse(value);
	return Number.isFinite(timestamp) ? Math.max(0, timestamp - Date.now()) : undefined;
}

export function createUsageHttpError(response: Response): UsageHttpError {
	return new UsageHttpError(response.status, parseRetryAfter(response.headers.get("Retry-After")));
}

export function getUsageFailureDeadline(error: unknown, failedAt = Date.now()): { retryAt?: number; retrySource?: "retry-after" | "local-backoff" } {
	if (error instanceof MissingUsageCredentialsError) return {};
	const localDeadline = failedAt + (error instanceof UsageHttpError && error.status === 429 ? RATE_LIMIT_BACKOFF_MS : FAILURE_BACKOFF_MS);
	if (error instanceof UsageHttpError && error.status === 429 && error.retryAfterMs !== undefined) {
		const observedDeadline = failedAt + error.retryAfterMs;
		return observedDeadline > localDeadline
			? { retryAt: observedDeadline, retrySource: "retry-after" }
			: { retryAt: localDeadline, retrySource: "local-backoff" };
	}
	return { retryAt: localDeadline, retrySource: "local-backoff" };
}

export function withTimeout(signal: AbortSignal | undefined, timeoutMs = API_TIMEOUT_MS): { signal: AbortSignal; cleanup: () => void } {
	const controller = new AbortController();
	const abort = () => controller.abort();
	if (signal?.aborted) controller.abort();
	else signal?.addEventListener("abort", abort, { once: true });
	const timeout = setTimeout(() => controller.abort(), timeoutMs);
	return {
		signal: controller.signal,
		cleanup: () => {
			clearTimeout(timeout);
			signal?.removeEventListener("abort", abort);
		},
	};
}

/** Shared JSON fetch for api-key pay-as-you-go providers, with size/timeout/abort bounds. */
export async function fetchProviderJson(ctx: Pick<ExtensionContext, "modelRegistry">, provider: string, url: string, signal?: AbortSignal): Promise<any> {
	const auth = await ctx.modelRegistry.getProviderAuth(provider);
	const apiKey = auth?.auth?.apiKey;
	if (!apiKey) throw new MissingUsageCredentialsError(provider);
	const { signal: bounded, cleanup } = withTimeout(signal);
	try {
		const headers: Record<string, string> = { Accept: "application/json", Authorization: `Bearer ${apiKey}` };
		for (const [key, value] of Object.entries(auth?.auth?.headers ?? {})) {
			if (typeof value === "string") headers[key] = value;
		}
		const res = await fetch(url, { headers, redirect: "error", signal: bounded });
		if (!res.ok) throw createUsageHttpError(res);
		const text = await res.text();
		if (text.length > 1_000_000) throw new Error("response too large");
		return JSON.parse(text);
	} finally {
		cleanup();
	}
}

/** Whether the plan label needs a read now: missing or past 6h, and not retried within an hour of a failure. */
function planReadDue(cached: PlanInfo | undefined, now = Date.now()): boolean {
	if (cached?.plan && cached.planFetchedAt !== undefined && now - cached.planFetchedAt < PLAN_OK_MS) return false;
	return !(cached?.planError && cached.planAttemptedAt !== undefined && now - cached.planAttemptedAt < PLAN_RETRY_MS);
}

/** Read the plan label when due; a failure is recorded as `planError` and never throws. */
export async function resolvePlan(provider: string, read: () => Promise<string>): Promise<PlanInfo> {
	const cached = readCachedProvider(provider);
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

/**
 * Eligibility, reservation, provider I/O and result merge into the shared cache.
 * Missing credentials do not invent a retry deadline; ordinary failures back off
 * five minutes, 429 backs off fifteen minutes or the longer Retry-After.
 */
export async function refreshProviderQuota(
	provider: string,
	fetcher: () => Promise<ProviderLimits>,
	options: { maxAgeMs?: number; force?: boolean; now?: () => number; signal?: AbortSignal } = {},
): Promise<CacheEntry | undefined> {
	const now = options.now ?? Date.now;
	if (options.signal?.aborted) throw options.signal.reason ?? new Error("provider refresh aborted");
	const cached = readCachedProvider(provider);
	if (!options.force && cached?.retryAt !== undefined && cached.retryAt > now()) return cached;
	if (!options.force && options.maxAgeMs && cached?.fetchedAt !== undefined && cached.fetchedAt <= now() && now() - cached.fetchedAt < options.maxAgeMs) return cached;
	await updateCache((cache) => {
		const current = cache.providers[provider] ?? { windows: [] };
		cache.providers[provider] = { ...current, attemptedAt: Math.max(current.attemptedAt ?? 0, now()) };
	});
	if (options.signal?.aborted) throw options.signal.reason ?? new Error("provider refresh aborted");
	let result: ProviderLimits;
	try {
		result = await fetcher();
	} catch (error) {
		if (!options.signal?.aborted) {
			const failedAt = now();
			const deadline = getUsageFailureDeadline(error, failedAt);
			await updateCache((cache) => {
				const current = cache.providers[provider] ?? { windows: [] };
				const keepCurrentDeadline = current.retryAt !== undefined && (deadline.retryAt === undefined || current.retryAt >= deadline.retryAt);
				const retry = keepCurrentDeadline
					? { retryAt: current.retryAt, retrySource: current.retrySource }
					: deadline.retryAt === undefined ? {} : deadline;
				cache.providers[provider] = {
					...current,
					attemptedAt: Math.max(current.attemptedAt ?? 0, failedAt),
					failureAt: Math.max(current.failureAt ?? 0, failedAt),
					error: error instanceof Error ? error.message : String(error),
					...retry,
				};
			});
		}
		throw error;
	}
	if (!options.signal?.aborted) {
		const fetchedAt = now();
		await updateCache((cache) => {
			const current = cache.providers[provider];
			const deadline = current?.retryAt !== undefined && current.retryAt > fetchedAt
				? { retryAt: current.retryAt, retrySource: current.retrySource }
				: {};
			cache.providers[provider] = { fetchedAt, ...result, ...deadline };
		});
	}
	return readCachedProvider(provider);
}
