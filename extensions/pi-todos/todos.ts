/**
 * Local clone of manage_todo_list.
 *
 * Based on manage_todo_list by tintinweb:
 * https://github.com/tintinweb/pi-manage-todo-list
 */

import type {
  AgentToolUpdateCallback,
  ExtensionAPI,
  ExtensionContext,
  Theme,
} from "@earendil-works/pi-coding-agent";
import type { Component } from "@earendil-works/pi-tui";
import { truncateToWidth } from "@earendil-works/pi-tui";
import { basename } from "node:path";
import { Type } from "typebox";

export const TODO_STATUSES = ["not-started", "in-progress", "waiting", "completed"] as const;
export type TodoStatus = typeof TODO_STATUSES[number];

export type TodoItem = {
  id: number;
  title: string;
  description: string;
  status: TodoStatus;
};

export type TodoDetails = {
  operation: "read" | "write";
  todos: TodoItem[];
  error?: string;
};

export type ManageTodoListInput = {
  operation: "write" | "read";
  todoList?: TodoItem[];
};

const WIDGET_ID = "pi-todos";
const TITLE_MAX = 60;

/** One glyph per status, and the only status signal beside an item. */
export const TODO_GLYPHS: Record<TodoStatus, string> = {
  "in-progress": "●",
  "not-started": "○",
  completed: "✓",
  waiting: "◌",
};

function todoCounts(todos: TodoItem[]) {
  const counts = { total: todos.length, inProgress: 0, next: 0, waiting: 0, done: 0 };
  for (const todo of todos) {
    if (todo.status === "in-progress") counts.inProgress += 1;
    else if (todo.status === "completed") counts.done += 1;
    else if (todo.status === "waiting") counts.waiting += 1;
    else counts.next += 1;
  }
  return counts;
}

/** `2 in progress · 1 next · 1 waiting · 1 done`, with zero counts left out. */
function todoSummary(todos: TodoItem[]): string {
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

function todoItemLines(todos: TodoItem[], theme: Theme, options: { width?: number; indent?: string } = {}): string[] {
  const indent = options.indent ?? "  ";
  const lines = todos.map((todo) => `${indent}${glyph(theme, todo.status)} ${title(theme, todo)}`);
  if (options.width === undefined) return lines;
  const width = options.width;
  return lines.map((line) => truncateToWidth(line, width));
}

/** The list's header line: an accent `todos` label and the status counts. */
function todoHeaderLine(todos: TodoItem[], theme: Theme, width?: number): string {
  const line = `${theme.bold(theme.fg("accent", "todos"))}${theme.fg("muted", ` · ${todoSummary(todos)}`)}`;
  return width === undefined ? line : truncateToWidth(line, width);
}

const REMIND_AFTER = 20;

type SessionEntry = {
  type?: unknown;
  customType?: unknown;
  data?: unknown;
  message?: {
    role?: unknown;
    toolName?: unknown;
    details?: unknown;
  };
};

function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

/** Apply one session entry to the current todo projection. */
function applyTodoEntry(current: TodoItem[] | undefined, value: unknown): TodoItem[] | undefined {
  const entry = record(value) as SessionEntry | undefined;
  if (!entry) return current;

  if (entry.type === "custom" && entry.customType === "pi-todos:clear") return [];
  // Writes are saved as their own entry, since calls from scripts leave no tool result. Older chats only have the result.
  const written = entry.type === "custom" && entry.customType === "pi-todos:write";
  const message = entry.type === "message" ? entry.message : undefined;
  if (!written && (message?.role !== "toolResult" || message.toolName !== "manage_todo_list")) return current;

  const details = record(written ? entry.data : message?.details);
  if (!Array.isArray(details?.todos)) return current;
  return (details.todos as TodoItem[]).map((todo) => ({ ...todo }));
}

function stringEnum(values: readonly string[], options?: Record<string, unknown>) {
  return Type.Union(values.map((value) => Type.Literal(value)) as any, options);
}

const TodoItemSchema = Type.Object({
  id: Type.Number({ description: "Unique identifier for the todo. Use sequential numbers starting from 1." }),
  title: Type.String({ description: "Concise action-oriented todo label. Displayed in UI." }),
  description: Type.String({ description: "Detailed context, requirements, implementation notes, or acceptance criteria." }),
  status: stringEnum(TODO_STATUSES, {
    description: "not-started: Not begun | in-progress: Currently working (more than one item may be in progress) | waiting: Blocked on someone or something else | completed: Fully finished",
  }),
});

const ManageTodoListParams = Type.Object({
  operation: stringEnum(["write", "read"] as const, {
    description: "write: Replace entire todo list. read: Retrieve current todo list. Always provide the complete list when writing.",
  }),
  todoList: Type.Optional(Type.Array(TodoItemSchema, {
    description: "Complete array of all todo items. Required for write; ignored for read.",
  })),
});

const TOOL_DESCRIPTION = "Read or replace the session's todo list: the pane checklist for multi-step work.";

const PROMPT_GUIDELINES = [
  "Use manage_todo_list for work with three or more steps: write the list first and update it as each step finishes. Call it from a codemode script: tools.manage_todo_list({ operation: \"write\", todoList }).",
];

class TodoState {
  private todos: TodoItem[] = [];

  read(): TodoItem[] {
    return this.todos.map((todo) => ({ ...todo }));
  }

  write(todos: TodoItem[]): void {
    this.todos = todos.map((todo) => ({ ...todo }));
  }

  clear(): void {
    this.todos = [];
  }

  stats() {
    return {
      total: this.todos.length,
      completed: this.todos.filter((todo) => todo.status === "completed").length,
    };
  }

  validate(todos: TodoItem[]): string[] {
    const errors: string[] = [];
    const ids = new Set<number>();
    for (const [index, todo] of todos.entries()) {
      if (!Number.isFinite(todo.id)) errors.push(`Item ${index + 1}: id must be a number`);
      if (ids.has(todo.id)) errors.push(`Duplicate id: ${todo.id}`);
      ids.add(todo.id);
      if (!todo.title?.trim()) errors.push(`Item ${todo.id}: title is required`);
      if (!todo.description?.trim()) errors.push(`Item ${todo.id}: description is required`);
      if (!TODO_STATUSES.includes(todo.status)) {
        errors.push(`Item ${todo.id}: invalid status ${todo.status}`);
      }
    }
    return errors;
  }

  loadFromSession(ctx: ExtensionContext): void {
    let todos: TodoItem[] | undefined = [];
    for (const entry of ctx.sessionManager.getBranch()) {
      todos = applyTodoEntry(todos, entry);
    }
    this.write(todos ?? []);
  }
}

class TodoWidget implements Component {
  constructor(private readonly state: TodoState, private readonly theme: Theme) {}

  render(width: number): string[] {
    const todos = this.state.read();
    if (todos.length === 0) return [];
    return [todoHeaderLine(todos, this.theme, width), ...todoItemLines(todos, this.theme, { width })];
  }

  invalidate(): void {}
}

function updateWidget(state: TodoState, ctx: { ui: ExtensionContext["ui"] }): void {
  try {
    if (state.read().length === 0) ctx.ui.setWidget(WIDGET_ID, undefined);
    else ctx.ui.setWidget(WIDGET_ID, (_tui, theme) => new TodoWidget(state, theme));
  } catch {
    // The context may become stale during /reload or session replacement.
  }
}

function cleanTitle(text: string): string {
  return text
    .replace(/[\u0000-\u001f\u007f-\u009f]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function capTitle(text: string): string {
  const chars = Array.from(text);
  return chars.length > TITLE_MAX ? chars.slice(0, TITLE_MAX).join("").trimEnd() : text;
}

function defaultTitle(pi: ExtensionAPI, ctx: ExtensionContext, sessionName?: string): string {
  const folder = basename(ctx.cwd || process.cwd());
  const name = sessionName ?? pi.getSessionName();
  return name ? `π - ${name} - ${folder}` : `π - ${folder}`;
}

function titleFor(state: TodoState, pi: ExtensionAPI, ctx: ExtensionContext, sessionName?: string): string {
  const todos = state.read();
  if (todos.length === 0) return defaultTitle(pi, ctx, sessionName);
  const done = todos.filter((todo) => todo.status === "completed").length;
  const total = todos.length;
  if (done === total) return capTitle(`${done}/${total} Done`);
  const item = todos.find((todo) => todo.status === "in-progress")
    ?? todos.find((todo) => todo.status !== "completed");
  const label = cleanTitle(item?.title ?? "");
  return capTitle(label ? `${done}/${total} ${label}` : `${done}/${total}`);
}

function syncTitle(state: TodoState, pi: ExtensionAPI, ctx: ExtensionContext, sessionName?: string): void {
  try {
    ctx.ui.setTitle(titleFor(state, pi, ctx, sessionName));
  } catch {
    // The context may become stale during /reload or session replacement.
  }
}

function persistClearedState(ctx: ExtensionContext): void {
  const appendCustomEntry = (ctx.sessionManager as ExtensionContext["sessionManager"] & {
    appendCustomEntry?: (customType: string, data?: unknown) => unknown;
  }).appendCustomEntry;
  if (typeof appendCustomEntry !== "function") return;
  try {
    appendCustomEntry.call(ctx.sessionManager, "pi-todos:clear", { operation: "write", todos: [] });
  } catch {
    // A read-only or legacy session manager may not accept extension entries.
  }
}

type RowPart = { text: string; color?: string };
type RowState = { hasResult?: boolean };

const rowState = (context: { state?: any }): RowState => {
  const state = context.state;
  if (!state.todoRow) state.todoRow = {};
  return state.todoRow as RowState;
};

function renderRow(theme: Theme, width: number, mark: string, markColor: string, tool: string, parts: RowPart[]): string {
  const sep = " " + theme.fg("dim", "·") + " ";
  let line = theme.fg(markColor, mark) + " " + theme.fg("toolTitle", theme.bold(tool));
  for (const part of parts) line += sep + (part.color ? theme.fg(part.color, part.text) : part.text);
  return truncateToWidth(line, Math.max(1, width), "…");
}

class TodoRow implements Component {
  constructor(private readonly lines: (width: number) => string[]) {}

  render(width: number): string[] {
    return this.lines(width);
  }

  invalidate(): void {}
}

function resultText(result: { content?: unknown }): string {
  return (Array.isArray(result.content) ? result.content : [])
    .filter((block: any) => block?.type === "text" && typeof block.text === "string")
    .map((block: any) => block.text as string)
    .join("\n");
}

function createTodoRowRenderer() {
  return {
    renderShell: "self" as const,

    renderCall(args: ManageTodoListInput, theme: Theme, context: any): Component {
      const compact = rowState(context);
      const pad = Math.max(0, context.outputPad ?? 0);
      const expanded = context.expanded === true;
      return new TodoRow((width) => {
        if (compact.hasResult) return [];
        const inner = Math.max(1, width - pad * 2);
        const count = Array.isArray(args?.todoList) ? args.todoList.length : 0;
        const parts: RowPart[] = [{
          text: args?.operation === "read" ? "reading…" : `writing ${count}…`,
          color: "muted",
        }];
        const lines = [renderRow(theme, inner, "…", "warning", "todos", parts)];
        if (expanded && Array.isArray(args?.todoList) && args.todoList.length > 0) {
          lines.push(...todoItemLines(args.todoList as TodoItem[], theme, { width: inner, indent: "  " }));
        }
        return lines.map((line) => " ".repeat(pad) + line);
      });
    },

    renderResult(result: any, options: { expanded?: boolean }, theme: Theme, context: any): Component {
      const compact = rowState(context);
      compact.hasResult = true;
      const pad = Math.max(0, context.outputPad ?? 0);
      const expanded = options.expanded === true;
      const details = result.details as TodoDetails | undefined;
      const args = context.args as ManageTodoListInput | undefined;
      const operation = details?.operation ?? args?.operation ?? "write";
      const todos = Array.isArray(details?.todos)
        ? details.todos
        : Array.isArray(args?.todoList) ? args.todoList : [];
      const failed = context.isError === true;

      return new TodoRow((width) => {
        const inner = Math.max(1, width - pad * 2);
        const parts: RowPart[] = [];
        let mark = "✓";
        let markColor = "success";
        if (failed) {
          mark = "✗";
          markColor = "error";
          parts.push({ text: `${operation} failed`, color: "error" });
          const failureLines = resultText(result).split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
          const reason = failureLines.find((line) => !/^(?:Error:\s*)?Validation failed:?$/i.test(line));
          const first = (reason ?? failureLines[0])?.replace(/^-\s*/, "");
          if (first) parts.push({ text: first, color: "warning" });
        } else {
          parts.push({ text: `${operation === "read" ? "read" : "wrote"} ${todos.length}`, color: "muted" });
          parts.push({ text: todoSummary(todos), color: "muted" });
        }
        const lines = [renderRow(theme, inner, mark, markColor, "todos", parts)];
        if (expanded && !failed && todos.length > 0) {
          lines.push(...todoItemLines(todos, theme, { width: inner, indent: "  " }));
        }
        return lines.map((line) => " ".repeat(pad) + line);
      });
    },
  };
}

function createTool(
  state: TodoState,
  pi: ExtensionAPI,
  onUpdate: (ctx: ExtensionContext) => void,
) {
  return {
    name: "manage_todo_list",
    label: "Todo List",
    description: TOOL_DESCRIPTION,
    promptGuidelines: PROMPT_GUIDELINES,
    parameters: ManageTodoListParams,
    ...createTodoRowRenderer(),

    async execute(
      _toolCallId: string,
      params: ManageTodoListInput,
      _signal: AbortSignal | undefined,
      _onStreamUpdate: AgentToolUpdateCallback<TodoDetails | undefined> | undefined,
      ctx: ExtensionContext,
    ) {
      if (params.operation === "read") {
        const todos = state.read();
        return {
          content: [{ type: "text" as const, text: todos.length ? JSON.stringify(todos, null, 2) : "No todos." }],
          details: { operation: "read", todos } satisfies TodoDetails,
        };
      }

      const todoList = params.todoList;
      if (!todoList || !Array.isArray(todoList)) {
        throw new Error("Error: todoList is required for write operation.");
      }

      const errors = state.validate(todoList as TodoItem[]);
      if (errors.length > 0) {
        throw new Error(`Validation failed:\n${errors.map((e) => `- ${e}`).join("\n")}`);
      }

      state.write(todoList as TodoItem[]);
      pi.appendEntry("pi-todos:write", { todos: state.read() });
      onUpdate(ctx);
      syncTitle(state, pi, ctx);

      const stats = state.stats();
      const message = `Todos have been modified successfully. ${stats.completed}/${stats.total} completed. Continue using the todo list to track progress.`;

      return {
        content: [{ type: "text" as const, text: message }],
        details: { operation: "write", todos: state.read() } satisfies TodoDetails,
      };
    },
  };
}

export function registerTodos(pi: ExtensionAPI) {
  const state = new TodoState();

  const refresh = (ctx: ExtensionContext, sessionName?: string) => {
    updateWidget(state, ctx);
    syncTitle(state, pi, ctx, sessionName);
  };

  const reconstruct = (ctx: ExtensionContext) => {
    state.loadFromSession(ctx);
    refresh(ctx);
  };

  pi.on("session_shutdown", async (_event, ctx) => {
    try { ctx.ui.setWidget(WIDGET_ID, undefined); } catch { /* stale ctx */ }
  });
  pi.on("session_start", async (_event, ctx) => reconstruct(ctx));
  pi.on("session_tree", async (_event, ctx) => reconstruct(ctx));
  pi.on("agent_start", async (_event, ctx) => syncTitle(state, pi, ctx));
  pi.on("session_info_changed", async (event, ctx) => syncTitle(state, pi, ctx, event.name));

  pi.registerTool(createTool(state, pi, (ctx) => updateWidget(state, ctx)));

  // Agents forget the list during long work, so the sidebar sits at 0/5. After REMIND_AFTER tool
  // calls without an update, one line on the next result asks for it.
  let calls = 0;
  pi.on("tool_result", (event) => {
    // -1 for a call from a script, so the script's own result does not count.
    if (event.toolName === "manage_todo_list") { calls = event.parentToolCallId ? -1 : 0; return; }
    if (event.parentToolCallId) return;
    const { total, completed } = state.stats();
    if (total === 0 || completed === total || ++calls < REMIND_AFTER) return;
    calls = 0;
    const text = `[todo reminder] Your list still says ${completed}/${total}. Call tools.manage_todo_list in a codemode script now to mark what is finished and what you are on, then carry on.`;
    return { content: [...event.content, { type: "text" as const, text }], structuredContent: event.structuredContent };
  });

  pi.registerCommand("todos", {
    description: "Show or clear todo list widget (/todos clear)",
    handler: async (args, ctx) => {
      if ((args ?? "").trim().toLowerCase() === "clear") {
        state.clear();
        persistClearedState(ctx);
        refresh(ctx);
        ctx.ui.notify("Todo list cleared.", "info");
        return;
      }
      const stats = state.stats();
      refresh(ctx);
      ctx.ui.notify(stats.total === 0 ? "No todos." : `${stats.completed}/${stats.total} todos completed.`, "info");
    },
  });
}
