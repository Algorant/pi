import { execFile as execFileCallback } from "node:child_process";
import { homedir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { dropToolSummary } from "../lib/tool-summary.ts";
import { createTaskMoveRenderer } from "../pi-ui/tool-ui/custom-tools/task-move.ts";

const execFile = promisify(execFileCallback);
export const HERDRA_TASKS = join(homedir(), "Projects/herdra/bin/herdra");

const taskIdPattern = "^task-[0-9]+$";
const assigneePattern = "^pi:[a-z0-9]+(?:-[a-z0-9]+)*$";

export type TaskMoveInput = {
  action: "start" | "review" | "withdraw" | "answer" | "hold" | "resume";
  board: string;
  route?: string;
  title?: string;
  body?: string;
  task?: string;
  self?: "self";
  assignee?: string;
  decision?: "approve" | "planning" | "decide" | "look" | "action";
  question?: string;
  questionId?: string;
  answer?: "reply" | "decline" | "accept";
  note?: string;
  feedback?: string;
  reason?: string;
};

type TaskMoveDetails = {
  ok: boolean;
  command: string;
  args: string[];
  response?: unknown;
  deliveryError?: unknown;
  recordError?: unknown;
  stderr?: string;
};

export function assertRootTaskId(task: string): void {
  if (!new RegExp(taskIdPattern).test(task)) throw new Error("Root task id required; subtasks are not supported.");
}

function required(value: string | undefined, label: string): string {
  if (typeof value !== "string" || !value.trim()) throw new Error(`${label} is required.`);
  return value;
}

export function taskMoveArgs(input: TaskMoveInput): string[] {
  const board = required(input.board, "board");
  if (input.action === "start" && input.task) {
    assertRootTaskId(input.task);
    if (input.self !== undefined || input.assignee !== undefined) {
      if (input.route !== undefined) throw new Error("Child claims do not take a route; use route for an existing-task route start.");
      if (input.self !== "self" || !input.assignee || !new RegExp(assigneePattern).test(input.assignee)) throw new Error("Child claim requires self and assignee pi:<slug>.");
      return ["--json", "tasks", "start", board, input.task, "self", input.assignee];
    }
    return ["--json", "tasks", "start", board, input.task, required(input.route, "route")];
  }
  if (input.action === "start") {
    if (input.self || input.assignee) throw new Error("Task child claims require task, self and assignee together.");
    return ["--json", "tasks", "start", board, required(input.route, "route"), required(input.title, "title"), required(input.body, "body")];
  }
  const task = required(input.task, "task");
  assertRootTaskId(task);
  if (input.action === "review") return ["--json", "tasks", "review", board, task, required(input.decision, "decision"), required(input.question, "question")];
  if (input.action === "withdraw") return ["--json", "tasks", "withdraw", board, task, required(input.questionId, "questionId"), required(input.reason, "reason")];
  if (input.action === "answer") return ["--json", "tasks", "answer", board, task, required(input.questionId, "questionId"), required(input.answer, "answer"), required(input.note, "note"), ...(input.feedback === undefined ? [] : [required(input.feedback, "feedback")])];
  if (input.action === "hold") return ["--json", "tasks", "hold", board, task, required(input.reason, "reason")];
  if (input.action === "resume") return ["--json", "tasks", "resume", board, task];
  throw new Error(`Unknown task_move action: ${String(input.action)}.`);
}

function fields(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function errorDetails(response: unknown): Pick<TaskMoveDetails, "deliveryError" | "recordError"> {
  const root = fields(response);
  const data = fields(root.data);
  const row = fields(root.row);
  const dataRow = fields(data.row);
  const deliveryError = root.deliveryError ?? data.deliveryError ?? row.deliveryError ?? dataRow.deliveryError;
  const recordError = root.recordError ?? data.recordError ?? row.recordError ?? dataRow.recordError;
  return {
    ...(deliveryError !== undefined ? { deliveryError } : {}),
    ...(recordError !== undefined ? { recordError } : {}),
  };
}

export async function runTaskMove(input: TaskMoveInput, executable = HERDRA_TASKS, signal?: AbortSignal): Promise<{ text: string; details: TaskMoveDetails }> {
  const args = taskMoveArgs(input);
  try {
    const { stdout } = await execFile(executable, args, { encoding: "utf8", maxBuffer: 1024 * 1024, signal });
    let response: unknown;
    try { response = JSON.parse(stdout); }
    catch { throw new Error(`${executable} --json tasks printed invalid JSON: ${stdout.trim().slice(0, 500)}`); }
    const errors = errorDetails(response);
    const hasRecordError = errors.deliveryError !== undefined || errors.recordError !== undefined;
    const details: TaskMoveDetails = { ok: !hasRecordError, command: executable, args, response, ...errors };
    return { text: JSON.stringify(response, null, 2), details };
  } catch (error) {
    const failure = error as { message?: string; stdout?: string; stderr?: string; code?: string | number };
    let response: unknown;
    try { response = failure.stdout ? JSON.parse(failure.stdout) : undefined; } catch { /* retain raw stdout below */ }
    const errors = errorDetails(response);
    const detail = [failure.stderr, failure.stdout, failure.message].filter(Boolean).join("\n").trim();
    const text = `${executable} ${args.join(" ")} failed${failure.code !== undefined ? ` (exit ${failure.code})` : ""}:\n${detail.slice(0, 4000) || "No diagnostic output."}`;
    return { text, details: { ok: false, command: executable, args, ...errors, ...(failure.stderr ? { stderr: failure.stderr } : {}) } };
  }
}

export function registerTaskMove(pi: ExtensionAPI): void {
  pi.registerTool({
    name: "task_move",
    label: "Task Move",
    description: "Move a root task through Herdra's task lifecycle. Calls the Herdra CLI only; it does not write Tandem. start creates with board+route+title+body, routes an existing task with board+task+route (route self needs no assignee), or claims a Worker/manus task with board+task+self+assignee pi:<slug>. review uses board+task+decision+question (decision is approve, planning, decide, look or action); review notes: line 1 is a plain-text headline of at most 80 characters; Look and Action headlines must be statements without a question mark, while Approve, Planning and Decide ask one question; a Planning open question puts `Open question.` on its own line, an Action finding puts `Finding.` on its own line; a decide review lists 2-5 choices with one marked recommended. withdraw uses board+task+questionId+reason; answer uses board+task+questionId+answer+note and optional trailing feedback; hold uses board+task+reason; resume uses board+task. Hold and resume are Herdra's only, on Algorant's direct instruction (or his window click); reason carries his words. Root task ids only; subtasks fail. Hold/resume do not send inbox requests. Nonzero CLI exits return isError and are not retried. Inherits HC_TERMINAL_ID; cwd is not authority.",
    promptSnippet: "Move a root task through Herdra's task lifecycle without writing Tandem directly.",
    promptGuidelines: ["Use task_move for Herdra-owned task lifecycle operations; do not write Tandem directly for these transitions."],
    parameters: Type.Object({
      action: Type.Union([Type.Literal("start"), Type.Literal("review"), Type.Literal("withdraw"), Type.Literal("answer"), Type.Literal("hold"), Type.Literal("resume")]),
      board: Type.String({ minLength: 1 }),
      route: Type.Optional(Type.String({ minLength: 1, description: "Existing-task route for start (including self), or the route for a new task." })),
      title: Type.Optional(Type.String({ minLength: 1 })),
      body: Type.Optional(Type.String({ minLength: 1 })),
      task: Type.Optional(Type.String({ pattern: taskIdPattern })),
      self: Type.Optional(Type.Literal("self")),
      assignee: Type.Optional(Type.String({ pattern: assigneePattern })),
      decision: Type.Optional(Type.Union([Type.Literal("approve"), Type.Literal("planning"), Type.Literal("decide"), Type.Literal("look"), Type.Literal("action")])),
      question: Type.Optional(Type.String({ minLength: 1 })),
      questionId: Type.Optional(Type.String({ minLength: 1 })),
      answer: Type.Optional(Type.Union([Type.Literal("reply"), Type.Literal("decline"), Type.Literal("accept")])),
      note: Type.Optional(Type.String({ minLength: 1 })),
      feedback: Type.Optional(Type.String({ minLength: 1 })),
      reason: Type.Optional(Type.String({ minLength: 1 })),
    }, { additionalProperties: false }),
    prepareArguments: dropToolSummary,
    ...createTaskMoveRenderer(),
    async execute(_id, params: TaskMoveInput, signal) {
      const result = await runTaskMove(params, HERDRA_TASKS, signal);
      return { content: [{ type: "text", text: result.text }], details: result.details, ...(result.details.ok ? {} : { isError: true }) };
    },
  });
}
