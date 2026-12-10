import type { Theme } from "@earendil-works/pi-coding-agent";
import { truncateToWidth } from "@earendil-works/pi-tui";
import type { TodoItem, TodoStatus } from "./state";
import type { Subtasks } from "./subtasks";

/**
 * One glyph per status, and the only status signal beside an item: no status
 * words appear next to a row. The widget and the tool card both render through
 * this module so they cannot drift apart.
 */
export const TODO_GLYPHS: Record<TodoStatus, string> = {
  "in-progress": "●",
  "not-started": "○",
  completed: "✓",
  waiting: "◌",
};

type TodoCounts = {
  total: number;
  inProgress: number;
  next: number;
  waiting: number;
  done: number;
};

export function todoCounts(todos: TodoItem[]): TodoCounts {
  const counts: TodoCounts = { total: todos.length, inProgress: 0, next: 0, waiting: 0, done: 0 };
  for (const todo of todos) {
    if (todo.status === "in-progress") counts.inProgress += 1;
    else if (todo.status === "completed") counts.done += 1;
    else if (todo.status === "waiting") counts.waiting += 1;
    else counts.next += 1;
  }
  return counts;
}

/** `2 in progress · 1 next · 1 waiting · 1 done`, with zero counts left out. */
export function todoSummary(todos: TodoItem[]): string {
  const counts = todoCounts(todos);
  if (counts.total === 0) return "no todos";
  return [
    counts.inProgress > 0 ? `${counts.inProgress} in progress` : undefined,
    counts.next > 0 ? `${counts.next} next` : undefined,
    counts.waiting > 0 ? `${counts.waiting} waiting` : undefined,
    counts.done > 0 ? `${counts.done} done` : undefined,
  ].filter((part): part is string => Boolean(part)).join(" · ");
}

function glyph(theme: Theme, status: TodoStatus): string {
  const mark = TODO_GLYPHS[status] ?? "○";
  if (status === "in-progress") return theme.fg("accent", mark);
  if (status === "completed") return theme.fg("dim", mark);
  if (status === "waiting") return theme.fg("muted", mark);
  return mark;
}

function title(theme: Theme, row: { title: string; status: TodoStatus }): string {
  return row.status === "completed" ? theme.fg("dim", theme.strikethrough(row.title)) : row.title;
}

export function todoItemLines(todos: TodoItem[], theme: Theme, options: { width?: number; indent?: string } = {}): string[] {
  const indent = options.indent ?? "  ";
  const lines = todos.map((todo) => `${indent}${glyph(theme, todo.status)} ${title(theme, todo)}`);
  if (options.width === undefined) return lines;
  const width = options.width;
  return lines.map((line) => truncateToWidth(line, width));
}

/** The list's header line: an accent `todos` label and the status counts. */
export function todoHeaderLine(todos: TodoItem[], theme: Theme, width?: number): string {
  const line = `${theme.bold(theme.fg("accent", "todos"))}${theme.fg("muted", ` · ${todoSummary(todos)}`)}`;
  return width === undefined ? line : truncateToWidth(line, width);
}

/**
 * `● 2  ○ 1  ◌ 1  ✓ 1`, the same glyph vocabulary as the rows with zero counts
 * left out: the one body line of the card, the way the Bash card carries its
 * command.
 */
export function todoGlyphCountsRow(todos: TodoItem[], theme: Theme): string {
  const counts = todoCounts(todos);
  return [
    counts.inProgress > 0 ? `${theme.fg("accent", TODO_GLYPHS["in-progress"])} ${counts.inProgress}` : undefined,
    counts.next > 0 ? `${TODO_GLYPHS["not-started"]} ${counts.next}` : undefined,
    counts.waiting > 0 ? `${theme.fg("muted", TODO_GLYPHS.waiting)} ${counts.waiting}` : undefined,
    counts.done > 0 ? `${theme.fg("dim", TODO_GLYPHS.completed)} ${counts.done}` : undefined,
  ].filter((part): part is string => Boolean(part)).join("  ");
}

/** How many open subtasks the pane shows before it summarises the rest. */
export const SUBTASK_ROW_LIMIT = 5;

/**
 * `subtasks · task-406 · 7 of 21 finished`, the bound Task above the local list.
 * Finished counts a canceled subtask: Tandem archives completion and
 * cancellation in the same place, so the words never claim which one.
 */
export function subtaskHeaderLine(subtasks: Subtasks, theme: Theme, width?: number): string {
  const finished = subtasks.rows.filter((row) => row.status === "completed").length;
  const line = `${theme.bold(theme.fg("accent", "subtasks"))}${theme.fg("muted", ` · ${subtasks.taskId} · ${finished} of ${subtasks.rows.length} finished`)}`;
  return width === undefined ? line : truncateToWidth(line, width);
}

/**
 * The header, up to `limit` open rows in `subtasksOf`'s order, then one muted
 * line naming what was left out. Finished subtasks stay folded into the header
 * count: the board's detail card lists them in full.
 */
export function subtaskSectionLines(subtasks: Subtasks, theme: Theme, options: { width?: number; limit?: number } = {}): string[] {
  const open = subtasks.rows.filter((row) => row.status !== "completed");
  const shown = open.slice(0, options.limit ?? SUBTASK_ROW_LIMIT);
  const lines = [
    subtaskHeaderLine(subtasks, theme, options.width),
    ...shown.map((row) => `  ${glyph(theme, row.status)} ${title(theme, row)}`),
  ];
  if (open.length > shown.length) lines.push(theme.fg("muted", `  … ${open.length - shown.length} more open`));
  return options.width === undefined ? lines : lines.map((line) => truncateToWidth(line, options.width!));
}
