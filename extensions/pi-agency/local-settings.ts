import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

/**
 * The machine-local `"pi-agency"` section of the global Pi settings.json
 * (untracked machine state). No Pi imports, so the inbox CLI can load it.
 *
 * - `machine`: this machine's name for inbox addresses, for machines without
 *   Tailscale (work-machine).
 * - `modelProviders`: when set, only model-roles entries from these providers
 *   are available on this machine (work-machine: Copilot only).
 * - `modelSets`: opts this machine into the named sets of model-roles.json
 *   (task-714): one set name per role, all six roles. Replaces
 *   `modelProviders`; the two never combine. Only the shape is checked here;
 *   model-roles.ts checks that each named set exists and fills its role.
 */
export const MODEL_SET_ROLES = ["herdra", "orchestrator", "manus", "worker", "subagent", "review"] as const;
export type ModelSetRole = (typeof MODEL_SET_ROLES)[number];
export type ModelSetSelection = Readonly<Record<ModelSetRole, string>>;
export type LocalAgencySettings = { machine?: string; modelProviders?: readonly string[]; modelSets?: ModelSetSelection };

/**
 * The exceptions to automatic model moves: Herdra's brain is exempt, and any other role on set
 * `openai` is locked to OpenAI. The session and recovery gates decide from this, and Herdra's
 * display (`herdra models`) reads it too, so it stays pure and free of Pi imports.
 */
export function automaticMoveException(role: ModelSetRole, set?: string): "exempt" | "locked" | undefined {
  if (role === "herdra") return "exempt";
  return set === "openai" ? "locked" : undefined;
}

/** A malformed `"pi-agency"` section; `modelSets` says whether it opts into named sets. */
export class LocalAgencySettingsError extends Error {
  constructor(message: string, readonly modelSets: boolean) {
    super(message);
  }
}

export const localSettingsPath = () => join(process.env.PI_CODING_AGENT_DIR || join(homedir(), ".pi", "agent"), "settings.json");

/** The settings file's text, or undefined when this machine has none yet. */
function settingsText(path: string): string | undefined {
  try {
    return readFileSync(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

/** Read per call so settings edits apply to the next launch. */
export function localAgencySettings(): LocalAgencySettings {
  const path = localSettingsPath();
  const text = settingsText(path);
  if (text === undefined) return {};
  const section: unknown = JSON.parse(text)?.["pi-agency"];
  if (section === undefined) return {};
  if (typeof section !== "object" || section === null || Array.isArray(section)) throw new Error(`${path}: "pi-agency" must be an object.`);
  // An opt-in (a modelSets key) that fails validation must still fail closed, not read as legacy.
  const named = Object.hasOwn(section, "modelSets");
  function fail(message: string): never {
    throw new LocalAgencySettingsError(message, named);
  }
  for (const key of Object.keys(section)) {
    if (key !== "machine" && key !== "modelProviders" && key !== "modelSets") fail(`${path}: "pi-agency" has unknown key "${key}" (known: machine, modelProviders, modelSets).`);
  }
  const { machine, modelProviders, modelSets } = section as Record<string, unknown>;
  if (machine !== undefined && (typeof machine !== "string" || !/^[A-Za-z0-9-]+$/.test(machine))) {
    fail(`${path}: "pi-agency".machine must be a short machine name (letters, digits, -).`);
  }
  if (modelProviders !== undefined && (!Array.isArray(modelProviders) || modelProviders.length === 0 || !modelProviders.every((p) => typeof p === "string" && p.length > 0))) {
    fail(`${path}: "pi-agency".modelProviders must be a non-empty array of provider ids.`);
  }
  if (modelSets !== undefined) {
    const roles = `one set name for each of ${MODEL_SET_ROLES.join(", ")}`;
    if (typeof modelSets !== "object" || modelSets === null || Array.isArray(modelSets)) fail(`${path}: "pi-agency".modelSets must be an object with ${roles}.`);
    const keys = Object.keys(modelSets);
    const values = modelSets as Record<string, unknown>;
    if (keys.length !== MODEL_SET_ROLES.length || !MODEL_SET_ROLES.every((role) => typeof values[role] === "string" && (values[role] as string).length > 0)) {
      fail(`${path}: "pi-agency".modelSets must have exactly ${roles} (got keys ${keys.join(", ") || "none"}).`);
    }
    if (modelProviders !== undefined) fail(`${path}: "pi-agency" sets both modelSets and modelProviders; modelSets replaces modelProviders, so remove modelProviders.`);
  }
  return { machine: machine as string | undefined, modelProviders: modelProviders as string[] | undefined, modelSets: modelSets as ModelSetSelection | undefined };
}

/**
 * The optional machine-local `"pi-agency-temporary"` section of the same
 * settings.json, deliberately a separate top-level key so a Pi running an older
 * `"pi-agency"` reader (which rejects unknown keys) keeps working. Both keys are
 * optional and only these exact values are accepted; an absent section is the
 * normal routing, and removing it (or a key) restores the old path.
 *
 * - `review: "paused"`: reviewer launches and review resolution fail clearly.
 */
export type TemporaryAgencySettings = { review?: "paused" };

export type QuotaHoldRole = ModelSetRole;
export type QuotaHolds = Readonly<Partial<Record<QuotaHoldRole, string>>>;

function validUtcTimestamp(value: unknown): value is string {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/.test(value)) return false;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) && new Date(parsed).toISOString().slice(0, 19) === value.slice(0, 19);
}

/** Read per launch so adding or removing the section applies to the next dispatch. */
export function temporaryAgencySettings(): TemporaryAgencySettings {
  const path = localSettingsPath();
  const text = settingsText(path);
  if (text === undefined) return {};
  const section: unknown = JSON.parse(text)?.["pi-agency-temporary"];
  if (section === undefined) return {};
  if (typeof section !== "object" || section === null || Array.isArray(section)) {
    throw new Error(`${path}: "pi-agency-temporary" must be an object.`);
  }
  for (const key of Object.keys(section)) {
    if (key !== "review") throw new Error(`${path}: "pi-agency-temporary" has unknown key "${key}" (known: review).`);
  }
  const { review } = section as Record<string, unknown>;
  if (review !== undefined && review !== "paused") throw new Error(`${path}: "pi-agency-temporary".review must be "paused"; remove it to restore reviews.`);
  return { ...(review === undefined ? {} : { review: "paused" }) };
}

/** Read the independent, machine-local quota-hold section. Older settings readers ignore this top-level key. */
export function quotaHolds(): QuotaHolds {
  const path = localSettingsPath();
  const text = settingsText(path);
  if (text === undefined) return {};
  const settings: unknown = JSON.parse(text);
  if (typeof settings !== "object" || settings === null || Array.isArray(settings)) throw new Error(`${path}: settings must be an object.`);
  const section = (settings as Record<string, unknown>)["pi-agency-holds"];
  if (section === undefined) return {};
  if (typeof section !== "object" || section === null || Array.isArray(section)) throw new Error(`${path}: "pi-agency-holds" must be an object.`);
  const values = section as Record<string, unknown>;
  for (const key of Object.keys(values)) {
    if (!(MODEL_SET_ROLES as readonly string[]).includes(key)) throw new Error(`${path}: "pi-agency-holds" has unknown role "${key}".`);
    const until = values[key];
    if (!validUtcTimestamp(until)) {
      throw new Error(`${path}: "pi-agency-holds".${key}.until must be an ISO UTC timestamp.`);
    }
  }
  return values as QuotaHolds;
}

/** Pure expiry check: malformed settings are rejected by quotaHolds() before reaching this function. */
export function holdActive(role: QuotaHoldRole, now: number, holds: QuotaHolds): boolean {
  const until = holds[role];
  return typeof until === "string" && Date.parse(until) > now;
}

/**
 * A temporary per-window quota limit: a number in (0, 1] replaces the fixed limit
 * (1 allows everything below 100%), `null` bypasses that window, and `until` is the
 * ISO UTC instant it stops applying.
 */
export type QuotaLimitOverride = { limit: number | null; until: string };
export type QuotaOverrides = Readonly<Record<string, Readonly<Record<string, QuotaLimitOverride>>>>;

/** The limits meters a cache reading can name; an override key is one of these. */
const QUOTA_METERS = ["anthropic", "openai", "xai", "radius", "opencode-go", "fireworks", "google-antigravity"] as const;
/** The provider-wide window labels setQuota knows; an override window is one of these. */
const QUOTA_WINDOW_LABELS = ["5h", "Day", "Week", "Month", "Rolling"] as const;

/**
 * The optional machine-local `"pi-agency-quota-overrides"` section of the same
 * settings.json, an independent top-level key so older readers (which reject
 * unknown keys under `"pi-agency"`) keep working. Shape:
 * `{ <limits meter>: { <window label>: { limit: number in (0,1] | null, until: ISO UTC } } }`.
 * Every malformed entry fails here, naming its path, never silently; expired
 * entries stay valid and are ignored by activeQuotaOverride().
 */
export function quotaOverrides(): QuotaOverrides {
  const path = localSettingsPath();
  const text = settingsText(path);
  if (text === undefined) return {};
  const settings: unknown = JSON.parse(text);
  if (typeof settings !== "object" || settings === null || Array.isArray(settings)) throw new Error(`${path}: settings must be an object.`);
  const section = (settings as Record<string, unknown>)["pi-agency-quota-overrides"];
  if (section === undefined) return {};
  if (typeof section !== "object" || section === null || Array.isArray(section)) throw new Error(`${path}: "pi-agency-quota-overrides" must be an object.`);
  const overrides: Record<string, Record<string, QuotaLimitOverride>> = {};
  for (const [meter, windows] of Object.entries(section as Record<string, unknown>)) {
    if (!(QUOTA_METERS as readonly string[]).includes(meter)) throw new Error(`${path}: "pi-agency-quota-overrides" has unknown meter "${meter}" (known: ${QUOTA_METERS.join(", ")}).`);
    if (typeof windows !== "object" || windows === null || Array.isArray(windows)) throw new Error(`${path}: "pi-agency-quota-overrides".${meter} must be an object.`);
    const entries: Record<string, QuotaLimitOverride> = {};
    for (const [label, value] of Object.entries(windows as Record<string, unknown>)) {
      const at = `"pi-agency-quota-overrides".${meter}.${label}`;
      if (!(QUOTA_WINDOW_LABELS as readonly string[]).includes(label)) throw new Error(`${path}: ${at} has unknown window (known: ${QUOTA_WINDOW_LABELS.join(", ")}).`);
      if (typeof value !== "object" || value === null || Array.isArray(value)) throw new Error(`${path}: ${at} must be an object with limit and until.`);
      for (const key of Object.keys(value)) {
        if (key !== "limit" && key !== "until") throw new Error(`${path}: ${at} has unknown key "${key}" (known: limit, until).`);
      }
      const { limit, until } = value as Record<string, unknown>;
      if (limit !== null && !(typeof limit === "number" && Number.isFinite(limit) && limit > 0 && limit <= 1)) {
        throw new Error(`${path}: ${at}.limit must be a number in (0, 1] or null.`);
      }
      if (!validUtcTimestamp(until)) throw new Error(`${path}: ${at}.until must be an ISO UTC timestamp.`);
      entries[label] = { limit: limit as number | null, until };
    }
    overrides[meter] = entries;
  }
  return overrides;
}

/** Pure expiry check: malformed overrides are rejected by quotaOverrides() before reaching this function. */
export function activeQuotaOverride(meter: string, label: string, now: number, overrides: QuotaOverrides): QuotaLimitOverride | undefined {
  const entry = overrides[meter]?.[label];
  return entry !== undefined && Date.parse(entry.until) > now ? entry : undefined;
}

export const CUTOVER_THINKING_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;
export type CutoverThinking = (typeof CUTOVER_THINKING_LEVELS)[number];
export type CutoverRuleTarget = ModelSetRole | "all";
export type CutoverRule = { when: { provider: string; window: string; percent: number }; to: string; once: boolean; thinking?: CutoverThinking };
export type CutoverRules = Readonly<Partial<Record<CutoverRuleTarget, CutoverRule>>>;
const CUTOVER_RULE_TARGETS = [...MODEL_SET_ROLES, "all"] as const;

/**
 * The independent, machine-local cutover override rules beside holds. Older readers ignore
 * this top-level key. Mirrors bin/herdra-cutover's schema exactly so a malformed rule fails
 * here, naming its path, and an absent section means no named rules.
 */
export function cutoverRules(): CutoverRules {
  const path = localSettingsPath();
  const text = settingsText(path);
  if (text === undefined) return {};
  const settings: unknown = JSON.parse(text);
  if (typeof settings !== "object" || settings === null || Array.isArray(settings)) throw new Error(`${path}: settings must be an object.`);
  const section = (settings as Record<string, unknown>)["pi-agency-cutover-rules"];
  if (section === undefined) return {};
  if (typeof section !== "object" || section === null || Array.isArray(section)) throw new Error(`${path}: "pi-agency-cutover-rules" must be an object.`);
  const rules: Partial<Record<CutoverRuleTarget, CutoverRule>> = {};
  for (const [target, entry] of Object.entries(section as Record<string, unknown>)) {
    const at = `"pi-agency-cutover-rules".${target}`;
    if (!(CUTOVER_RULE_TARGETS as readonly string[]).includes(target)) throw new Error(`${path}: "pi-agency-cutover-rules" has unknown role "${target}" (roles: ${CUTOVER_RULE_TARGETS.join(", ")}).`);
    if (typeof entry !== "object" || entry === null || Array.isArray(entry)) throw new Error(`${path}: ${at} must be an object.`);
    const record = entry as Record<string, unknown>;
    for (const key of Object.keys(record)) {
      if (key !== "when" && key !== "to" && key !== "once" && key !== "thinking") throw new Error(`${path}: ${at} has unknown key "${key}" (known: when, to, once, thinking).`);
    }
    if (typeof record.when !== "object" || record.when === null || Array.isArray(record.when)) throw new Error(`${path}: ${at}.when must be an object.`);
    const clause = record.when as Record<string, unknown>;
    for (const key of Object.keys(clause)) {
      if (key !== "provider" && key !== "window" && key !== "percent") throw new Error(`${path}: ${at}.when has unknown key "${key}" (known: provider, window, percent).`);
    }
    if (typeof clause.provider !== "string" || !/^[a-z0-9-]+$/.test(clause.provider)) throw new Error(`${path}: ${at}.when.provider must be a provider id.`);
    if (typeof clause.window !== "string" || !(QUOTA_WINDOW_LABELS as readonly string[]).includes(clause.window)) throw new Error(`${path}: ${at}.when.window has unknown window "${String(clause.window)}" (known: ${QUOTA_WINDOW_LABELS.join(", ")}).`);
    if (typeof clause.percent !== "number" || !Number.isFinite(clause.percent) || clause.percent <= 0 || clause.percent > 100) throw new Error(`${path}: ${at}.when.percent must be a number in (0, 100].`);
    if (typeof record.to !== "string" || record.to === "") throw new Error(`${path}: ${at}.to must be a set name.`);
    if (typeof record.once !== "boolean") throw new Error(`${path}: ${at}.once must be true or false.`);
    if (record.thinking !== undefined && (typeof record.thinking !== "string" || !(CUTOVER_THINKING_LEVELS as readonly string[]).includes(record.thinking))) {
      throw new Error(`${path}: ${at}.thinking must be one of ${CUTOVER_THINKING_LEVELS.join(", ")}.`);
    }
    rules[target as CutoverRuleTarget] = {
      when: { provider: clause.provider, window: clause.window, percent: clause.percent },
      to: record.to,
      once: record.once,
      ...(record.thinking === undefined ? {} : { thinking: record.thinking as CutoverThinking }),
    };
  }
  return rules;
}
