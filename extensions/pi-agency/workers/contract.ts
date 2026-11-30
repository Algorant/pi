import { existsSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { runRunnableValidation, tandemProjectRules, type CheckIn } from "./shared.ts";
import type { HcWorkerRecord } from "./hc-record.ts";
import type { WorkerProjectRule } from "./brief.ts";

/** A brief is plain words: Task-free work is a label plus the starter's text, never a synthetic Task. */
export function requireContract(params: { taskId?: string; brief?: string; label?: string }): void {
  if ((params.taskId === undefined) === (params.brief === undefined)) throw new Error("Supply exactly one of taskId or brief. Nothing was started.");
  if (params.brief !== undefined) {
    if (!params.label || !/^[\p{L}\p{N}]+(?:[ '-][\p{L}\p{N}]+)*$/u.test(params.label.trim()) || params.label.trim().split(/\s+/).length < 2 || params.label.trim().split(/\s+/).length > 5) throw new Error("Task-free work requires label: 2-5 plain words. Nothing was started.");
    if (!params.brief.trim() || params.brief.length > 16_000 || /\u0000/.test(params.brief)) throw new Error("brief must be nonempty plain words of at most 16000 characters. Nothing was started.");
  }
}

/** Project rules are optional only when this Git repository has no Tandem board. */
export async function projectRules(repoKey: string, target: string, signal?: AbortSignal): Promise<WorkerProjectRule[]> {
  return existsSync(resolve(dirname(repoKey), ".tandem")) ? tandemProjectRules(target, signal) : [];
}

function runnableLines(text: string): string[] {
  return text.split(/\r?\n/).flatMap((line) => {
    const match = /^\s*(?:[-*]\s+)?(?:`)?\$\s+(.+?)`?\s*$/.exec(line);
    return match ? [match[1]!] : [];
  });
}

export const workerBase = (record: HcWorkerRecord): string => record.integration.baseHead ?? record.integration.target.branch;
export const hasWorktree = (record: HcWorkerRecord): boolean => record.integration.worktree !== false;
export const workerName = (record: HcWorkerRecord): string => `${record.label ?? record.childAgent}${record.taskId ? ` [${record.taskId}]` : ""}`;

export async function workerChecks(record: HcWorkerRecord, checkIn: CheckIn, signal?: AbortSignal) {
  const rules = await projectRules(record.integration.repoKey, record.integration.target.checkoutPath, signal);
  const base = workerBase(record);
  if (!/^[a-zA-Z0-9_./@-]+$/.test(base)) throw new Error("Invalid captured diff base.");
  const commands = [...new Set([`git diff --check ${base}...HEAD`, ...rules.flatMap(({ rule }) => runnableLines(rule))])];
  const results = [];
  for (const [index, command] of commands.entries()) {
    const result = await runRunnableValidation({ command }, record.integration.source.checkoutPath, checkIn, signal);
    results.push(result);
    if (result.exitCode !== 0) return { results, notRun: commands.slice(index + 1) };
  }
  return { results, notRun: [] };
}
