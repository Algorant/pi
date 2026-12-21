import { execFile as execFileCallback, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, realpath } from "node:fs/promises";
import { resolve } from "node:path";
import { promisify } from "node:util";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import type { Static } from "typebox";
import { resolveBenchmarkWorkerModel, type BenchmarkWorkerModel, type RoleRegistry } from "../model-roles.ts";
import type { WorkerProjectRule } from "./brief.ts";
import { stateDir, tandemShow } from "../state.ts";
import { nstarContractBody } from "../nstar-note.ts";
import { applyTodoEntry, type TodoItem } from "../../pi-todos/state.ts";
import type {
  WorkerAssignment, WorkerReport,
  WorkerRunnableValidationResult, WorkerTandemCounts, WorkerTaskDefinition,
} from "./handoff-record.ts";

/**
 * Task, Worktrunk, Git and report authority for native HC Workers (pi-herdr).
 * Nothing here knows a terminal identity.
 */

export const execFile = promisify(execFileCallback);

export const RUNNABLE_OUTPUT_TAIL_LENGTH = 4_000;

export type NativeRunnableValidation = { command: string };

/** A plan comes first only when the Task is tagged plan-first. */
export function taskPlanRequired(task: any): boolean {
  return Array.isArray(task.tags) && task.tags.includes("plan-first");
}

export async function tandemProjectRules(cwd: string, signal?: AbortSignal): Promise<WorkerProjectRule[]> {
  let output: string;
  try {
    output = await command("tandem", ["rules", "list", "--json"], cwd, DEFAULT_TIMEOUT_MS, signal);
  } catch (error) {
    throw new Error(`Could not load active Tandem project rules from the captured target checkout: ${diagnosticText(error)}`);
  }

  let parsed: any;
  try {
    parsed = JSON.parse(output);
  } catch (error) {
    throw new Error(`Could not parse active Tandem project rules from the captured target checkout: ${diagnosticText(error)}`);
  }
  if (parsed?.ok !== true || !Array.isArray(parsed.data)) {
    throw new Error(`Tandem rules list --json returned an invalid response for the captured target checkout: ${JSON.stringify(parsed).slice(0, 4_000)}`);
  }

  return parsed.data.map((rule: any, index: number) => {
    if (!rule || typeof rule.category !== "string" || !rule.category.trim() ||
        typeof rule.id !== "string" || !rule.id.trim() ||
        typeof rule.rule !== "string" || !rule.rule.trim()) {
      throw new Error(`Tandem rules list --json returned an invalid rule at index ${index} for the captured target checkout.`);
    }
    return { category: rule.category, id: rule.id, rule: rule.rule };
  });
}

export function outputTail(stdout: unknown, stderr: unknown): string {
  return `${typeof stdout === "string" ? stdout : ""}${typeof stderr === "string" && stderr ? `${typeof stdout === "string" && stdout ? "\\n" : ""}${stderr}` : ""}`.slice(-RUNNABLE_OUTPUT_TAIL_LENGTH);
}

// Long steps (validation gates, Worktrunk merge/removal) have no time limit:
// killing them mid-run is wrong (task-456). Every CHECK_IN_MS a warning says the
// step is still running; it keeps waiting.
export const CHECK_IN_MS = 120_000;

export type CheckIn = (message: string) => void;

export function checkInNotifier(ctx: ExtensionContext): CheckIn {
  return (message) => { if (ctx.hasUI) ctx.ui.notify(message, "warning"); };
}

export async function withCheckIn<T>(checkIn: CheckIn, label: string, run: () => Promise<T>): Promise<T> {
  const started = Date.now();
  const timer = setInterval(() => checkIn(`${label} still running after ${Math.round((Date.now() - started) / 60_000)} min; waiting for it to finish.`), CHECK_IN_MS);
  try {
    return await run();
  } finally {
    clearInterval(timer);
  }
}

export async function runRunnableValidation(validation: NativeRunnableValidation, cwd: string, checkIn: CheckIn, signal?: AbortSignal): Promise<WorkerRunnableValidationResult> {
  try {
    const result = await withCheckIn(checkIn, `Validation \`${validation.command}\` (Esc stops it)`, () =>
      execFile("sh", ["-c", validation.command], { cwd, encoding: "utf8", maxBuffer: 1024 * 1024, signal }));
    return { command: validation.command, exitCode: 0, outputTail: outputTail(result.stdout, result.stderr) };
  } catch (error) {
    const failure = error as CommandError & { code?: number | string; stdout?: string; stderr?: string };
    const numericCode = typeof failure.code === "number" ? failure.code : Number(failure.code);
    return { command: validation.command, exitCode: Number.isSafeInteger(numericCode) && numericCode >= 0 ? numericCode : 1, outputTail: outputTail(failure.stdout, failure.stderr || failure.message) };
  }
}

/** A short diff fits a notice: the owner reviews it there instead of reading the checkout. */
export const SHORT_DIFF_LINES = 120;
export const SHORT_DIFF_CHARS = 8_000;

export type WorkerDiff = { base: string; head: string; files: string[]; stat: string; diff: string; cut?: string };

/** What the Worker branch changes since it left the target branch, with the diff bounded for a notice. */
export async function workerDiff(sourcePath: string, targetBranch: string, head: string): Promise<WorkerDiff> {
  const base = (await command("git", ["merge-base", targetBranch, head], sourcePath)).trim();
  const [names, stat, full] = await Promise.all([
    command("git", ["diff", "--name-only", "--no-renames", base, head], sourcePath),
    command("git", ["diff", "--stat", base, head], sourcePath),
    command("git", ["diff", base, head], sourcePath, DEFAULT_TIMEOUT_MS),
  ]);
  const lines = full.split("\n");
  if (lines.at(-1) === "") lines.pop();
  let shown = lines.slice(0, SHORT_DIFF_LINES).join("\n");
  if (shown.length > SHORT_DIFF_CHARS) shown = shown.slice(0, SHORT_DIFF_CHARS).replace(/\n[^\n]*$/, "");
  const shownLines = shown ? shown.split("\n").length : 0;
  const cut = shownLines < lines.length
    ? `[diff cut: ${shownLines} of ${lines.length} lines shown; full diff: git -C ${sourcePath} diff ${base.slice(0, 12)} ${head.slice(0, 12)}]` : undefined;
  return { base, head, files: names.split("\n").filter(Boolean), stat: stat.trimEnd(), diff: shown, ...(cut ? { cut } : {}) };
}

export function formatWorkerDiff(diff: WorkerDiff): string {
  return [`DIFFSTAT (${diff.base.slice(0, 12)}..${diff.head.slice(0, 12)}):`, diff.stat || "(no changes)", "DIFF:", "```diff", diff.diff, "```", ...(diff.cut ? [diff.cut] : [])].join("\n");
}

export const MAX_PROMPT_LENGTH = 16_000;

export const DEFAULT_TIMEOUT_MS = 120_000;

/** Saved benchmark Worker records only: the strict recheck a continuation repeats (no new launch uses it). */
export function benchmarkWorkerModelArgument(registry: RoleRegistry, benchmarkModel: BenchmarkWorkerModel) {
  const resolved = resolveBenchmarkWorkerModel(benchmarkModel, registry);
  return { ...resolved, argument: `${resolved.model}:${resolved.thinking}` };
}

export type CommandError = Error & { stdout?: string; stderr?: string };

export async function command(command: string, args: string[], cwd?: string, timeoutMs = DEFAULT_TIMEOUT_MS, signal?: AbortSignal): Promise<string> {
  try {
    return (await execFile(command, args, { cwd, encoding: "utf8", timeout: timeoutMs, maxBuffer: 1024 * 1024, signal })).stdout;
  } catch (error) {
    const failure = error as CommandError;
    const detail = [failure.stderr, failure.stdout, failure.message].filter(Boolean).join("\n").trim();
    const wrapped = new Error(`${command} ${args.join(" ")} failed: ${detail}`) as CommandError;
    wrapped.stdout = failure.stdout;
    wrapped.stderr = failure.stderr;
    throw wrapped;
  }
}

export type NativeProjectIdentity = {
  cwd: string;
  repoRoot: string;
  repoKey: string;
};

export async function nativeProjectIdentity(cwd: string): Promise<NativeProjectIdentity> {
  const absoluteCwd = resolve(cwd);
  try {
    const repoRoot = (await command("git", ["rev-parse", "--show-toplevel"], absoluteCwd)).trim();
    if (!repoRoot) throw new Error("Git returned an empty repository root.");
    const commonDir = (await command("git", ["rev-parse", "--git-common-dir"], absoluteCwd)).trim();
    if (!commonDir) throw new Error("Git returned an empty common directory.");
    const commonPath = resolve(absoluteCwd, commonDir);
    const repoKey = commonPath.endsWith("/.git") ? commonPath : `${commonPath}/.git`;
    return { cwd: absoluteCwd, repoRoot: resolve(repoRoot), repoKey };
  } catch (error) {
    throw new Error(`Pi cwd ${absoluteCwd} is not a native Git checkout. Run the Worker from the repository that owns the task. ${diagnosticText(error)}`);
  }
}

/** Worktrunk owns effective configuration, command forms, and approval identity. */
export async function approvedHookTypes(checkoutPath: string, types: string[], signal?: AbortSignal): Promise<Set<string>> {
  const hooks: unknown = JSON.parse(await command("wt", ["-C", checkoutPath, "hook", "show", "--format", "json"], checkoutPath, DEFAULT_TIMEOUT_MS, signal));
  if (!Array.isArray(hooks) || hooks.some((hook) =>
    !hook || typeof hook.type !== "string" || typeof hook.needs_approval !== "boolean" ||
    !["user", "project"].includes(hook.source) || (hook.name !== null && typeof hook.name !== "string"))) {
    throw new Error(`Worktrunk returned invalid hook discovery for ${checkoutPath}.`);
  }
  const selected = hooks.filter((hook) => types.includes(hook.type));
  const unapproved = selected.filter((hook) => hook.needs_approval);
  if (unapproved.length) {
    throw new Error(
      `Worktrunk hooks need human approval in ${checkoutPath}: ` +
      unapproved.map((hook) => `${hook.type} ${hook.source}:${hook.name ?? "(unnamed)"}`).join(", ") +
      `. Inspect with wt -C ${JSON.stringify(checkoutPath)} hook show and approve through Worktrunk interactively before retrying. No hooks were run by this operation.`,
    );
  }
  return new Set(selected.map((hook) => hook.type));
}

/** `discard` force-deletes the branch with its checkout; `finish` removes only the checkout and leaves the branch to
 * `deleteIntegratedWorkerBranch`; `cleanup` (a failed start's unmerged checkout) lets Worktrunk decide. */
export async function removeNativeWorkerCheckout(project: { cwd: string }, branch: string, checkIn: CheckIn, mode: "cleanup" | "finish" | "discard"): Promise<string> {
  return withCheckIn(checkIn, `Worktrunk removal of ${branch}`, () => command("wt", [
    "-C", project.cwd, "remove", branch,
    ...(mode === "discard" ? ["--force-delete"] : mode === "finish" ? ["--no-delete-branch"] : []),
    "--foreground", "--format", "json",
  ], undefined, 0));
}

/** Tip of local branch `branch`, or undefined when it does not exist. */
export async function nativeBranchTip(repoCwd: string, branch: string): Promise<string | undefined> {
  try { return (await command("git", ["rev-parse", "--verify", "--quiet", `refs/heads/${branch}^{commit}`], repoCwd)).trim(); }
  catch { return undefined; }
}

/**
 * Deletes a finished Worker branch once the target branch provably holds its work, whatever the target is (Worktrunk
 * only deletes a branch merged into the default branch). Contained means the source tip is an ancestor of the target
 * tip, or merging it into the target adds nothing (`git merge-tree` result tree equals the target tree: a squash merge
 * or an equivalent rebase). The deletion is compare-and-delete on the receipt's source tip, so a later commit or a moved
 * branch refuses; nothing is force-deleted and nothing is merged. Returns a one-line observation.
 */
export async function deleteIntegratedWorkerBranch(repoCwd: string, branch: string, targetBranch: string, sourceTip: string): Promise<string> {
  const tip = await nativeBranchTip(repoCwd, branch);
  if (!tip) return `Worker branch ${branch} no longer exists.`;
  if (tip !== sourceTip) throw new Error(`Worker branch ${branch} is at ${tip}, not the receipt's integrated source ${sourceTip}; it is retained, not deleted. Review its later commits and integrate or discard them.`);
  const targetTip = await nativeBranchTip(repoCwd, targetBranch);
  if (!targetTip) throw new Error(`Target branch ${targetBranch} no longer exists, so containment of ${branch} cannot be proven; ${branch} is retained.`);
  let contained = await command("git", ["merge-base", "--is-ancestor", sourceTip, targetTip], repoCwd).then(() => true, () => false);
  if (!contained) {
    const merged = await command("git", ["merge-tree", "--write-tree", "--no-messages", targetTip, sourceTip], repoCwd).then((out) => out.split("\n")[0].trim(), () => undefined);
    const targetTree = (await command("git", ["rev-parse", `${targetTip}^{tree}`], repoCwd)).trim();
    contained = merged === targetTree;
  }
  if (!contained) throw new Error(`Worker branch ${branch} (${sourceTip}) is not contained in ${targetBranch} (${targetTip}): merging it would still change the target. It is retained, not deleted.`);
  await command("git", ["update-ref", "-d", `refs/heads/${branch}`, sourceTip], repoCwd);
  return `Deleted Worker branch ${branch} (${sourceTip}): its work is contained in ${targetBranch} (${targetTip}).`;
}

/** Git's own linked-worktree registry: the checkout registered for `branch`, if any. */
export async function nativeWorktreeForBranch(repoCwd: string, branch: string): Promise<string | undefined> {
  const entries = (await command("git", ["worktree", "list", "--porcelain"], repoCwd)).split("\n\n");
  for (const entry of entries) {
    const path = /^worktree (.+)$/m.exec(entry)?.[1];
    if (path && new RegExp(`^branch refs/heads/${branch.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`, "m").test(entry)) return path;
  }
  return undefined;
}

/** Observed authoritative presence of a captured checkout: registered with Git, on
 * disk, or (for a discard, which force-deletes) its branch still exists. */
export async function nativeCheckoutPresent(repoCwd: string, checkout: { checkoutPath: string; branch: string }, includeBranch: boolean): Promise<boolean> {
  const registered = (await command("git", ["worktree", "list", "--porcelain"], repoCwd)).split("\n").some((line) => line === `worktree ${checkout.checkoutPath}`);
  if (registered || existsSync(checkout.checkoutPath)) return true;
  if (!includeBranch) return false;
  try { await command("git", ["rev-parse", "--verify", "--quiet", `refs/heads/${checkout.branch}`], repoCwd); return true; }
  catch { return false; }
}

export async function nativeHead(checkoutPath: string, label: string): Promise<string> {
  const head = (await command("git", ["rev-parse", "HEAD"], checkoutPath)).trim();
  if (!/^[0-9a-f]{7,64}$/i.test(head)) throw new Error(`${label} returned an invalid native HEAD ${head || "(empty)"}.`);
  return head;
}

export async function sourceAlreadyIntegrated(integration: { source: { checkoutPath: string }; target: { checkoutPath: string } }): Promise<{ sourceTip: string; targetTip: string } | undefined> {
  const sourceTip = await nativeHead(integration.source.checkoutPath, "Worker source");
  const targetTip = await nativeHead(integration.target.checkoutPath, "Integration target");
  try {
    await command("git", ["merge-base", "--is-ancestor", sourceTip, targetTip], integration.target.checkoutPath);
    return { sourceTip, targetTip };
  } catch {
    return undefined;
  }
}

/** What `integrateSource` observed while holding the repository's integration lock. */
export type IntegrationSamples = { before: string; sourceTip: string; targetTip: string; result: string };

/** `refused`: nothing was merged. `worktrunk`: wt failed after the merge began (checkouts preserved, as before).
 * `unsampled`: wt succeeded but the resulting tips could not be read, so the merge happened and must not be retried blindly. */
export class IntegrationError extends Error {
  readonly phase: "refused" | "worktrunk" | "unsampled";
  constructor(phase: "refused" | "worktrunk" | "unsampled", message: string) { super(message); this.phase = phase; }
}

/** Runs entirely inside `flock`, so the lock is held on a descriptor that this shell, wt, git and any hook inherit:
 * the kernel releases it only when the last of them exits, never early when the owner Pi dies. POSIX sh, positional
 * arguments only: $1 source checkout, $2 target branch, $3 target checkout, $4 source HEAD that was checked.
 * Samples go to fd 3 (closed for wt); wt's own JSON stays on stdout. */
const INTEGRATE_SCRIPT = [
  'head=$(git -C "$1" rev-parse HEAD) || { echo "cannot read the source HEAD" >&2; exit 70; }',
  '[ "$head" = "$4" ] || { echo "source HEAD is now $head, not the checked $4" >&2; exit 71; }',
  'dirty=$(git -C "$1" status --porcelain) || { echo "cannot inspect the source checkout" >&2; exit 70; }',
  '[ -z "$dirty" ] || { echo "source checkout has uncommitted changes" >&2; exit 72; }',
  'before=$(git -C "$3" rev-parse HEAD) || { echo "cannot read the target HEAD" >&2; exit 70; }',
  'printf "before=%s\\nmerging\\n" "$before" >&3 || exit 70',
  'wt -C "$1" merge "$2" --no-remove --format json 3>&-',
  'rc=$?',
  '[ "$rc" -eq 0 ] || exit "$rc"',
  'printf "merged\\n" >&3',
  'source=$(git -C "$1" rev-parse HEAD) && target=$(git -C "$3" rev-parse HEAD) || exit 80',
  'printf "source=%s\\ntarget=%s\\ndone\\n" "$source" "$target" >&3 || exit 80',
].join("\n");

/**
 * The one authoritative target-touching step of a finish: under a per-repository kernel lock (shared by every owner
 * process on this machine; no polling, timer or service) re-verify the checked source HEAD and cleanliness, sample the
 * target tip, run `wt merge --no-remove`, then sample the actual source and target tips. A queued call that has spawned
 * waits inside flock and, once it runs, is not cancellable, like the unlocked wt call it replaces; abort is honoured only
 * before spawning. Other Git writers, other machines and `worktree:false` are not covered.
 */
export async function integrateSource(params: {
  repoKey: string; source: { checkoutPath: string }; target: { checkoutPath: string; branch: string };
  expectedSourceHead: string; signal?: AbortSignal;
}): Promise<IntegrationSamples> {
  if (params.signal?.aborted) throw new IntegrationError("refused", "Finish was aborted before the merge started; nothing changed.");
  let lockfile: string;
  try {
    const directory = stateDir("pi", "worker-integration-locks");
    await mkdir(directory, { recursive: true });
    lockfile = `${directory}/${createHash("sha256").update(await realpath(params.repoKey)).digest("hex")}.lock`;
  } catch (error) {
    throw new IntegrationError("refused", `Cannot prepare the integration lock for ${params.repoKey}. ${diagnosticText(error)}`);
  }
  // The lock path was prepared asynchronously: this is the last point where abort is honoured.
  if (params.signal?.aborted) throw new IntegrationError("refused", "Finish was aborted before the merge started; nothing changed.");
  return new Promise<IntegrationSamples>((done, fail) => {
    const child = spawn("flock", ["--exclusive", lockfile, "sh", "-c", INTEGRATE_SCRIPT, "sh",
      params.source.checkoutPath, params.target.branch, params.target.checkoutPath, params.expectedSourceHead], { stdio: ["ignore", "pipe", "pipe", "pipe"] });
    let stdout = "", stderr = "", samples = "", settled = false;
    const settle = (finish: () => void) => { if (!settled) { settled = true; finish(); } };
    child.stdout?.setEncoding("utf8").on("data", (chunk) => { stdout += chunk; });
    child.stderr?.setEncoding("utf8").on("data", (chunk) => { stderr += chunk; });
    (child.stdio[3] as NodeJS.ReadableStream | null)?.setEncoding("utf8").on("data", (chunk: string) => { samples += chunk; });
    child.on("error", (error) => settle(() => fail(new IntegrationError("refused", `Cannot run flock for the integration lock (util-linux flock is required); nothing was merged. ${diagnosticText(error)}`))));
    child.on("close", (code, signal) => settle(() => {
      const lines = samples.split("\n");
      const value = (name: string) => lines.find((line) => line.startsWith(`${name}=`))?.slice(name.length + 1);
      const detail = [stderr, stdout].map((part) => part.trim()).filter(Boolean).join("\n");
      const exit = signal ? `signal ${signal}` : `exit code ${code}`;
      if (!lines.includes("merging")) return fail(new IntegrationError("refused", `${detail || exit} (${exit})`));
      if (!lines.includes("merged")) return fail(new IntegrationError("worktrunk", `${detail || "no output"} (${exit})`));
      const before = value("before"), sourceTip = value("source"), targetTip = value("target");
      if (code !== 0 || !before || !sourceTip || !targetTip || !lines.includes("done")) return fail(new IntegrationError("unsampled", `${detail || "no output"} (${exit})`));
      done({ before, sourceTip, targetTip, result: stdout });
    }));
  });
}

export function validateNativeRemovalResult(output: string, integration: { source: { checkoutPath: string; branch: string } }, expectedBranchOutcome: "deleted" | "not_attempted"): string {
  let parsed: any;
  try { parsed = JSON.parse(output); } catch (error) {
    throw new Error(`Worktrunk removal returned invalid JSON for ${integration.source.branch}: ${diagnosticText(error)}`);
  }
  // `wt remove --format json` reports one entry per removed worktree.
  if (!Array.isArray(parsed) || parsed.length !== 1) {
    throw new Error(`Worktrunk removal of ${integration.source.branch} reported ${Array.isArray(parsed) ? parsed.length : "no"} removal entries; expected exactly the captured Worker checkout.`);
  }
  const [removed] = parsed;
  if (removed?.branch !== integration.source.branch) {
    throw new Error(`Worktrunk removal reported branch ${removed?.branch}, not captured Worker branch ${integration.source.branch}; no other branch was accepted.`);
  }
  if (removed.path !== integration.source.checkoutPath) {
    throw new Error(`Worktrunk removal reported checkout ${removed.path}, not captured Worker checkout ${integration.source.checkoutPath}; no other checkout was accepted.`);
  }
  if (removed.branch_outcome !== expectedBranchOutcome) {
    throw new Error(`Worktrunk removed checkout ${integration.source.checkoutPath} but reported branch outcome ${removed.branch_outcome ?? "missing"}, not ${expectedBranchOutcome}; the removal receipt remains incomplete.`);
  }
  return output.trim().slice(0, 4_000);
}

// Tandem 0.12.2 returns the whole record under `data`, including body, the
// full accord, children, and `location`. `location` is derived from storage
// (`board` or `logs`) and is the only reliable active-versus-archived signal:
// an archived Task reports `state: null`.
export { tandemShow };

export function tandemCounts(task: any, taskId: string): WorkerTandemCounts {
  const reworkCount = task?.reworkCount;
  const attemptCount = task?.attemptCount;
  if (!Number.isSafeInteger(reworkCount) || reworkCount < 0 || !Number.isSafeInteger(attemptCount) || attemptCount < 0) {
    throw new Error(`Tandem Task ${taskId} did not provide native reworkCount and attemptCount fields.`);
  }
  return { reworkCount, attemptCount };
}

export function requireActiveTask(task: any, taskId: string, context: string): void {
  if (task.location === "logs") throw new Error(`${context} requires an active Tandem Task: ${taskId} is archived in Logs.`);
}

export function workerTaskDefinition(task: any): WorkerTaskDefinition {
  return {
    id: task.id,
    title: task.title,
    body: nstarContractBody(task.body || ""),
    state: task.state ?? null,
    priority: task.priority ?? null,
    blockers: Array.isArray(task.blockers) ? task.blockers : [],
    relatedFiles: Array.isArray(task.relatedFiles) ? task.relatedFiles : [],
    references: Array.isArray(task.references) ? task.references : [],
    acceptance: task.accord?.acceptance ?? [],
    constraints: task.accord?.constraints ?? [],
    validations: task.accord?.validations ?? [],
  };
}

export async function captureWorkerAssignment(task: any, cwd: string): Promise<WorkerAssignment> {
  const children = Array.isArray(task.children) ? task.children : [];
  const milestones = [];
  for (const child of children) {
    if (typeof child?.id !== "string") throw new Error(`Tandem Task ${task.id} has a child without an ID; refusing an incomplete Worker assignment.`);
    const definition = await tandemShow(child.id, cwd);
    if (definition.location === "logs") continue;
    if (definition.location !== "board") {
      throw new Error(`Tandem Task ${child.id} has unknown location ${String(definition.location)}; refusing an incomplete Worker assignment.`);
    }
    milestones.push(workerTaskDefinition(definition));
  }
  return { root: workerTaskDefinition(task), milestones };
}

/** A Worker owns an entire root Task; a Task with only a title and body is enough to start. */
export function validateWorkerDispatch(task: any): void {
  if (typeof task.parentId === "string" && task.parentId) {
    throw new Error(`Task ${task.id} is a subtask of ${task.parentId}; a Worker owns an entire root Task, never a subtask. Start the Worker for ${task.parentId}; its subtasks are milestones within that assignment.`);
  }
}

export function latestTodoList(ctx: ExtensionContext): WorkerReport["checklist"] {
  let todos: TodoItem[] | undefined = [];
  for (const entry of ctx.sessionManager.getBranch()) {
    todos = applyTodoEntry(todos, entry);
  }
  return todos ?? [];
}

export function diagnosticText(error: unknown): string {
  const text = error instanceof Error ? error.message : String(error);
  return (text.trim() || "Unknown Worker handoff publication failure.").slice(0, 4_000);
}

export const PROVIDER_ERROR_DIAGNOSTIC_PREFIX = "Worker turn ended on a provider error: ";

export const REJECTED_REPORT_DIAGNOSTIC_PREFIX = "Rejected worker_report";

export const REJECTED_REPORT_SUFFIX = " This report was NOT delivered. Fix the cause and resubmit worker_report in this turn, or use worker_ask; if the turn ends without a successful worker_report the owner is notified of this rejection. Never end with a plain final message claiming the report was submitted.";

/**
 * Diagnostic when the Worker ended its turn after a rejected worker_report. A
 * rejection alone is not reported (the Worker can usually fix it in the same
 * turn); only a settled turn counts: the last message is an assistant message
 * that stopped normally with no pending tool call, and the latest worker_report
 * result since the turn's Parent request is an error with no success after it.
 */
export function rejectedReportDiagnostic(ctx: ExtensionContext): string | undefined {
  const messages = ctx.sessionManager.getBranch().filter((entry: any) => entry?.type === "message").map((entry: any) => entry.message);
  const last = messages.at(-1);
  if (last?.role !== "assistant" || last.stopReason !== "stop" || (Array.isArray(last.content) && last.content.some((part: any) => part?.type === "toolCall"))) return undefined;
  const turnStart = messages.findLastIndex((message: any) => message?.role === "user");
  const results = messages.slice(turnStart + 1).filter((message: any) => message?.role === "toolResult" && message.toolName === "worker_report");
  const rejected = results.at(-1);
  if (!rejected?.isError) return undefined;
  const call = messages.flatMap((message: any) => message?.role === "assistant" && Array.isArray(message.content) ? message.content : [])
    .find((part: any) => part?.type === "toolCall" && part.id === rejected.toolCallId);
  const status = typeof call?.arguments?.status === "string" ? call.arguments.status : "unknown";
  const summary = typeof call?.arguments?.summary === "string" ? call.arguments.summary.replace(/\s+/g, " ").trim().slice(0, 500) : "";
  const text = Array.isArray(rejected.content) ? rejected.content.filter((part: any) => part?.type === "text").map((part: any) => part.text).join(" ") : "";
  const reason = text.replace(REJECTED_REPORT_SUFFIX, "").replace(/\s+/g, " ").trim().slice(0, 2_000) || "no error text";
  return `${REJECTED_REPORT_DIAGNOSTIC_PREFIX} (status=${status}) was not delivered: ${reason}${summary ? ` | Attempted summary: ${summary}` : ""}`;
}

/** Diagnostic when the session's last message is an assistant message that ended on a provider error (stopReason "error", after Pi's own retries). */
export function providerErrorDiagnostic(ctx: ExtensionContext): string | undefined {
  const last = ctx.sessionManager.getBranch().filter((entry: any) => entry?.type === "message").at(-1) as any;
  const message = last?.message;
  if (message?.role !== "assistant" || message.stopReason !== "error") return undefined;
  const text = typeof message.errorMessage === "string" ? message.errorMessage.replace(/\s+/g, " ").trim() : "";
  return `${PROVIDER_ERROR_DIAGNOSTIC_PREFIX}${text.slice(0, 500) || "no error message"}`;
}

export async function checkoutBranch(checkoutPath: string, label: string): Promise<string> {
  let branch: string;
  try {
    branch = (await command("git", ["branch", "--show-current"], checkoutPath)).trim();
  } catch (error) {
    throw new Error(`${label} checkout ${checkoutPath} is unavailable. Reopen the original Worktrunk checkout and retry; no merge was attempted. ${diagnosticText(error)}`);
  }
  if (!branch) throw new Error(`${label} checkout ${checkoutPath} is detached; select its captured branch through Worktrunk before integrating.`);
  return branch;
}

export async function checkoutRepoKey(checkoutPath: string, label: string): Promise<string> {
  try {
    const gitDir = (await command("git", ["rev-parse", "--git-common-dir"], checkoutPath)).trim();
    if (!gitDir) throw new Error("Git returned an empty common directory.");
    const absolute = resolve(checkoutPath, gitDir);
    return absolute.endsWith("/.git") ? absolute : `${absolute}/.git`;
  } catch (error) {
    throw new Error(`${label} checkout ${checkoutPath} has no readable native repository identity. ${diagnosticText(error)}`);
  }
}

/** `branch: "captured"` requires the captured branch itself; `"attached"` checks the repository identity and an attached HEAD only, for a shared-checkout discard that does no merge and removes no worktree or branch. */
export async function validateCapturedCheckout(identity: { checkoutPath: string; branch: string }, repoKey: string, label: string, branch: "captured" | "attached" = "captured"): Promise<string> {
  const actualRepoKey = await checkoutRepoKey(identity.checkoutPath, label);
  const capturedRepoKey = repoKey.endsWith("/.git") ? repoKey : `${repoKey}/.git`;
  if (actualRepoKey !== capturedRepoKey) {
    throw new Error(`${label} checkout ${identity.checkoutPath} belongs to ${actualRepoKey}, not captured repository ${repoKey}. Reopen the original Worktrunk checkout; no merge was attempted.`);
  }
  const attached = await checkoutBranch(identity.checkoutPath, label);
  if (branch === "captured" && attached !== identity.branch) {
    throw new Error(`${label} branch changed to ${attached}; expected captured branch ${identity.branch}. Restore it through Worktrunk; no merge was attempted.`);
  }
  return attached;
}

/** `capturedTip` is set only when the checkout is on another branch and `refs/heads/<captured>` was proven contained. */
export type SharedCheckoutState = { branch: string; head: string; capturedTip?: string };

/** Finish of a no-receipt shared-checkout (`worktree:false`) manus only; Workers and worktree children keep `validateCapturedCheckout`: the shared checkout may have moved off the captured branch.
 * Same captured repository and path, an attached HEAD, and either the captured branch or a real local
 * `refs/heads/<captured>` whose tip contains the launch base and is an ancestor of the current HEAD (git proves both). */
export async function validateSharedCheckout(integration: { repoKey: string; baseHead?: string; source: { checkoutPath: string; branch: string }; target: { checkoutPath: string; branch: string } }, label: string): Promise<SharedCheckoutState> {
  const { source, target } = integration;
  if (source.checkoutPath !== target.checkoutPath || source.branch !== target.branch) throw new Error(`${label}: a shared checkout must capture one path and branch, not ${source.checkoutPath}@${source.branch} and ${target.checkoutPath}@${target.branch}. Finish made no changes.`);
  const actualRepoKey = await checkoutRepoKey(source.checkoutPath, label);
  const capturedRepoKey = integration.repoKey.endsWith("/.git") ? integration.repoKey : `${integration.repoKey}/.git`;
  if (actualRepoKey !== capturedRepoKey) throw new Error(`${label} checkout ${source.checkoutPath} belongs to ${actualRepoKey}, not captured repository ${integration.repoKey}. Finish made no changes.`);
  const branch = await checkoutBranch(source.checkoutPath, label);
  const head = await nativeHead(source.checkoutPath, label);
  if (branch === source.branch) return { branch, head };
  const base = integration.baseHead;
  if (!base) throw new Error(`${label} branch changed to ${branch}; expected captured branch ${source.branch}, and no launch base was captured to prove containment. Finish made no changes.`);
  let tip: string;
  try { tip = (await command("git", ["rev-parse", "--verify", "--quiet", `refs/heads/${source.branch}^{commit}`], source.checkoutPath)).trim(); }
  catch { throw new Error(`${label} branch changed to ${branch}; captured branch ${source.branch} no longer exists as a local branch, so nothing proves its work is contained. Finish made no changes.`); }
  const ancestor = async (older: string, newer: string) => command("git", ["merge-base", "--is-ancestor", older, newer], source.checkoutPath).then(() => true, () => false);
  if (!await ancestor(base, tip)) throw new Error(`${label} captured branch ${source.branch} (${tip}) does not contain the launch base ${base}. Finish made no changes.`);
  if (!await ancestor(tip, head)) throw new Error(`${label} branch changed to ${branch}; captured branch ${source.branch} (${tip}) is not contained in its HEAD ${head}. Integrate it first. Finish made no changes.`);
  return { branch, head, capturedTip: tip };
}

export async function requireCleanCheckout(checkoutPath: string, label: string): Promise<void> {
  let status: string;
  try {
    status = await command("git", ["status", "--porcelain"], checkoutPath);
  } catch (error) {
    throw new Error(`${label} checkout ${checkoutPath} cannot be inspected. Reopen the original Worktrunk checkout and retry; no merge was attempted. ${diagnosticText(error)}`);
  }
  if (!status.trim()) return;
  const conflicts = status.split("\n").filter((line) => /^(DD|AU|UD|UA|DU|AA|UU)/.test(line));
  const reason = conflicts.length > 0 ? "has unresolved conflicts" : "is dirty";
  throw new Error(`${label} checkout ${checkoutPath} ${reason}. Resolve or preserve those changes, then retry the explicit Worktrunk merge; the Worker checkout has not been removed.`);
}

export const DiscardParameters = Type.Object({
  agent: Type.String({ minLength: 1, description: "Exact retained Worker or manus whose attempt should be discarded." }),
  note: Type.String({ minLength: 1, maxLength: MAX_PROMPT_LENGTH, description: "Reason for discarding the attempt." }),
  outcome: Type.Optional(Type.Union([Type.Literal("retry"), Type.Literal("landed"), Type.Literal("dropped")], { description: "Required when the attempt has a linked task, refused without one: what the discard means for it. retry = try again (task back to up next); landed = the work landed elsewhere (task done); dropped = no longer wanted (task canceled); landed and dropped are refused for a still-open ask task (Algorant closes it), while landed is accepted once the ask is already closed in Logs. The note goes with it." })),
}, { additionalProperties: false });

export const PauseParameters = Type.Object({
  agent: Type.String({ minLength: 1, description: "Exact directly owned Worker to pause." }),
  note: Type.String({ minLength: 1, maxLength: MAX_PROMPT_LENGTH, description: "Durable reason for pausing the Worker." }),
}, { additionalProperties: false });

export const FeedbackParameters = Type.Object({
  agent: Type.String({ minLength: 1, description: "Exact directly owned Worker receiving owner feedback." }),
  message: Type.String({ minLength: 1, maxLength: MAX_PROMPT_LENGTH, description: "Owner feedback or a scope clarification." }),
  approve: Type.Optional(Type.Boolean({ description: "Set true ONLY to approve the Worker's pending plan for implementation. Valid only while the Worker's current report is a plan; otherwise the call fails before anything is sent. Omitted or false on a plan is a revision request: the plan stays unapproved and the Worker revises and resubmits." })),
}, { additionalProperties: false });

export const WorkerAskParameters = Type.Object({
  question: Type.String({ minLength: 1, maxLength: 4_000, description: "One focused clarification question for the owning orchestrator, not the human." }),
}, { additionalProperties: false });

export const WorkerAnswerParameters = Type.Object({
  agent: Type.String({ minLength: 1, description: "Exact directly owned Worker that asked the question." }),
  questionId: Type.String({ minLength: 1, description: "Exact pending question ID from the Worker question notice." }),
  answer: Type.String({ minLength: 1, maxLength: MAX_PROMPT_LENGTH, description: "Answer to that clarification; resumes the same Worker without recording rework." }),
}, { additionalProperties: false });

export const WorkerReportEvidenceParameters = Type.Object({
  criterion: Type.String({ minLength: 1, description: "Label for the Worker's observation or evidence." }),
  observation: Type.String({ minLength: 1, description: "Concrete observation, evidence, or gap for the orchestrator." }),
}, { additionalProperties: false });

/** One short form: status, summary, files and evidence; worker_report fills the rest. */
const FULL_ONLY = "Optional; the runtime fills it when left out.";
export const WorkerReportParameters = Type.Object({
  version: Type.Optional(Type.Literal(1, { description: FULL_ONLY })),
  taskId: Type.Optional(Type.String({ minLength: 1, description: `Current assigned Tandem Task ID. ${FULL_ONLY}` })),
  status: Type.Union([Type.Literal("plan"), Type.Literal("ready"), Type.Literal("needs-input")]),
  summary: Type.String({ minLength: 1 }),
  files: Type.Array(Type.String()),
  validation: Type.Optional(Type.Array(Type.String(), { description: `Human-readable planned checks or actual observations, including command and supplemental browser/manual check outcomes. ${FULL_ONLY}` })),
  blockers: Type.Optional(Type.Array(Type.String(), { description: FULL_ONLY })),
  risks: Type.Optional(Type.Array(Type.String(), { description: FULL_ONLY })),
  evidence: Type.Array(WorkerReportEvidenceParameters),
}, { additionalProperties: false });

export type WorkerReportInput = Static<typeof WorkerReportParameters>;
