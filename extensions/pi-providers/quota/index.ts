import type { ExtensionAPI, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import type { BalanceInfo, MoneyLine, ProviderLimits, RateWindow, UsageProvider } from "./quota-service.ts";
import { CACHE_TTL_MS, fetchAnthropicLimits, fetchBasetenLimits, fetchCodexPlanLimits, fetchOpenCodeGoLimits, fetchOpenRouterLimits, fetchXaiLimits, filterPowerbarWindows, hasUsageCredentials, readCachedLimits, readPublishedLimits, writeCachedLimits } from "./quota-service.ts";
import { isCodexLoginNeeded } from "./codex-auth.ts";

export { CACHE_TTL_MS };
export * from "./quota-service.ts";
export { CodexLoginCancelledError, LIMITS_AUTH_PATH, LIMITS_LOGIN_HINT, LIMITS_LOGIN_PROVIDER, MissingCodexLoginError, hasCodexLimitsLogin, isCodexLoginCancelled, isCodexLoginNeeded, loginCodexLimits } from "./codex-auth.ts";

export const PLAN_PROVIDERS = ["openai", "xai", "anthropic"] as const;
export const API_PROVIDERS = ["opencode-go", "openrouter", "baseten"] as const;
export type LimitsProvider = (typeof PLAN_PROVIDERS)[number] | (typeof API_PROVIDERS)[number];
export const LIMITS_PROVIDERS: readonly LimitsProvider[] = [...PLAN_PROVIDERS, ...API_PROVIDERS];

const planSet = new Set<string>(PLAN_PROVIDERS);

export const LABELS: Record<LimitsProvider, string> = {
  anthropic: "Anthropic Claude",
  openai: "OpenAI Codex plan",
  xai: "xAI Grok",
  "opencode-go": "OpenCode Go",
  openrouter: "OpenRouter",
  baseten: "Baseten",
};


export type ProviderView = {
  provider: string;
  label?: string;
  status: "loading" | "ready" | "error" | "cached";
  windows: RateWindow[];
  planType?: ProviderLimits["planType"];
  money?: MoneyLine[];
  balance?: BalanceInfo;
  fetchedAt?: number;
  /** The fetch failed because the limits-owned OpenAI sign-in is missing. */
  loginNeeded?: boolean;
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
    xai: fetchXaiLimits,
    "opencode-go": (signal) => fetchOpenCodeGoLimits(ctx, signal),
    openrouter: (signal) => fetchOpenRouterLimits(ctx, signal),
    baseten: (signal) => fetchBasetenLimits(ctx, signal),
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
  private published = readPublishedLimits();

  constructor(
    private readonly onChange: () => void,
    private readonly deps: {
      hasCredentials?: (provider: LimitsProvider) => boolean;
      readCache?: (provider: LimitsProvider) => (Partial<ProviderLimits> & { fetchedAt?: number }) | undefined;
      writeCache?: (provider: LimitsProvider, data: ProviderLimits) => void;
      fetchers?: Partial<Record<LimitsProvider, (signal?: AbortSignal) => Promise<ProviderLimits | RateWindow[]>>>;
      now?: () => number;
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
        money: cached?.money ?? [],
        balance: cached?.balance,
        fetchedAt: cached?.fetchedAt,
      });
    }
  }

  snapshot(): ProviderView[] {
    const configured = this.configured.map((provider) => this.views.get(provider)!);
    const published = this.published.map(({ namespace, label, data, fetchedAt }) => ({
      provider: namespace,
      label,
      status: "cached" as const,
      windows: data.windows,
      money: data.money ?? [],
      balance: data.balance,
      fetchedAt,
    }));
    return [...configured, ...published];
  }

  rereadPublished(): void {
    this.published = readPublishedLimits();
    this.onChange();
  }

  abort(): void {
    for (const controller of this.controllers.values()) controller.abort();
    this.controllers.clear();
  }

  /** Every provider is independent: one failure or hang never blocks another. */
  async refresh(): Promise<void> {
    this.abort();
    this.rereadPublished();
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
        // Codex Spark windows are omitted for the same reason as in the powerbar.
        const raw = await fetcher(controller.signal);
        const { windows, money, balance, planType } = Array.isArray(raw)
          ? { windows: filterPowerbarWindows(raw), money: [], balance: undefined, planType: undefined }
          : { windows: filterPowerbarWindows(raw.windows), money: raw.money ?? [], balance: raw.balance, planType: provider === "openai" ? raw.planType : undefined };
        if (controller.signal.aborted) return;
        this.views.set(provider, { provider, status: "ready", windows, money, balance, ...(planType ? { planType } : {}), fetchedAt: now() });
        writeCache(provider, { windows, money, balance, ...(planType ? { planType } : {}) });
      } catch (error) {
        if (!controller.signal.aborted) {
          // An auth-invalid reading is unknown, not a stale reading: drop its numbers.
          const loginNeeded = isCodexLoginNeeded(error);
          const base = loginNeeded
            ? { provider, windows: [], money: [], fetchedAt: undefined, balance: undefined }
            : previous;
          this.views.set(provider, { ...base, provider, status: "error", loginNeeded });
        }
      } finally {
        this.controllers.delete(provider);
        this.onChange();
      }
    }));
  }
}

