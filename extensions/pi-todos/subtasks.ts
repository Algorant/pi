import type { TodoStatus } from "./state";

/**
 * The bound Task's direct children as one read-only projection of the record
 * `tandem show <id> --json` already returns. Pure: no I/O, no file, no cache.
 */
export type SubtaskRow = {
  id: string;
  title: string;
  status: TodoStatus;
};

export type Subtasks = {
  taskId: string;
  rows: SubtaskRow[];
};

function record(value: unknown): Record<string, any> | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, any> : undefined;
}

/**
 * A child in Logs is finished, by completion or by cancellation: Tandem archives
 * both there and the child summary carries no resolution field, so the section
 * says "finished" and never claims one of the two.
 */
function statusOf(child: Record<string, any>): TodoStatus {
  if (child.location === "logs") return "completed";
  // A blocked Accord keeps its state (often in-progress), so blocking is read first.
  if (child.accordStatus === "blocked" || child.state === "blocked" || child.state === "waiting") return "waiting";
  if (child.accordStatus === "claimed" || child.state === "in-progress") return "in-progress";
  return "not-started";
}

/** Display order: the working child first, then blocked, then next, then finished. Ids keep board order inside a state. */
const ORDER: Record<TodoStatus, number> = { "in-progress": 0, waiting: 1, "not-started": 2, completed: 3 };

export function subtasksOf(task: Record<string, any>): Subtasks {
  const children = Array.isArray(task.children) ? task.children : [];
  const rows = children
    .map(record)
    .filter((child): child is Record<string, any> => Boolean(child) && typeof child!.id === "string")
    .map((child) => ({ id: child.id as string, title: String(child.title ?? ""), status: statusOf(child) }));
  rows.sort((a, b) => ORDER[a.status] - ORDER[b.status] || a.id.localeCompare(b.id, undefined, { numeric: true }));
  return { taskId: String(task.id), rows };
}
