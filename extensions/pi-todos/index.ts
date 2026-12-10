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
} from "@earendil-works/pi-coding-agent";
import { NSTAR_JOB } from "../pi-agency/nstar-note.ts";
import { tandemJson } from "../pi-tandem/index.ts";
import { registerWidgetSection, requestWidgetLayoutRender, unregisterWidgetSection } from "../pi-ui/widget-layout";
import { createManageTodoListRenderer } from "../pi-ui/tool-ui/custom-tools/todos";
import { Type } from "typebox";
import {
  applyTodoEntry,
  TODO_STATUSES,
  type ManageTodoListInput,
  type TodoDetails,
  type TodoItem,
} from "./state";
import { subtasksOf, type Subtasks } from "./subtasks";
import { subtaskSectionLines, todoHeaderLine, todoItemLines } from "./view";

const WIDGET_ID = "pi-todos";
const SUBTASKS_WIDGET_ID = "pi-todos-subtasks";
const SUBTASKS_ORDER = 190;

/** The bound Task and the board it belongs to, as pi-agency announces it. */
type TaskBinding = { taskId: string; cwd: string };

/** The tools whose result can change the bound Task's children; nothing else refreshes the section. */
const changesSubtasks = (toolName: string) => toolName.startsWith("tandem_") || toolName === "task_move";

/** One read of the bound Task and its children, through pi-tandem's adapter; Tandem's own error otherwise. */
async function readSubtasks(taskId: string, cwd: string): Promise<Subtasks> {
  return subtasksOf(await tandemJson(["show", taskId, "--json"], cwd));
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

/**
 * One bullet in Pi's `<rules>` section while the tool is active. The tool used
 * to discourage itself and nothing told a Worker when to reach for it, so it
 * went unused; this is the only instruction it needs, and it names the tool.
 */
const PROMPT_GUIDELINES = [
  "Use manage_todo_list for work with three or more steps: write the list before starting, then rewrite it as each step finishes; it is your pane's checklist, and a Worker's list ships with its handoff.",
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

function renderTodoWidgetLines(state: TodoState, theme: any, width: number): string[] {
  const todos = state.read();
  if (todos.length === 0) return [];
  return [todoHeaderLine(todos, theme, width), ...todoItemLines(todos, theme, { width })];
}

function renderSubtaskWidgetLines(subtasks: Subtasks | undefined, theme: any, width: number): string[] {
  return subtasks ? subtaskSectionLines(subtasks, theme, { width }) : [];
}

function persistClearedState(ctx: ExtensionContext): void {
  const appendCustomEntry = (ctx.sessionManager as ExtensionContext["sessionManager"] & {
    appendCustomEntry?: (customType: string, data?: unknown) => unknown;
  }).appendCustomEntry;
  if (typeof appendCustomEntry !== "function") return;
  try {
    // A custom entry is not sent to the model as an orphaned tool result. The
    // marker remains in the branch so a reload reconstructs the explicit clear.
    appendCustomEntry.call(ctx.sessionManager, "pi-todos:clear", { operation: "write", todos: [] });
  } catch {
    // A read-only or legacy session manager may not accept extension entries.
    // The in-memory clear still takes effect for the current runtime.
  }
}

function updateWidget(state: TodoState, ctx: { ui: ExtensionContext["ui"] }, subtasks: () => Subtasks | undefined): void {
  registerWidgetSection(ctx, {
    id: WIDGET_ID,
    order: 200,
    visible: () => state.read().length > 0,
    render: ({ theme, width }) => renderTodoWidgetLines(state, theme, width),
  });
  registerWidgetSection(ctx, {
    id: SUBTASKS_WIDGET_ID,
    order: SUBTASKS_ORDER,
    visible: () => Boolean(subtasks()?.rows.length),
    render: ({ theme, width }) => renderSubtaskWidgetLines(subtasks(), theme, width),
  });
  requestWidgetLayoutRender(ctx);
}

function createTool(state: TodoState, onUpdate: (ctx: ExtensionContext) => void) {
  return {
    name: "manage_todo_list",
    exposure: "model-only",
    label: "Todo List",
    description: TOOL_DESCRIPTION,
    promptGuidelines: PROMPT_GUIDELINES,
    parameters: ManageTodoListParams,
    ...createManageTodoListRenderer(),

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
      onUpdate(ctx);

      const stats = state.stats();
      const message = `Todos have been modified successfully. ${stats.completed}/${stats.total} completed. Continue using the todo list to track progress.`;

      return {
        content: [{ type: "text" as const, text: message }],
        details: { operation: "write", todos: state.read() } satisfies TodoDetails,
      };
    },
  };
}

export default function piTodos(pi: ExtensionAPI) {
  const state = new TodoState();
  /** The live context and session of this instance; a reload's session_start replaces them. */
  let activeCtx: ExtensionContext | undefined;
  let activeSessionId: string | undefined;
  /** The session pi-agency's last announcement belonged to, so a new session does not adopt the old binding. */
  let bindingSessionId: string | undefined;
  let bound: TaskBinding | undefined;
  let subtasks: Subtasks | undefined;
  let reading = false;
  let reread = false;

  function scheduleUpdateWidget(ctx: { ui: ExtensionContext["ui"] }): void {
    const timer = setTimeout(() => {
      try {
        updateWidget(state, ctx, () => subtasks);
      } catch {
        // The context may become stale during /reload or session replacement.
      }
    }, 0);
    (timer as { unref?: () => void }).unref?.();
  }

  function reconstruct(ctx: ExtensionContext) {
    state.loadFromSession(ctx);
    scheduleUpdateWidget(ctx);
  }

  /**
   * One read of the bound Task's children, and the section is redrawn from it.
   * Called only by a hook (session start, a binding, the agent's own Tandem
   * calls), never by a timer; a trigger that lands mid-read sets one re-read
   * instead of overlapping the same read.
   */
  function refreshSubtasks(): void {
    const ctx = activeCtx;
    if (!ctx || !bound) return;
    if (reading) {
      reread = true;
      return;
    }
    reading = true;
    const target = bound;
    readSubtasks(target.taskId, target.cwd)
      .then((next) => {
        if (bound?.taskId === target.taskId) subtasks = next;
      })
      .catch((error) => {
        // The agent's own Tandem call already reported its failure; the pane just drops the stale section.
        subtasks = undefined;
        console.error(`pi-todos: subtasks of ${target.taskId} were not read: ${error instanceof Error ? error.message : String(error)}`);
      })
      .finally(() => {
        reading = false;
        scheduleUpdateWidget(ctx);
        if (reread) {
          reread = false;
          refreshSubtasks();
        }
      });
  }

  /** Adopt one binding announcement: a Task and its board, or neither for a Task-free or unbound job. */
  function applyBinding(event: { sessionId: string; taskId?: string; cwd?: string }): void {
    bindingSessionId = event.sessionId;
    bound = event.taskId && event.cwd ? { taskId: event.taskId, cwd: event.cwd } : undefined;
    subtasks = undefined;
    // An announcement that arrives before this session's own start is adopted there instead.
    if (!activeCtx || bindingSessionId !== activeSessionId) return;
    if (bound) refreshSubtasks();
    else scheduleUpdateWidget(activeCtx);
  }

  pi.events.on(NSTAR_JOB, (value: unknown) => {
    const event = value as { sessionId?: unknown; taskId?: unknown; cwd?: unknown } | undefined;
    if (!event || typeof event.sessionId !== "string") return;
    applyBinding({
      sessionId: event.sessionId,
      taskId: typeof event.taskId === "string" ? event.taskId : undefined,
      cwd: typeof event.cwd === "string" ? event.cwd : undefined,
    });
  });

  pi.on("session_shutdown", async (_event, ctx) => {
    activeCtx = undefined;
    activeSessionId = undefined;
    bindingSessionId = undefined;
    bound = undefined;
    subtasks = undefined;
    unregisterWidgetSection(ctx, WIDGET_ID);
    unregisterWidgetSection(ctx, SUBTASKS_WIDGET_ID);
  });
  pi.on("session_start", async (_event, ctx) => {
    activeCtx = ctx;
    activeSessionId = ctx.sessionManager.getSessionId();
    if (bindingSessionId !== activeSessionId) {
      bindingSessionId = undefined;
      bound = undefined;
      subtasks = undefined;
    }
    reconstruct(ctx);
    if (bound) refreshSubtasks();
  });
  pi.on("session_tree", async (_event, ctx) => reconstruct(ctx));
  pi.on("turn_end", async (_event, ctx) => { scheduleUpdateWidget(ctx); });
  pi.on("tool_result", async (event) => {
    if (bound && changesSubtasks(event.toolName)) refreshSubtasks();
  });

  pi.registerTool(createTool(state, scheduleUpdateWidget));

  pi.registerCommand("todos", {
    description: "Show or clear todo list widget (/todos clear)",
    handler: async (args, ctx) => {
      if ((args ?? "").trim().toLowerCase() === "clear") {
        state.clear();
        persistClearedState(ctx);
        unregisterWidgetSection(ctx, WIDGET_ID);
        ctx.ui.notify("Todo list cleared.", "info");
        return;
      }
      const stats = state.stats();
      updateWidget(state, ctx, () => subtasks);
      ctx.ui.notify(stats.total === 0 ? "No todos." : `${stats.completed}/${stats.total} todos completed.`, "info");
    },
  });
}
