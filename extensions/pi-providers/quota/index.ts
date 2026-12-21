import type { ExtensionAPI, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import type { BalanceInfo, MoneyLine, ProviderLimits, RateWindow, ResetCredits, UsageProvider } from "./quota-service.ts";
import { CACHE_TTL_MS, LimitsRefreshBlockedError, LimitsRefreshCachedError, LimitsRefreshContentionError, fetchAnthropicLimits, fetchBasetenLimits, fetchCodexPlanLimits, fetchFireworksLimits, fetchOpenCodeGoLimits, fetchOpenRouterLimits, fetchRadiusLimits, fetchXaiLimits, filterPowerbarWindows, hasUsageCredentials, planInfoOf, readCachedLimits, refreshLimitsProvider, writeCachedLimits } from "./quota-service.ts";
import { isCodexLoginNeeded } from "./codex-auth.ts";
import { fetchAntigravityLimits } from "../antigravity/quota.ts";
export { fetchAntigravityLimits };

export { CACHE_TTL_MS };
export * from "./quota-service.ts";
export { CodexLoginCancelledError, LIMITS_AUTH_PATH, LIMITS_LOGIN_HINT, LIMITS_LOGIN_PROVIDER, MissingCodexLoginError, hasCodexLimitsLogin, isCodexLoginCancelled, isCodexLoginNeeded, loginCodexLimits } from "./codex-auth.ts";

export const PLAN_PROVIDERS = ["openai", "xai", "radius", "anthropic", "google-antigravity"] as const;
export const API_PROVIDERS = ["opencode-go", "openrouter", "baseten", "fireworks"] as const;
export type LimitsProvider = (typeof PLAN_PROVIDERS)[number] | (typeof API_PROVIDERS)[number];
export const LIMITS_PROVIDERS: readonly LimitsProvider[] = [...PLAN_PROVIDERS, ...API_PROVIDERS];

const planSet = new Set<string>(PLAN_PROVIDERS);

export const LABELS: Record<LimitsProvider, string> = {
  anthropic: "Anthropic Claude",
  "google-antigravity": "Google Antigravity",
  openai: "OpenAI Codex plan",
  xai: "xAI Grok",
  radius: "Radius",
  "opencode-go": "OpenCode Go",
  openrouter: "OpenRouter",
  baseten: "Baseten",
  fireworks: "Fireworks",
};


export type ProviderView = {
  provider: string;
  label?: string;
  status: "loading" | "ready" | "error" | "cached";
  windows: RateWindow[];
  planType?: ProviderLimits["planType"];
  plan?: string;
  planFetchedAt?: number;
  planAttemptedAt?: number;
  planError?: string;
  money?: MoneyLine[];
  balance?: BalanceInfo;
  resets?: ResetCredits;
  fetchedAt?: number;
  /** The fetch failed because the limits-owned OpenAI sign-in is missing. */
  loginNeeded?: boolean;
  error?: string;
  retryAt?: number;
  retrySource?: "retry-after" | "local-backoff";
  failureAt?: number;
  contention?: boolean;
};

/** The credential source differs by provider kind: plan tokens vs registry API keys. */
export function providerConfigured(provider: LimitsProvider, ctx: ExtensionCommandContext): boolean {
  // The OpenAI Codex-plan meter is the limits-owned sign-in: listed even before
  // the operator signs in so its exact hint is shown instead of hunting for it.
  if (provider === "openai") return true;
  return planSet.has(provider)
    ? hasUsageCredentials(provider as UsageProvider)
    : ctx.modelRegistry.getProviderAuthStatus(provider)?.configured === true;
}

export function buildFetchers(ctx: ExtensionCommandContext): Partial<Record<LimitsProvider, (signal?: AbortSignal) => Promise<ProviderLimits | RateWindow[]>>> {
  return {
    anthropic: fetchAnthropicLimits,
    openai: (signal) => fetchCodexPlanLimits(signal),
    xai: (signal) => fetchXaiLimits(ctx, signal),
    radius: (signal) => fetchRadiusLimits(ctx, signal),
    "google-antigravity": fetchAntigravityLimits,
    "opencode-go": (signal) => fetchOpenCodeGoLimits(ctx, signal),
    openrouter: (signal) => fetchOpenRouterLimits(ctx, signal),
    baseten: (signal) => fetchBasetenLimits(ctx, signal),
    fireworks: (signal) => fetchFireworksLimits(ctx, signal),
  };
}

/**
 * Owns provider state and refresh. Fetchers are injected so tests exercise
 * partial failure, cancellation, and stale display without network access.
 */
export class LimitsController {
  private readonly views = new Map<LimitsProvider, ProviderView>();
  private readonly controllers = new Map<LimitsProvider, AbortController>();
  readonly configured: LimitsProvider[];

  constructor(
    private readonly onChange: () => void,
    private readonly deps: {
      hasCredentials?: (provider: LimitsProvider) => boolean;
      readCache?: (provider: LimitsProvider) => (Partial<ProviderLimits> & { fetchedAt?: number }) | undefined;
      writeCache?: (provider: LimitsProvider, data: ProviderLimits) => void;
      fetchers?: Partial<Record<LimitsProvider, (signal?: AbortSignal) => Promise<ProviderLimits | RateWindow[]>>>;
      now?: () => number;
      maxAgeMs?: number;
      forceProvider?: LimitsProvider;
    } = {},
  ) {
    const hasCredentials = deps.hasCredentials ?? ((provider: LimitsProvider) => provider === "openai" || hasUsageCredentials(provider as UsageProvider));
    const readCache = deps.readCache ?? readCachedLimits;
    this.configured = LIMITS_PROVIDERS.filter((provider) => hasCredentials(provider));
    for (const provider of this.configured) {
      const cached = readCache(provider);
      this.views.set(provider, {
        provider,
        status: "loading",
        windows: cached?.windows ?? [],
        ...(provider === "openai" && cached?.planType ? { planType: cached.planType } : {}),
        ...planInfoOf(cached),
        money: cached?.money ?? [],
        balance: cached?.balance,
        resets: cached?.resets,
        fetchedAt: cached?.fetchedAt,
        retryAt: (cached as ReturnType<typeof readCachedLimits>)?.retryAt,
        retrySource: (cached as ReturnType<typeof readCachedLimits>)?.retrySource,
        failureAt: (cached as ReturnType<typeof readCachedLimits>)?.failureAt,
      });
    }
  }

  snapshot(): ProviderView[] {
    const configured = this.configured.map((provider) => this.views.get(provider)!);
    return configured;
  }

  abort(): void {
    for (const controller of this.controllers.values()) controller.abort();
    this.controllers.clear();
  }

  /** Every provider is independent: one failure or hang never blocks another. */
  async refresh(): Promise<void> {
    this.abort();
    const writeCache = this.deps.writeCache ?? writeCachedLimits;
    const now = this.deps.now ?? Date.now;
    await Promise.all(this.configured.map(async (provider) => {
      const previous = this.views.get(provider)!;
      const controller = new AbortController();
      this.controllers.set(provider, controller);
      this.views.set(provider, { ...previous, status: "loading" });
      this.onChange();
      try {
        const fetcher = this.deps.fetchers?.[provider];
        if (!fetcher) throw new Error(`no fetcher for ${provider}`);
        await refreshLimitsProvider(
          provider,
          () => fetcher(controller.signal),
          (raw, fetchedAt) => {
            // Codex Spark windows are omitted for the same reason as in the powerbar.
            const { windows, money, balance, resets, planType } = Array.isArray(raw)
              ? { windows: filterPowerbarWindows(raw), money: [], balance: undefined, resets: undefined, planType: undefined }
              : { windows: filterPowerbarWindows(raw.windows), money: raw.money ?? [], balance: raw.balance, resets: raw.resets, planType: provider === "openai" ? raw.planType : undefined };
            const planInfo = Array.isArray(raw) ? {} : planInfoOf(raw);
            if (controller.signal.aborted) return;
            this.views.set(provider, { provider, status: "ready", windows, money, balance, resets, ...(planType ? { planType } : {}), ...planInfo, fetchedAt });
            writeCache(provider, { windows, money, balance, ...(resets ? { resets } : {}), ...(planType ? { planType } : {}), ...planInfo });
          },
          { maxAgeMs: this.deps.maxAgeMs, force: provider === this.deps.forceProvider, now, signal: controller.signal },
        );
      } catch (error) {
        if (!controller.signal.aborted) {
          // An auth-invalid reading is unknown, not a stale reading: drop its numbers.
          const loginNeeded = isCodexLoginNeeded(error);
          const blocked = error instanceof LimitsRefreshBlockedError;
          const cached = error instanceof LimitsRefreshCachedError;
          const contention = error instanceof LimitsRefreshContentionError;
          const cache = blocked || cached ? error.cache : readCachedLimits(provider);
          const base = loginNeeded
            ? { provider, windows: [], money: [], fetchedAt: undefined, balance: undefined, resets: undefined }
            : cache ? { ...previous, windows: cache.windows, fetchedAt: cache.fetchedAt, money: cache.money ?? [], balance: cache.balance, resets: cache.resets } : previous;
          this.views.set(provider, {
            ...base,
            provider,
            status: cached ? "cached" : "error",
            loginNeeded,
            error: loginNeeded ? undefined : blocked ? "retry-not-before is active" : contention ? "refresh contention" : cached ? undefined : error instanceof Error ? error.message : "usage unavailable",
            retryAt: cache?.retryAt,
            retrySource: cache?.retrySource,
            failureAt: cache?.failureAt,
            contention,
          });
        }
      } finally {
        this.controllers.delete(provider);
        this.onChange();
      }
    }));
  }
}

