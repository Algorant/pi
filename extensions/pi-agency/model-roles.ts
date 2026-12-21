import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { ThinkingLevel } from "@earendil-works/pi-agent-core";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { getSupportedThinkingLevels } from "@earendil-works/pi-ai";
import { isOpenAICodexFastTarget } from "../pi-providers/openai/model.ts";
import { currentWindowUsage, readCachedLimits } from "../pi-providers/quota/quota-service.ts";
import { THINKING_LEVELS, validateModelIdentifier } from "./subagents/profile.ts";
import { activeQuotaOverride, holdActive, localAgencySettings, localSettingsPath, quotaHolds, quotaOverrides, temporaryAgencySettings, MODEL_SET_ROLES, type ModelSetRole, type ModelSetSelection } from "./local-settings.ts";
import { aliasedModelCompany, resolveModelAlias } from "../pi-providers/model-alias.ts";

/**
 * The single source of default models (task-404). `agent/model-roles.json` holds
 * an ordered list per role; the first entry that is available wins. A per-launch
 * `model`/`thinking` override (launch-model.ts, `resolveExplicitModel`) bypasses the list. An entry whose
 * provider (anthropic, openai, plus a saved legacy openai-codex benchmark record) is at or above `quota.weeklyThreshold` or
 * `quota.fiveHourThreshold` in the corresponding window counts as unavailable.
 * On a machine whose local settings set `"pi-agency": { "modelProviders": [...] }`,
 * entries from other providers count as unavailable too.
 *
 * Named sets (task-714): the optional root `sets` holds named sets, each with
 * optional `herdra`/`orchestrator`/`manus`/`worker`/`subagent` entries and an ordered
 * `review` list. A machine whose local settings set `"pi-agency".modelSets`
 * resolves each role only from its selected set: no cross-set or legacy
 * fallback, no provider filter, and the set quota rule below. Without
 * `modelSets` the legacy lists above apply unchanged.
 *
 * Version exception (AGENTS.md *Versions*): model-roles.json names exact
 * numbered model ids, including Algorant's approved 2026-11-13 set matrix
 * (task-714). opencode-go and radius never carry Anthropic, OpenAI or xAI models;
 * load fails on such an entry and there is no approved exception.
 */
export const ROLE_NAMES = ["orchestrator", "manus", "worker", "subagent"] as const;
export type RoleName = (typeof ROLE_NAMES)[number];

export type RoleEntry = { model: string; thinking: ThinkingLevel; fast: boolean };
export type ModelSet = Partial<Record<Exclude<ModelSetRole, "review">, RoleEntry>> & { review?: readonly RoleEntry[] };
export type ModelRoles = {
  quota: { weeklyThreshold: number; fiveHourThreshold: number };
  roles: Record<RoleName, readonly RoleEntry[]> & { review: { enabled: boolean; models: readonly RoleEntry[] } };
  sets?: Readonly<Record<string, ModelSet>>;
};
// `openai-codex` is retained only for a saved legacy benchmark record's
// continuation (LEGACY_BENCHMARK_WORKER_MODELS); no active role or set uses it.
const QUOTA_PROVIDERS: ReadonlySet<string> = new Set(["anthropic", "openai-codex", "openai"]);
const BENCHMARK_QUOTA_MAX_AGE_MS = 30 * 60_000;
const BENCHMARK_QUOTA_THRESHOLD = 0.9;
/**
 * Model provider to the limits meter key. The active `openai` route measures the
 * one Codex-plan meter published by `agent/scripts/limits`; the legacy
 * `openai-codex` prefix is mapped only for a saved legacy benchmark record.
 */
function limitsProviderOf(provider: string): string {
  return provider === "openai-codex" ? "openai" : provider;
}
/** Saved benchmark records only; never a new selection. */
export const BENCHMARK_WORKER_MODELS = ["openai/gpt-6-luna", "anthropic/claude-sonnet-5-5"] as const;
/** Legacy benchmark id: decodes saved records and continues a live old contender only; never a new selection. */
export const LEGACY_BENCHMARK_WORKER_MODELS = ["openai-codex/gpt-6-luna"] as const;
export type BenchmarkWorkerModel = (typeof BENCHMARK_WORKER_MODELS)[number] | (typeof LEGACY_BENCHMARK_WORKER_MODELS)[number];
export type RoleRegistry = Pick<ExtensionContext["modelRegistry"], "find" | "hasConfiguredAuth">;
type CatalogModel = NonNullable<ReturnType<RoleRegistry["find"]>>;

export function modelRolesPath(): string {
  return join(getAgentDir(), "model-roles.json");
}

function object(value: unknown, where: string, keys: readonly string[], path: string): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw new TypeError(`${path}: ${where} must be an object`);
  for (const key of Object.keys(value)) {
    if (!keys.includes(key)) throw new TypeError(`${path}: ${where} has unknown key "${key}"`);
  }
  return value as Record<string, unknown>;
}

function roleEntry(item: unknown, at: string, path: string): RoleEntry {
  const entry = object(item, at, ["model", "thinking", "fast"], path);
  if (typeof entry.model !== "string") throw new TypeError(`${path}: ${at}.model must be a "provider/id" string`);
  if (typeof entry.thinking !== "string" || !THINKING_LEVELS.has(entry.thinking as ThinkingLevel)) throw new TypeError(`${path}: ${at}.thinking must be one of ${[...THINKING_LEVELS].join(", ")}`);
  if (entry.fast !== undefined && typeof entry.fast !== "boolean") throw new TypeError(`${path}: ${at}.fast must be a boolean`);
  const model = validateModelIdentifier(entry.model, `${path}: ${at}.model`);
  const routed = aggregatorMajorCompany(model);
  if (routed) throw new TypeError(`${path}: ${at} routes ${routed.company} model ${model} through ${routed.provider}; Anthropic, OpenAI and xAI models go direct (no approved exception)`);
  return { model, thinking: entry.thinking as ThinkingLevel, fast: entry.fast === true };
}

/** The direct-only aggregators (`opencode-go`, `radius`) that never carry a major company's models. */
const DIRECT_ONLY_AGGREGATORS = ["opencode-go", "radius"] as const;

/** The major company (Anthropic, OpenAI, xAI) a `provider/…` model would route through a direct-only aggregator, else undefined. */
function aggregatorMajorCompany(model: string): { provider: string; company: string } | undefined {
  for (const provider of DIRECT_ONLY_AGGREGATORS) {
    const prefix = `${provider}/`;
    if (!model.startsWith(prefix)) continue;
    const family = model.slice(prefix.length).split("-")[0]!;
    const company = Object.hasOwn(MODEL_FAMILY_COMPANY, family) ? MODEL_FAMILY_COMPANY[family] : undefined;
    if (company && MAJOR_COMPANIES.has(company)) return { provider, company };
  }
  return undefined;
}

function entries(value: unknown, where: string, path: string): readonly RoleEntry[] {
  if (!Array.isArray(value) || value.length === 0) throw new TypeError(`${path}: ${where} must be a non-empty array`);
  return value.map((item, index) => roleEntry(item, `${where}[${index}]`, path));
}

function modelSets(value: unknown, path: string): Record<string, ModelSet> {
  const sets: Record<string, ModelSet> = {};
  for (const [name, raw] of Object.entries(object(value, "sets", Object.keys(value ?? {}), path))) {
    if (!/^[a-z][a-z0-9-]*$/.test(name)) throw new TypeError(`${path}: sets has invalid set name "${name}" (lowercase letters, digits, -)`);
    const where = `sets.${name}`;
    const set = object(raw, where, MODEL_SET_ROLES, path);
    if (Object.keys(set).length === 0) throw new TypeError(`${path}: ${where} must fill at least one of ${MODEL_SET_ROLES.join(", ")}`);
    const parsed: ModelSet = {};
    for (const role of MODEL_SET_ROLES) {
      if (set[role] === undefined) continue;
      if (role === "review") parsed.review = entries(set.review, `${where}.review`, path);
      else if (Array.isArray(set[role])) throw new TypeError(`${path}: ${where}.${role} must be one {model, thinking, fast?} object`);
      else parsed[role] = roleEntry(set[role], `${where}.${role}`, path);
    }
    sets[name] = parsed;
  }
  return sets;
}

/** Read and strictly validate the roles file. Read per call so edits apply to the next launch. */
export function loadModelRoles(path = modelRolesPath()): ModelRoles {
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(path, "utf8"));
  } catch (error) {
    throw new Error(`Unable to read model roles from ${path}: ${error instanceof Error ? error.message : String(error)}`);
  }
  const root = object(parsed, "the file", ["quota", "roles", "sets"], path);
  const quota = object(root.quota, "quota", ["weeklyThreshold", "fiveHourThreshold"], path);
  const threshold = quota.weeklyThreshold;
  if (typeof threshold !== "number" || !Number.isFinite(threshold) || threshold <= 0 || threshold > 1) throw new TypeError(`${path}: quota.weeklyThreshold must be a number above 0 and at most 1 (for example 0.9)`);
  const fiveHourThreshold = quota.fiveHourThreshold;
  if (typeof fiveHourThreshold !== "number" || !Number.isFinite(fiveHourThreshold) || fiveHourThreshold <= 0 || fiveHourThreshold > 1) throw new TypeError(`${path}: quota.fiveHourThreshold must be a number above 0 and at most 1 (for example 0.9)`);
  const roles = object(root.roles, "roles", [...ROLE_NAMES, "review"], path);
  const review = object(roles.review, "roles.review", ["enabled", "models"], path);
  if (typeof review.enabled !== "boolean") throw new TypeError(`${path}: roles.review.enabled must be a boolean`);
  return {
    quota: { weeklyThreshold: threshold, fiveHourThreshold },
    roles: {
      orchestrator: entries(roles.orchestrator, "roles.orchestrator", path),
      manus: entries(roles.manus, "roles.manus", path),
      worker: entries(roles.worker, "roles.worker", path),
      subagent: entries(roles.subagent, "roles.subagent", path),
      review: { enabled: review.enabled, models: entries(review.models, "roles.review.models", path) },
    },
    ...(root.sets === undefined ? {} : { sets: modelSets(root.sets, path) }),
  };
}

/**
 * The one per-entry availability check: catalog/auth, machine provider policy and
 * quota. Ordinary role selection retains its historical unknown-cache behavior;
 * strict quota labels are opt-in for named explicit selections.
 */
type EntryPolicy = { providerException?: string; requireFreshQuota?: boolean; quota?: boolean; additionalQuotaLabels?: readonly "Fable"[] };
type EntryCheck = { catalog: CatalogModel; quota?: string };
function checkEntry(entry: RoleEntry, registry: RoleRegistry, { weeklyThreshold, fiveHourThreshold }: ModelRoles["quota"], allowedProviders: readonly string[] | undefined, policy: EntryPolicy = {}): { reason: string } | EntryCheck {
  const separator = entry.model.indexOf("/");
  const provider = entry.model.slice(0, separator);
  if (allowedProviders && !allowedProviders.includes(provider) && policy.providerException !== entry.model) return { reason: `provider ${provider} is not in "pi-agency".modelProviders in ${localSettingsPath()}` };
  const catalog = registry.find(provider, entry.model.slice(separator + 1));
  if (!catalog) return { reason: "not in the model catalog" };
  if (!registry.hasConfiguredAuth(catalog)) return { reason: `no credentials for provider ${provider}` };
  if (policy.quota === false) return { catalog };
  if (QUOTA_PROVIDERS.has(provider)) {
    const cached = readCachedLimits(limitsProviderOf(provider));
    if (policy.requireFreshQuota) {
      const age = cached?.fetchedAt === undefined ? undefined : Date.now() - cached.fetchedAt;
      if (age === undefined || age < 0 || age > BENCHMARK_QUOTA_MAX_AGE_MS) return { reason: "quota cache missing, future-dated, or older than 30 minutes" };
      const windows = cached.windows;
      const labels: Array<"Week" | "5h" | "Fable"> = ["Week", "5h", ...(policy.additionalQuotaLabels ?? [])];
      const weekWindows = windows.filter((window) => window.label === "Week");
      if (!weekWindows.length) return { reason: "weekly quota is missing" };
      const checkedWindows: Array<{ label: string; usedPercent: number }> = [];
      for (const label of labels) {
        const reports = windows.filter((window) => window.label === label);
        for (const reported of reports) {
          const current = currentWindowUsage([reported], label);
          if (!current || current.usedPercent < 0 || current.usedPercent > 100) return { reason: `reported ${label} quota is malformed or not current` };
          if (current.usedPercent / 100 >= BENCHMARK_QUOTA_THRESHOLD) return { reason: `${label} quota ${Math.round(current.usedPercent)}% is at or above the 90% threshold` };
          checkedWindows.push({ label, usedPercent: current.usedPercent });
        }
      }
      const summaries = labels.map((label) => {
        const reported = checkedWindows.filter((window) => window.label === label).map((window) => `${label} ${Math.round(window.usedPercent)}%`);
        return reported.length ? reported.join(", ") : `${label} not reported`;
      });
      return { catalog, quota: summaries.join("; ") };
    }
    const windows = cached?.windows ?? [];
    const week = currentWindowUsage(windows, "Week");
    if (week && week.usedPercent / 100 >= weeklyThreshold) {
      return { reason: `weekly quota ${Math.round(week.usedPercent)}% is at or above the ${Math.round(weeklyThreshold * 100)}% threshold, resets in ${week.resetDescription}` };
    }
    const fiveHour = currentWindowUsage(windows, "5h");
    if (fiveHour && fiveHour.usedPercent / 100 >= fiveHourThreshold) {
      return { reason: `5h quota ${Math.round(fiveHour.usedPercent)}% is at or above the ${Math.round(fiveHourThreshold * 100)}% threshold, resets in ${fiveHour.resetDescription}` };
    }
  }
  return { catalog };
}

/**
 * `skipped` lists the earlier entries passed over, each with its reason (also for quota).
 * With named sets, `set` names the selected set and `quota` is the chosen entry's
 * quota notice (`checked: …` or `unknown: …`), never a skip.
 */
export type ResolvedRoleEntry = { entry: RoleEntry; catalog: CatalogModel; skipped: string[]; set?: string; quota?: string };

/**
 * Set-path quota rule (task-714, agreed with Model cutover): only current
 * provider-wide windows (these labels, reset still ahead) count, each at
 * Algorant's fixed 90%, unless the machine-local `"pi-agency-quota-overrides"`
 * map in settings.json has an unexpired entry for that (limits meter, window)
 * (task-977): a number replaces the limit, `null` bypasses that window, an
 * expired entry is inert, and a malformed entry fails the resolution clearly
 * (quotaOverrides() names the path). A window at or above its limit blocks until
 * its reset at any reading age; a reading at most 30 minutes old with every
 * current window below its limit is checked; anything else (no reading, older
 * low reading, no current window) is unknown and the entry proceeds with that
 * notice. No fetch here.
 */
const SET_QUOTA_PROVIDERS: ReadonlySet<string> = new Set(["anthropic", "openai", "xai", "radius", "opencode-go", "fireworks"]);
const SET_QUOTA_LIMITS: Readonly<Record<string, number>> = Object.freeze({ "5h": 0.9, Day: 0.9, Week: 0.9, Month: 0.9, Rolling: 0.9 });
const SET_QUOTA_RECENT_MS = 30 * 60_000;

/** A limit as its percentage, exact for values the fixed 90% never needs (an override may be 0.5%). */
function percentText(limit: number): string {
  return String(Number((limit * 100).toFixed(2)));
}

function setQuota(provider: string, now = Date.now()): { blocked: string } | { notice: string } {
  // Read first: a malformed map fails every set check clearly, whatever the cache holds.
  const overrides = quotaOverrides();
  if (!SET_QUOTA_PROVIDERS.has(provider)) return { notice: `unknown: ${provider} has no quota reading` };
  const meter = limitsProviderOf(provider);
  const cached = readCachedLimits(meter);
  if (!cached) return { notice: `unknown: no ${meter} quota reading` };
  const age = cached.fetchedAt === undefined ? undefined : now - cached.fetchedAt;
  const read = age === undefined ? "reading time missing" : age < 0 ? "reading time in the future" : `read ${Math.round(age / 60_000)}m ago`;
  const current = cached.windows.filter((window) => Object.hasOwn(SET_QUOTA_LIMITS, window.label) && typeof window.usedPercent === "number" && Number.isFinite(window.usedPercent) && !!window.resetAt && Date.parse(window.resetAt) > now);
  for (const window of current) {
    const override = activeQuotaOverride(meter, window.label, now, overrides);
    const limit = override ? override.limit : SET_QUOTA_LIMITS[window.label]!;
    if (limit === null) continue;
    if (window.usedPercent / 100 >= limit) return { blocked: `${meter} ${window.label} ${Math.round(window.usedPercent)}% is at or above the ${percentText(limit)}% limit (${override ? `temporary override until ${override.until}, ` : ""}${read}), resets ${window.resetAt}` };
  }
  const usage = `${meter} ${current.map((window) => `${window.label} ${Math.round(window.usedPercent)}%`).join(", ")} (${read})`;
  if (!current.length) return { notice: `unknown: ${meter} has no current quota window (${read})` };
  if (age === undefined || age < 0 || age > SET_QUOTA_RECENT_MS) return { notice: `unknown: ${usage}` };
  return { notice: `checked: ${usage}` };
}

/** The selected set name and cell for one role; first checks that all six selections exist and are filled. */
function selectedCell<R extends ModelSetRole>(sets: ModelRoles["sets"], selection: ModelSetSelection, role: R, path: string): { set: string; cell: NonNullable<ModelSet[R]> } {
  const where = `"pi-agency".modelSets in ${localSettingsPath()}`;
  if (!sets) throw new Error(`${where} selects named model sets, but ${path} has no "sets"`);
  for (const each of MODEL_SET_ROLES) {
    const name = selection[each];
    if (!Object.hasOwn(sets, name)) throw new Error(`${where}: ${each} names set "${name}", which ${path} does not define (sets: ${Object.keys(sets).join(", ")})`);
    if (sets[name]![each] === undefined) throw new Error(`${where}: ${each} names set "${name}", which has no ${each} target`);
  }
  return { set: selection[role], cell: sets[selection[role]]![role]! };
}

/**
 * Why a selected set's cell cannot be used right now, structurally: `quota` is the
 * provider-wide limit rule (the only kind a caller may answer by cutting over to
 * another set), `unavailable` is catalog or credentials, `fast` is an ineligible
 * Fast entry (a configuration error, never availability).
 */
export type ModelSetFailureKind = "quota" | "unavailable" | "fast";

/** A selected set cannot serve its role now; `kind` says whether quota alone is the reason. */
export class ModelSetUnavailableError extends Error {
  /**
   * `set` is the row that was checked; `configuredSet` is the key stored in
   * `"pi-agency".modelSets`, which is what `herdra-cutover role --expect` compares.
   * They normally match; the separate field is retained for the cutover protocol.
   */
  constructor(message: string, readonly kind: ModelSetFailureKind, readonly role: string, readonly set: string, readonly model: string, readonly configuredSet: string = set) {
    super(message);
    this.name = "ModelSetUnavailableError";
  }
}

/** Catalog, auth, Fast tier and the set quota rule for one entry of a selected set; `quota: false` skips only the quota rule. */
function checkSetEntry(entry: RoleEntry, registry: RoleRegistry, where: string, policy: { quota?: boolean } = {}): { failure: { kind: ModelSetFailureKind; reason: string } } | { catalog: CatalogModel; quota?: string } {
  const separator = entry.model.indexOf("/");
  const provider = entry.model.slice(0, separator);
  const catalog = registry.find(provider, entry.model.slice(separator + 1));
  if (!catalog) return { failure: { kind: "unavailable", reason: "not in the model catalog" } };
  if (!registry.hasConfiguredAuth(catalog)) return { failure: { kind: "unavailable", reason: `no credentials for provider ${provider}` } };
  if (entry.fast && !isOpenAICodexFastTarget(catalog)) return { failure: { kind: "fast", reason: "not eligible for the Fast priority tier" } };
  if (policy.quota === false) return { catalog };
  const quota = setQuota(provider);
  return "blocked" in quota ? { failure: { kind: "quota", reason: quota.blocked } } : { catalog, quota: quota.notice };
}

function resolveSetEntry(role: Exclude<ModelSetRole, "review">, registry: RoleRegistry, sets: ModelRoles["sets"], selection: ModelSetSelection, path: string, quota = true): ResolvedRoleEntry {
  const { set, cell } = selectedCell(sets, selection, role, path);
  const checked = checkSetEntry(cell, registry, `${path}: sets.${set}.${role}`, { quota });
  if ("failure" in checked) {
    if (checked.failure.kind === "fast") throw new Error(`${path}: sets.${set}.${role} entry ${cell.model} sets fast:true but is not eligible for the Fast priority tier`);
    throw new ModelSetUnavailableError(`Model set "${set}" ${role} target ${cell.model} is unavailable: ${checked.failure.reason}. No fallback to other sets.`, checked.failure.kind, role, set, cell.model);
  }
  return { entry: cell, catalog: checked.catalog, skipped: [], set, ...(checked.quota ? { quota: checked.quota } : {}) };
}

/**
 * Provider ID to the company that trains its models, for the adversarial review
 * rule (task-407). Explicit on purpose: an unmapped provider is an error, never
 * a guess. An aggregator that serves several companies (github-copilot) maps
 * through the model id's family prefix instead.
 */
export const PROVIDER_COMPANY: Readonly<Record<string, string>> = Object.freeze({
  anthropic: "anthropic",
  openai: "openai",
  "openai-codex": "openai",
  // xAI remains mapped for company-exclusion checks; it is not a configured reviewer candidate.
  xai: "xai",
});
const AGGREGATOR_PROVIDERS: ReadonlySet<string> = new Set(["github-copilot", "opencode-go", "radius"]);
const MODEL_FAMILY_COMPANY: Readonly<Record<string, string>> = Object.freeze({ claude: "anthropic", gpt: "openai", grok: "xai", deepseek: "deepseek", gemini: "google", glm: "zhipu", kimi: "moonshot", mistral: "mistral", minimax: "minimax" });
/** Companies whose models never go through opencode-go (AGENTS.md; Algorant 2026-11-13). */
const MAJOR_COMPANIES: ReadonlySet<string> = new Set(["anthropic", "openai", "xai"]);

/** The company behind a `provider/id` model. Throws when it is not explicitly mapped. */
export function modelCompany(model: string, where: string): string {
  const aliasCompany = aliasedModelCompany(model);
  if (aliasCompany) return aliasCompany;
  const separator = model.indexOf("/");
  const provider = model.slice(0, separator);
  if (AGGREGATOR_PROVIDERS.has(provider)) {
    const family = model.slice(separator + 1).split("-")[0]!;
    const company = Object.hasOwn(MODEL_FAMILY_COMPANY, family) ? MODEL_FAMILY_COMPANY[family] : undefined;
    if (!company) throw new Error(`${where}: model "${model}" has no company mapping for family "${family}" (known: ${Object.keys(MODEL_FAMILY_COMPANY).join(", ")}); add it to MODEL_FAMILY_COMPANY in model-roles.ts`);
    return company;
  }
  const company = Object.hasOwn(PROVIDER_COMPANY, provider) ? PROVIDER_COMPANY[provider] : undefined;
  if (!company) throw new Error(`${where}: provider "${provider}" has no company mapping (known: ${[...Object.keys(PROVIDER_COMPANY), ...AGGREGATOR_PROVIDERS].join(", ")}); add it to PROVIDER_COMPANY in model-roles.ts`);
  return company;
}

/**
 * The first available entry of a role, or with named sets the selected set's
 * entry. Throws, naming the role, when none is. `herdra` exists only in sets.
 */
export function resolveRoleEntry(role: RoleName | "herdra", registry: RoleRegistry, path = modelRolesPath()): ResolvedRoleEntry {
  const { quota, roles, sets } = loadModelRoles(path);
  const settings = localAgencySettings();
  const held = holdActive(role, Date.now(), quotaHolds());
  if (settings.modelSets) return resolveSetEntry(role, registry, sets, settings.modelSets, path, !held);
  if (role === "herdra") throw new Error(`The herdra role exists only in named model sets; "pi-agency".modelSets is not set in ${localSettingsPath()}`);
  const allowed = settings.modelProviders;
  const rejected: string[] = [];
  for (const entry of roles[role]) {
    const checked = checkEntry(entry, registry, quota, allowed, { quota: !held });
    if ("reason" in checked) {
      rejected.push(`${entry.model} (${checked.reason})`);
      continue;
    }
    if (entry.fast && !isOpenAICodexFastTarget(checked.catalog)) {
      throw new Error(`${path}: ${role} entry ${entry.model} sets fast:true but is not eligible for the Fast priority tier`);
    }
    return { entry, catalog: checked.catalog, skipped: rejected };
  }
  throw new Error(`No available model for role "${role}" in ${path}: ${rejected.join("; ")}`);
}

/** The thinking level a role's default choice carries (its selected set cell, else its first list entry), read without any availability check. */
export function roleDefaultThinking(role: RoleName | "review", path = modelRolesPath()): ThinkingLevel {
  const { roles, sets } = loadModelRoles(path);
  const selection = localAgencySettings().modelSets;
  if (selection) {
    const cell = selectedCell(sets, selection, role, path).cell;
    return (Array.isArray(cell) ? cell[0]! : cell as RoleEntry).thinking;
  }
  return (role === "review" ? roles.review.models[0]! : roles[role][0]!).thinking;
}

/** Why a thinking level cannot be used on a catalog model, or undefined when Pi would apply it as given (Pi otherwise clamps silently). */
export function unsupportedThinking(catalog: CatalogModel, thinking: ThinkingLevel): string | undefined {
  const supported = getSupportedThinkingLevels(catalog);
  return supported.includes(thinking) ? undefined : `thinking ${thinking} is not supported by ${catalog.provider}/${catalog.id} (supported: ${supported.join(", ")})`;
}

/** Applicable ordinary quota check for an exact model: the selected-set rule when named sets are in force, else the legacy list rule. */
function ordinaryQuota(entry: RoleEntry, registry: RoleRegistry, path: string): { reason: string } | { catalog: CatalogModel; quota?: string } {
  const { quota } = loadModelRoles(path);
  const settings = localAgencySettings();
  if (!settings.modelSets) return checkEntry(entry, registry, quota, settings.modelProviders);
  const checked = checkSetEntry(entry, registry, "explicit model");
  return "failure" in checked ? { reason: checked.failure.reason } : checked;
}

/**
 * An explicit per-launch model (task-851): the exact `provider/id` the caller chose, no list walk,
 * no set cutover, no fallback. Catalog, configured auth, the machine provider policy, the
 * opencode-go/radius direct-routing rule and the ordinary quota policy for the model's provider all apply,
 * as for a role default; a Fable model additionally keeps its strict fresh-quota rule. A thinking
 * level the model does not support refuses instead of being clamped. `thinking` omitted inherits
 * the role's level.
 */
export function resolveExplicitModel(role: RoleName | "review", model: string, thinking: ThinkingLevel | undefined, registry: RoleRegistry, path = modelRolesPath()): { model: string; thinking: ThinkingLevel; quota?: string; quotaCheckedAt?: number } {
  const requested = validateModelIdentifier(model, "model");
  const exact = resolveModelAlias(registry, requested, "Explicit model selection");
  const routed = aggregatorMajorCompany(exact);
  if (routed) throw new Error(`Model ${exact} routes ${routed.company} through ${routed.provider}; Anthropic, OpenAI and xAI models go direct, so it cannot be selected.`);
  const level = thinking ?? roleDefaultThinking(role, path);
  const entry: RoleEntry = { model: exact, thinking: level, fast: false };
  // A catalog model's unsupported level refuses first: it needs no credentials to know.
  const known = registry.find(exact.slice(0, exact.indexOf("/")), exact.slice(exact.indexOf("/") + 1));
  const unsupported = known ? unsupportedThinking(known, level) : undefined;
  if (unsupported) throw new Error(`${thinking === undefined ? `The ${role} role's thinking level is inherited, but ` : ""}${unsupported}. ${thinking === undefined ? "Pass thinking explicitly." : "Pass a supported thinking level."}`);
  const fable = exact.slice(exact.indexOf("/") + 1).includes("fable");
  const checked = fable
    ? checkEntry(entry, registry, loadModelRoles(path).quota, localAgencySettings().modelProviders, { requireFreshQuota: true, additionalQuotaLabels: ["Fable"] })
    : ordinaryQuota(entry, registry, path);
  if ("reason" in checked) throw new Error(`Model ${exact} is unavailable: ${checked.reason}.`);
  if (fable && checked.quota === undefined) throw new Error(`Model ${exact} passed availability without its required fresh quota evidence.`);
  return { model: exact, thinking: level, ...(checked.quota ? { quota: checked.quota } : {}), ...(fable ? { quotaCheckedAt: Date.now() } : {}) };
}

/**
 * Saved-record compatibility only (task-851): the benchmark selector is retired from public
 * input, but a saved benchmark Worker record still continues through this exact strict check
 * (closed union, fixed high thinking, its recorded provider exception, 30-minute-fresh quota).
 * No new launch reaches it.
 */
export function resolveBenchmarkWorkerModel(model: string, registry: RoleRegistry, path = modelRolesPath()): { model: BenchmarkWorkerModel; thinking: "high"; fast: boolean; providerExemption: "approved-benchmark-provider-exception"; providerExemptionModel: BenchmarkWorkerModel; quota: string; quotaCheckedAt: number } {
  if (!([...BENCHMARK_WORKER_MODELS, ...LEGACY_BENCHMARK_WORKER_MODELS] as readonly string[]).includes(model)) {
    throw new Error(`Benchmark Worker model must be exactly one of ${BENCHMARK_WORKER_MODELS.join(" or ")}${LEGACY_BENCHMARK_WORKER_MODELS.length ? `, or the legacy ${LEGACY_BENCHMARK_WORKER_MODELS.join(" or ")} for an existing record` : ""}.`);
  }
  const selected = model as BenchmarkWorkerModel;
  const { quota } = loadModelRoles(path);
  const fast = selected === "openai/gpt-6-luna" || selected === "openai-codex/gpt-6-luna";
  const entry: RoleEntry = { model: selected, thinking: "high", fast };
  const checked = checkEntry(entry, registry, quota, localAgencySettings().modelProviders, {
    providerException: selected,
    requireFreshQuota: true,
  });
  if ("reason" in checked) throw new Error(`Benchmark Worker contender ${selected} is unavailable: ${checked.reason}.`);
  if (fast && !isOpenAICodexFastTarget(checked.catalog)) {
    throw new Error(`Benchmark Worker contender ${selected} is not eligible for the Fast priority tier.`);
  }
  if (checked.quota === undefined) throw new Error(`Benchmark Worker contender ${selected} passed availability without strict quota evidence.`);
  return { model: selected, thinking: "high", fast, providerExemption: "approved-benchmark-provider-exception", providerExemptionModel: selected, quota: checked.quota, quotaCheckedAt: Date.now() };
}

/** The selected fleet review rows that may share the caller's company: openai/gpt-6-luna in set `openai`, anthropic/claude-sonnet-5-6 in set `claude`. */
function isSameCompanyReviewException(set: string, model: string): boolean {
  return (set === "openai" && model === "openai/gpt-6-luna") || (set === "claude" && model === "anthropic/claude-sonnet-5-6");
}

/**
 * Adversarial review (task-407): the first configured eligible `review.models` entry.
 * Other sets require a different company than the caller; the Luna entry of a selected
 * openai review set and the Sonnet entry of a selected claude review set are the sole
 * same-company exceptions. Throws when review
 * is disabled, paused, or no eligible entry is available.
 * When selected, the claude review set selects direct anthropic/claude-sonnet-5-6 High for every
 * caller, Anthropic included, and the openai review set selects direct openai/gpt-6-luna High,
 * including for OpenAI callers.
 * Validate the complete map before selecting the configured review row.
 */
export function resolveReviewEntry(callerModel: string, registry: RoleRegistry, path = modelRolesPath()): ResolvedRoleEntry {
  if (temporaryAgencySettings().review === "paused") throw new Error(`Reviews are paused by "pi-agency-temporary".review in ${localSettingsPath()}; remove that key to restore review routing.`);
  const { quota, roles, sets } = loadModelRoles(path);
  const review = roles.review;
  if (!review.enabled) throw new Error(`Review is disabled: set roles.review.enabled to true in ${path}`);
  const callerCompany = modelCompany(callerModel, "Review caller");
  const settings = localAgencySettings();
  const held = holdActive("review", Date.now(), quotaHolds());
  const rejected: string[] = [];
  if (settings.modelSets) {
    const { set, cell } = selectedCell(sets, settings.modelSets, "review", path);
    // Configured rows stay intact; the ordinary opposite-company filter applies except for the
    // selected fleet exceptions (isSameCompanyReviewException).
    // Quota is the only failure a caller may answer by cutting the review role over to another set.
    const kinds: ModelSetFailureKind[] = [];
    for (const entry of cell) {
      if (!isSameCompanyReviewException(set, entry.model) && modelCompany(entry.model, `${path}: sets.${set}.review entry ${entry.model}`) === callerCompany) {
        rejected.push(`${entry.model} (same company as the caller's ${callerModel})`);
        continue;
      }
      const checked = checkSetEntry(entry, registry, `${path}: sets.${set}.review`, { quota: !held });
      if ("failure" in checked) {
        // A Fast-ineligible entry is a configuration error, exactly as before: it aborts the
        // list instead of being skipped.
        if (checked.failure.kind === "fast") throw new Error(`${path}: sets.${set}.review entry ${entry.model} sets fast:true but is not eligible for the Fast priority tier`);
        kinds.push(checked.failure.kind);
        rejected.push(`${entry.model} (${checked.failure.reason})`);
        continue;
      }
      return { entry, catalog: checked.catalog, skipped: rejected, set, ...(checked.quota ? { quota: checked.quota } : {}) };
    }
    const message = `No available review model in set "${set}" for caller "${callerModel}": ${rejected.join("; ")}. No fallback to other sets.`;
    // The configured key is what --expect compares; this resolver checks that same row.
    if (kinds.length > 0 && kinds.every((kind) => kind === "quota")) throw new ModelSetUnavailableError(message, "quota", "review", set, "", settings.modelSets.review);
    throw new Error(message);
  }
  const allowed = settings.modelProviders;
  for (const entry of review.models) {
    if (modelCompany(entry.model, `${path}: roles.review entry ${entry.model}`) === callerCompany) {
      rejected.push(`${entry.model} (same company as the caller's ${callerModel})`);
      continue;
    }
    const checked = checkEntry(entry, registry, quota, allowed, { quota: !held });
    if ("reason" in checked) {
      rejected.push(`${entry.model} (${checked.reason})`);
      continue;
    }
    if (entry.fast && !isOpenAICodexFastTarget(checked.catalog)) {
      throw new Error(`${path}: review entry ${entry.model} sets fast:true but is not eligible for the Fast priority tier`);
    }
    return { entry, catalog: checked.catalog, skipped: rejected };
  }
  throw new Error(`No available review model for caller "${callerModel}" in ${path}: ${rejected.join("; ")}`);
}

/**
 * The candidate set names a caller supplies to `herdra-cutover role <role> --eligible`
 * (task-745): every set that fills the role and whose cell passes the real catalog,
 * credential and Fast-tier checks. Quota is deliberately NOT evaluated here: the
 * cutover command owns the column walk and its quota rule under its lock.
 */
export function eligibleSetNames(role: Exclude<ModelSetRole, "review">, registry: RoleRegistry, path = modelRolesPath()): string[] {
  const { sets } = loadModelRoles(path);
  if (!sets) return [];
  return Object.keys(sets).filter((name) => {
    const cell = sets[name]![role];
    return cell !== undefined && !("failure" in checkSetEntry(cell, registry, `${path}: sets.${name}.${role}`, { quota: false }));
  });
}

/**
 * One review candidate for `herdra-cutover role review --eligible` (task-745, Herdra 4f80fe7):
 * the configured set key plus the providers whose entries this caller could actually use,
 * in the cell's own row order, so Herdra judges that row's quota instead of a spare entry.
 */
export type ReviewCandidate = { set: string; providers: string[] };

export function eligibleReviewSetNames(callerModel: string, registry: RoleRegistry, path = modelRolesPath()): ReviewCandidate[] {
  const { sets } = loadModelRoles(path);
  if (!sets) return [];
  const callerCompany = modelCompany(callerModel, "Review caller");
  const selectedReviewSet = localAgencySettings().modelSets?.review;
  return Object.keys(sets).flatMap((name) => {
    // Candidate names remain the configured rows, without author-company rerouting. The
    // same-company exception is granted only to the currently selected review set, so quota
    // recovery never cuts review over to an unselected same-company set.
    const cell = sets[name]!.review;
    if (cell === undefined) return [];
    // Only an eligible review provider may be named. The Luna entry of a selected openai
    // review set and the Sonnet entry of a selected claude review set are the sole same-company exceptions; unavailable or ineligible rows are omitted.
    const providers: string[] = [];
    for (const entry of cell) {
      if (!(selectedReviewSet === name && isSameCompanyReviewException(name, entry.model)) && modelCompany(entry.model, `${path}: sets.${name}.review entry ${entry.model}`) === callerCompany) continue;
      if ("failure" in checkSetEntry(entry, registry, `${path}: sets.${name}.review`, { quota: false })) continue;
      const provider = entry.model.slice(0, entry.model.indexOf("/"));
      if (!providers.includes(provider)) providers.push(provider);
    }
    return providers.length ? [{ set: name, providers }] : [];
  });
}

/**
 * The model a role's committed set names, read WITHOUT any availability check, so a caller
 * can tell a policy-set model from a deliberate in-session choice (task-745). Undefined when
 * no named sets are in force or the committed set has no cell for the role. Review is a list,
 * so it is reported by each entry's model in order; callers that need one model use a single
 * cell role.
 */
export function committedCellModels(role: ModelSetRole, path = modelRolesPath()): string[] {
  const { sets } = loadModelRoles(path);
  const name = localAgencySettings().modelSets?.[role];
  if (!sets || name === undefined) return [];
  const cell = sets[name]?.[role];
  if (cell === undefined) return [];
  return Array.isArray(cell) ? cell.map((entry) => entry.model) : [cell.model];
}
