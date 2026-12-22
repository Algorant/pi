import type { WorkerAssignment, WorkerTaskDefinition } from "./handoff-record.ts";
import { workerReportGuidance } from "./report-guidance.ts";
import { WINDOW_GUIDE_POINTER } from "../window-guide.ts";

export const WORKER_ASSIGNMENT_CONTEXT_LIMIT = 12_000;

export type WorkerProjectRule = { category: string; id: string; rule: string };

function formatCharacterCount(count: number): string {
  return count.toLocaleString("en-US");
}

function serializeAssignmentContext(root: unknown, milestones: unknown[]): string {
  return JSON.stringify({ task: root, milestones }, null, 2)!;
}

function recordFieldSizes(record: WorkerTaskDefinition): string {
  const serializedRecord = JSON.stringify(record, null, 2)!;
  return Object.keys(record)
    .map((field) => {
      const withoutField: Record<string, unknown> = { ...record };
      delete withoutField[field];
      return { field, chars: serializedRecord.length - JSON.stringify(withoutField, null, 2)!.length };
    })
    .filter(({ chars }) => chars > 0)
    .sort((left, right) => right.chars - left.chars)
    .map(({ field, chars }) => `${field}=${formatCharacterCount(chars)}`)
    .join(", ");
}

function assignmentSizeDiagnostic(taskId: string, assignment: WorkerAssignment, actualSize: number): string {
  const rootSize = serializeAssignmentContext(assignment.root, []).length;
  const records = [`- root ${assignment.root.id}: ${formatCharacterCount(rootSize)} chars (root baseline; includes assignment envelope)`];
  for (const [index, milestone] of assignment.milestones.entries()) {
    const formattedRecord = JSON.stringify(milestone, null, 2)!.split("\n").map((line) => `    ${line}`).join("\n");
    const contribution = formattedRecord.length + (index === 0 ? 4 : 2);
    records.push(`- subtask ${milestone.id}: +${formatCharacterCount(contribution)} chars`);
  }
  const fields = [`Field sizes are individual marginal reductions in standalone record JSON when a property is omitted; they are not additive.`];
  for (const record of [assignment.root, ...assignment.milestones]) {
    fields.push(`  ${record.id}: ${recordFieldSizes(record) || "no measurable fields"}`);
  }
  return [
    `Worker Task ${taskId} definition-of-done context is ${formatCharacterCount(actualSize)} characters; limit is ${formatCharacterCount(WORKER_ASSIGNMENT_CONTEXT_LIMIT)} (${formatCharacterCount(actualSize - WORKER_ASSIGNMENT_CONTEXT_LIMIT)} over).`,
    "Per-record contribution (JSON characters; root is the baseline and subtasks are incremental):",
    ...records,
    ...fields,
    "No assignment fields were truncated. Keep all acceptance, constraints, and validations complete; trim redundant body/context prose or remove information only when it is genuinely unnecessary.",
  ].join("\n");
}

// Keep directions as ordinary chat, not slash commands/skill invocations.
export function workerDirection(request: string): string {
  if (!request.trim()) throw new Error("Worker direction must not be empty.");
  return `Parent request:\n${request.trim()}`;
}

function formatActiveProjectRules(rules: readonly WorkerProjectRule[]): string {
  const newline = String.fromCharCode(10);
  const renderedRules = rules.map(({ category, id, rule }) =>
    `- ${id} (${category}): ${rule.trimEnd().split(newline).join(newline + "  ")}`,
  );
  return [
    "Active project rules (authoritative):",
    ...(renderedRules.length > 0 ? renderedRules : ["(No active project rules.)"]),
  ].join(newline);
}

const MECHANICS = [
  "Work only in this checkout and commit; the owner merges and cleans up, so do not merge, push, delete branches or remove the checkout.",
  "Use relative agent/ paths for tracked Pi files, tandem_read (not the tandem CLI) for Tandem records; installed packages (agent/npm/node_modules, agent/git) are untracked and not in this checkout: use code_search/fetch_content, or worker_ask.",
  "If this needs a plan first, worker_report status=plan and wait for approval (worker_feedback approve:true) before editing.",
  WINDOW_GUIDE_POINTER,
];

export function taskFreeBrief(label: string, brief: string, rules: readonly WorkerProjectRule[]): string {
  return [
    `You are a Worker for "${label}" (Task-free). Your work, in the starter's words:`,
    brief,
    "",
    ...MECHANICS,
    workerReportGuidance(),
    formatActiveProjectRules(rules),
  ].join("\n");
}

export function workerBrief(
  taskId: string,
  assignment: WorkerAssignment,
  planRequired: boolean,
  planAccepted = false,
  activeProjectRules: readonly WorkerProjectRule[] = [],
): string {
  const assignedContext = serializeAssignmentContext(assignment.root, assignment.milestones);
  if (assignedContext.length > WORKER_ASSIGNMENT_CONTEXT_LIMIT) {
    throw new Error(assignmentSizeDiagnostic(taskId, assignment, assignedContext.length));
  }
  return [
    `You are a Worker for Task ${taskId}. Its record follows; read more with tandem_read if needed.`,
    ...MECHANICS,
    ...(planRequired && !planAccepted ? ["This Task is tagged plan-first: submit a plan and wait for explicit approval (worker_feedback approve:true) before editing."] : []),
    ...(planAccepted ? ["Your plan is approved (worker_feedback approve:true); implement it. A new plan (worker_report status=plan) clears the approval."] : []),
    workerReportGuidance(),
    formatActiveProjectRules(activeProjectRules),
    "\nTask:\n" + assignedContext,
  ].join("\n");
}
