import { execFile } from "node:child_process";
import { homedir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import type { ThinkingLevel } from "@earendil-works/pi-agent-core";
import { readCachedLimits } from "../pi-providers/quota/quota-service.ts";
import { automaticMoveException, cutoverRules, holdActive, localAgencySettings, quotaHolds, type CutoverRule, type ModelSetRole } from "./local-settings.ts";
import { ModelSetUnavailableError, eligibleReviewSetNames, eligibleSetNames, type RoleRegistry } from "./model-roles.ts";
import { THINKING_LEVELS } from "./subagents/profile.ts";

const run = promisify(execFile);

/**
 * The shared role gate for quota blocks and provider-reported 429s. Selection policy
 * stays split by owner: .pi supplies candidate sets validated against the real catalog,
 * credentials and Fast tier; Herdra's
 * `herdra-cutover role` applies its quota and per-decision blocked-provider rules,
 * compares `--expect` with the set in force, and commits exactly one role key under its
 * lock while opening the grouped cutover for that role's long-lived Pis.
 *
 * The wire result is `{status, role, from, to, operation, partial, reason}` and optionally
 * `thinking` (only when a matched named cutover rule specifies one); nothing here launches on a
 * decision parsed from stdout — the caller re-resolves the committed map through the ordinary
 * resolver, so the launch always follows what the machine now says, with the rule's thinking
 * applied to that resolved entry in memory (model-roles.json is never edited).
 */
export const HERDRA_CUTOVER = join(homedir(), "Projects/herdra/bin/herdra-cutover");

export type RoleSwitchStatus = "switched" | "unchanged" | "blocked" | "stale" | "held";
export type RoleSwitch = { status: RoleSwitchStatus; role: string; from: string | null; to: string | null; operation: string | null; partial: boolean; reason: string | null; thinking?: ThinkingLevel };
/**
 * One `--eligible` item: a plain set name, or (review only, Herdra 4f80fe7) a set with the
 * providers whose entries this caller could use, so Herdra judges that row's quota alone.
 */
export type EligibleCandidate = string | { set: string; providers: string[] };

const STATUSES: ReadonlySet<string> = new Set(["switched", "unchanged", "blocked", "stale", "held"]);

/** The command's one JSON object, validated strictly so a changed wire fails loudly instead of being guessed at. */
export function parseRoleSwitch(text: string, role: string): RoleSwitch {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new Error(`${HERDRA_CUTOVER} role ${role} printed no JSON: ${text.trim().slice(0, 300)}`);
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) throw new Error(`${HERDRA_CUTOVER} role ${role} printed ${JSON.stringify(parsed).slice(0, 300)}`);
  const value = parsed as Record<string, unknown>;
  const keys = Object.keys(value).sort().join(",");
  if (keys !== "from,operation,partial,reason,role,status,to" && keys !== "from,operation,partial,reason,role,status,thinking,to") throw new Error(`${HERDRA_CUTOVER} role ${role} printed unexpected fields (${keys})`);
  if (typeof value.status !== "string" || !STATUSES.has(value.status)) throw new Error(`${HERDRA_CUTOVER} role ${role} printed status ${String(value.status)}`);
  if (value.role !== role) throw new Error(`${HERDRA_CUTOVER} answered for role ${String(value.role)}, not ${role}`);
  if (value.from !== null && typeof value.from !== "string") throw new Error(`${HERDRA_CUTOVER} role ${role} printed a non-string from`);
  if (value.to !== null && typeof value.to !== "string") throw new Error(`${HERDRA_CUTOVER} role ${role} printed a non-string to`);
  if (value.operation !== null && typeof value.operation !== "string") throw new Error(`${HERDRA_CUTOVER} role ${role} printed a non-string operation`);
  if (typeof value.partial !== "boolean") throw new Error(`${HERDRA_CUTOVER} role ${role} printed a non-boolean partial`);
  if (value.reason !== null && typeof value.reason !== "string") throw new Error(`${HERDRA_CUTOVER} role ${role} printed a non-string reason`);
  if (value.thinking !== undefined && (typeof value.thinking !== "string" || !THINKING_LEVELS.has(value.thinking as ThinkingLevel))) {
    throw new Error(`${HERDRA_CUTOVER} role ${role} printed thinking ${String(value.thinking)} (known: ${[...THINKING_LEVELS].join(", ")})`);
  }
  return value as RoleSwitch;
}

/** One call: ask Herdra to put `role` on one of the prevalidated sets, or say why it cannot. */
export async function switchRole(role: ModelSetRole, eligible: readonly EligibleCandidate[], options: { expect: string; current: string; excludeCaller?: boolean; blockedProvider?: string; signal?: AbortSignal }): Promise<RoleSwitch> {
  // `--expect` is the configured key the failing resolution read, never a fresh read: a concurrent
  // watch/launch write is then answered with `stale` instead of being overwritten. `--current` is
  // the effective row that same snapshot checked, so Herdra judges `unchanged` on the providers
  // this caller can actually use.
  const args = ["role", role, "--json", "--expect", options.expect, "--current", options.current, "--eligible", JSON.stringify([...eligible]), ...(options.excludeCaller ? ["--exclude-caller"] : []), ...(options.blockedProvider ? ["--blocked", options.blockedProvider] : [])];
  let text: string;
  try {
    ({ stdout: text } = await run(HERDRA_CUTOVER, args, { encoding: "utf8", timeout: 30_000, maxBuffer: 1024 * 1024, signal: options.signal }));
  } catch (error) {
    const failure = error as { stderr?: string; stdout?: string; message: string };
    const detail = [failure.stderr, failure.stdout, failure.message].filter(Boolean).join("\n").trim();
    throw new Error(`${HERDRA_CUTOVER} role ${role} failed: ${detail}`);
  }
  return parseRoleSwitch(text, role);
}

/** Apply a matched rule's thinking level to a re-resolved entry, in memory only. */
export function withSwitchThinking<T extends { set?: string }>(value: T, thinking: ThinkingLevel | undefined): T {
  if (thinking === undefined) return value;
  const entry = (value as { entry?: unknown }).entry;
  if (typeof entry !== "object" || entry === null || Array.isArray(entry)) return value;
  return { ...value, entry: { ...(entry as Record<string, unknown>), thinking } } as T;
}

/** The query's provider id mapped to the limits meter name (the matrix's openai-codex is limits' openai). */
const ruleMeterOf = (provider: string): string => (provider === "openai-codex" ? "openai" : provider);

export type HerdraRuleMatch = { target: "herdra" | "all"; rule: CutoverRule };

/**
 * In-process pre-check for Herdra's own gate: does a herdra or all named cutover rule's quota
 * window currently meet its percent? Uses the existing cached provider readings (same windows and
 * current-reset test as bin/herdra-cutover's matchingRule), so a turn with no matching rule runs
 * no child process. A role-specific rule beats all. The command still re-matches authoritatively
 * before any switch; this only decides whether asking it can matter.
 */
export function matchingHerdraRule(now = Date.now(), rules = cutoverRules()): HerdraRuleMatch | undefined {
  for (const target of ["herdra", "all"] as const) {
    const rule = rules[target];
    if (!rule) continue;
    const reading = readCachedLimits(rule.when.provider) ?? readCachedLimits(ruleMeterOf(rule.when.provider));
    const window = reading?.windows.find((candidate) => candidate.label === rule.when.window && candidate.resetAt !== null && candidate.resetAt !== undefined && Date.parse(candidate.resetAt) > now);
    if (window && typeof window.usedPercent === "number" && Number.isFinite(window.usedPercent) && window.usedPercent >= rule.when.percent) return { target, rule };
  }
  return undefined;
}

/** A role resolution, or the reason nothing may be launched on it. */
export type RoleResolution<T> = { value: T; switched?: RoleSwitch } | { refusal: string; outcome?: RoleSwitch };

function quotaOnly(error: unknown): error is ModelSetUnavailableError {
  return error instanceof ModelSetUnavailableError && error.kind === "quota";
}

/**
 * Resolve a role; when quota blocks it or a provider reports a 429, ask the cutover
 * command for an eligible set (passing `--blocked <provider>` for the latter) and
 * resolve ONCE more against the committed map. Catalog, credentials, Fast, missing
 * cells and paused review remain errors, never availability signals.
 */
export async function resolveRoleForSwitch<T extends { set?: string }>(role: ModelSetRole, registry: RoleRegistry, resolve: () => T, options: { callerModel?: string; excludeCaller?: boolean; blockedProvider?: string; signal?: AbortSignal } = {}): Promise<RoleResolution<T>> {
  const holds = quotaHolds();
  if (holdActive(role, Date.now(), holds)) {
    return { refusal: `Automatic quota cutover for ${role} is held until ${holds[role]}; no model change was made.` };
  }
  let initial: T | undefined;
  let blocked: ModelSetUnavailableError | undefined;
  try { initial = resolve(); }
  catch (error) {
    if (!quotaOnly(error)) throw error;
    blocked = error;
  }
  if (!blocked && !options.blockedProvider) return { value: initial! };
  const settings = localAgencySettings().modelSets;
  // Role herdra never gets here: its session is unmanaged and no launch resolves it.
  if (automaticMoveException(role, settings?.[role]) === "locked") {
    const cause = blocked ? "the selected OpenAI model is quota-blocked" : `provider ${options.blockedProvider} rate-limited`;
    return { refusal: `Automatic recovery for ${role} is locked to OpenAI and ${cause}; no provider or set switch was attempted.` };
  }
  if (!settings) {
    if (blocked) throw blocked;
    if (options.blockedProvider) return { refusal: `Cannot cut over ${role} after provider ${options.blockedProvider} rate-limited: named model sets are not configured.` };
    return { value: initial! };
  }
  const eligible: EligibleCandidate[] = role === "review"
    ? (options.callerModel ? eligibleReviewSetNames(options.callerModel, registry) : [])
    : eligibleSetNames(role, registry);
  if (eligible.length === 0) return { refusal: `No other set is usable for ${role} on this machine.` };
  // `--expect` and `--current` name the configured and checked rows from the same snapshot.
  const expect = blocked?.configuredSet ?? settings[role];
  const current = blocked?.set ?? initial?.set ?? expect;
  let outcome: RoleSwitch;
  try {
    outcome = await switchRole(role, eligible, { expect, current, excludeCaller: options.excludeCaller, blockedProvider: options.blockedProvider, signal: options.signal });
  } catch (failure) {
    const why = failure instanceof Error ? failure.message : String(failure);
    return { refusal: `Model set for ${role} is blocked and ${HERDRA_CUTOVER} role ${role} failed: ${why}` };
  }
  if (outcome.status === "held") return { refusal: `Automatic quota cutover for ${role} is held: ${outcome.reason ?? "no model change was made"}`, outcome };
  // The selector's output is never trusted as the model; re-resolve its committed map once.
  try {
    const value = withSwitchThinking(resolve(), outcome.thinking);
    const model = (value as any)?.entry?.model ?? (value as any)?.argument ?? (value as any)?.model;
    if (options.blockedProvider && typeof model === "string" && model.startsWith(`${options.blockedProvider}/`)) {
      return { refusal: `The selected ${role} set still resolves to rate-limited provider ${options.blockedProvider}; no retry was made.`, outcome };
    }
    return { value, switched: outcome };
  }
  catch (failure) {
    const why = failure instanceof Error ? failure.message : String(failure);
    if (outcome.status === "switched") return { refusal: `Set ${outcome.from ?? "unset"} → ${outcome.to ?? "unset"} was written for ${role}, but the committed choice cannot be used: ${why}`, outcome };
    const opening = outcome.status === "unchanged"
      ? options.blockedProvider ? `Model set for ${role} still uses blocked provider ${options.blockedProvider}` : `Model set for ${role} is blocked by this machine's cached usage, while ${HERDRA_CUTOVER} reports it still has room`
      : outcome.status === "stale" ? `The set in force for ${role} changed while deciding, so no switch was made`
        : `Model set for ${role} is blocked and no eligible set has room`;
    return { refusal: `${opening}: ${outcome.reason ?? why}`, outcome };
  }
}
