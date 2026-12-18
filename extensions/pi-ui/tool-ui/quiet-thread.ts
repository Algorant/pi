import { ToolExecutionComponent, type Theme } from "@earendil-works/pi-coding-agent";
import { truncateToWidth } from "@earendil-works/pi-tui";
import { themeSignature } from "./core/render-cache";
import { formatDuration, statusIcon, toolName, truncatePlain } from "./core/text";
import { readToolTiming } from "./core/timing";
import {
  QUIET_ENTRY_TYPE,
  classifyToolResult,
  quietRowLine,
  quietRowTarget,
  type QuietLevel,
  type QuietVerdict,
} from "./quiet";

/**
 * Quieter Quiet Mode thread presentation (steps 2-4), built on one guarded
 * prototype patch of Pi's own tool-row component.
 *
 * Pi's `ToolExecutionComponent.render` puts one blank line above every tool row
 * (the self-shell branch pushes `""`, the default shell's Box pads vertically),
 * so consecutive rows cannot stack from outside. This module probes that exact
 * seam (`ToolExecutionComponent.prototype.render` and `setExpanded`) and replaces
 * only the final row lines; execution, stored results, expansion state, HTML
 * export and Pi's session data stay Pi's. If the seam is missing the install
 * returns a reason and nothing is patched: the existing quiet renderer wrapper
 * keeps drawing today's Quiet rows, and quiet-mode.ts shows one visible
 * diagnostic.
 *
 * Rows are rebuilt from Pi's session branch, never from renderer-private state, so
 * every top-level tool call is covered (built-in, pi-ui card, or foreign) and
 * `/reload` rebuilds identical lines. A turn's calls (since the last user or
 * custom message) share one counted line at their first call; failures, warnings,
 * ask_me questions and blocking results draw their own line. Calm draws no line
 * for successful or running calls at all and leaves failures and questions in the
 * thread. Ctrl+O (Pi's expanded state) always calls the untouched original, so
 * every full card is one keystroke away.
 */

/** The state quiet-mode.ts hands to the seam; every value is read at render time. */
export type ThreadPresentation = {
  level: () => QuietLevel;
  theme: () => Theme | undefined;
  branch: () => BranchEntry[];
  /** Pi's current leaf entry id: a cheap stand-in for the branch, which changes exactly when it moves. */
  leaf: () => string;
  /** Start time of a currently running top-level call, recorded from Pi's own event. */
  liveStartedAt: (toolCallId: string) => number | undefined;
  /** The seam's assumptions failed at render time; quiet-mode.ts degrades once, loudly. */
  degrade: (reason: string) => void;
};

export type SeamResult = { ok: true } | { ok: false; reason: string };

type Entry = {
  id?: unknown;
  type?: unknown;
  customType?: unknown;
  message?: {
    role?: unknown;
    content?: unknown;
    toolCallId?: unknown;
    toolName?: unknown;
    details?: unknown;
    isError?: unknown;
  };
};
type BranchEntry = Entry;
type ContentBlock = { type?: unknown; id?: unknown; name?: unknown; arguments?: unknown; text?: unknown };
type ResultLike = { content?: unknown; details?: unknown; isError?: boolean };

type ToolRow = {
  toolName?: unknown;
  toolCallId?: unknown;
  args?: unknown;
  result?: ResultLike;
  isPartial?: boolean;
  expanded?: boolean;
  hideComponent?: boolean;
  imageComponents?: unknown[];
};

type Group = { ids: string[]; names: string[]; live: boolean };

type Call = {
  id: string;
  name: string;
  args: unknown;
  verdict: QuietVerdict;
  running: boolean;
  attention: boolean;
  group?: Group;
  startedAt?: number;
  endedAt?: number;
  display: boolean;
  leadingBlank: boolean;
  /** The drawn line can change without a new entry: this call or its group still runs (the duration ticks). */
  live: boolean;
};

type Item = { kind: "text"; } | { kind: "user"; } | { kind: "break"; } | { kind: "call"; id: string; name: string; args: unknown };

/**
 * Custom entries whose renderer draws a visible card in the transcript. Every other
 * custom entry (pi-request-metrics, nstar-note, pi-reload bookkeeping, the quiet-mode
 * state, model and profile records) renders nothing, so it must not split a turn's
 * tool calls or clear Calm's working line between model rounds.
 */
const VISIBLE_CUSTOM_ENTRY_TYPES = new Set(["pi-model-cutover", "pi-reload-summary"]);

function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
}

function array(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

function string(value: unknown): string {
  return typeof value === "string" ? value : "";
}

/**
 * A result that needs a human answer, beyond error/warning. `ask_me` always breaks
 * out; any tool whose result carries the question envelope (questions or a
 * questionId, the shape pi-ui's ask and worker cards use) breaks out too.
 */
function needsAnswer(name: string, details: Record<string, unknown> | undefined): boolean {
  if (name === "ask_me") return true;
  if (!details) return false;
  if (typeof details.questionId === "string" && details.questionId.length > 0) return true;
  return array(details.questions).length > 0;
}

/** `task_move` → `task move`; the counted line uses this plain form. */
function groupLabel(name: string): string {
  return name.replace(/[_-]+/g, " ").trim() || "tool";
}

/**
 * The turn index: results, then the ordered visible items, then one group per
 * turn. It recomputes only when the branch leaf or the quiet level changes, so a
 * frame with no new entries costs a signature comparison per row.
 */
class ThreadIndex {
  private key = "";
  private calls = new Map<string, Call>();
  // Settled rows' drawn lines, by width and theme signature: a settled line
  // changes only with a new entry, which recomputes. The theme signature, not
  // the proxy's reference, detects a theme swap.
  private drawn = new Map<string, { width: number; signature: string; lines: string[] }>();
  // The latest group only counts as the current turn when a user/custom message
  // did not follow it; otherwise a turn with no calls yet has no live line.
  private current: Group | undefined;

  constructor(private readonly presentation: ThreadPresentation) {}

  reset(): void {
    this.key = "";
    this.calls.clear();
    this.drawn.clear();
    this.current = undefined;
  }

  /** The settled row's lines drawn earlier at this width and theme, if any. */
  cachedLines(id: string, width: number, signature: string): string[] | undefined {
    const hit = this.drawn.get(id);
    return hit && hit.width === width && hit.signature === signature ? hit.lines.slice() : undefined;
  }

  storeLines(id: string, width: number, signature: string, lines: string[]): void {
    this.drawn.set(id, { width, signature, lines });
  }

  view(id: string): Call | undefined {
    this.refresh();
    return this.calls.get(id);
  }

  /** The current turn's group: everything since the last user or custom message. */
  lastGroup(): { group: Group; calls: Call[] } | undefined {
    this.refresh();
    const group = this.current;
    if (!group) return undefined;
    const calls = this.members(group);
    return calls.length > 0 ? { group, calls } : undefined;
  }

  members(group: Group): Call[] {
    return group.ids.map((id) => this.calls.get(id)).filter((call): call is Call => call !== undefined);
  }

  private refresh(): void {
    // Every tool row asks on every frame, so the check must not walk the session:
    // the leaf id moves exactly when the branch does, and only then is it read.
    const key = `${this.presentation.level()}\u0000${this.presentation.leaf()}`;
    if (key === this.key) return;
    let entries: BranchEntry[] = [];
    try {
      entries = this.presentation.branch();
    } catch {
      entries = [];
    }
    this.key = key;
    this.compute(entries);
  }

  private compute(entries: BranchEntry[]): void {
    this.calls = new Map();
    this.drawn.clear();
    this.current = undefined;

    const results = new Map<string, ResultLike>();
    for (const entry of entries) {
      const message = entry?.message;
      if (entry.type !== "message" || message?.role !== "toolResult") continue;
      if (typeof message.toolCallId !== "string") continue;
      results.set(message.toolCallId, {
        content: message.content,
        details: message.details,
        isError: message.isError === true,
      });
    }

    const items: Item[] = [];
    for (const entry of entries) {
      if (entry.type === "message") {
        const message = entry.message;
        if (message?.role === "toolResult") continue;
        if (message?.role === "assistant") {
          for (const block of array(message.content) as ContentBlock[]) {
            if (block?.type === "text" && typeof block.text === "string" && block.text.trim().length > 0) {
              items.push({ kind: "text" });
            } else if (block?.type === "toolCall" && typeof block.id === "string") {
              items.push({ kind: "call", id: block.id, name: string(block.name), args: block.arguments });
            }
          }
          continue;
        }
        // A user message starts a new turn and its markdown already ends with a blank
        // padding row; custom or system messages start a turn too.
        items.push({ kind: message?.role === "user" ? "user" : "break" });
        continue;
      }
      if (entry.type === "custom") {
        // Invisible bookkeeping entries are not conversation content: only a custom
        // entry with a visible transcript card breaks the turn.
        if (VISIBLE_CUSTOM_ENTRY_TYPES.has(String(entry.customType))) items.push({ kind: "break" });
        continue;
      }
      // Any other entry may render a card or summary with its own spacing.
      items.push({ kind: "break" });
    }

    let run: Group | undefined;
    const flush = (): Group | undefined => {
      if (!run) return undefined;
      const group = run;
      for (const id of group.ids) {
        const call = this.calls.get(id);
        if (call) {
          call.group = group;
          if (group.live) call.live = true;
        }
      }
      run = undefined;
      return group;
    };

    for (const item of items) {
      if (item.kind !== "call") {
        // Assistant text does not end the turn: every call of a turn shares one line.
        if (item.kind === "break" || item.kind === "user") {
          flush();
          this.current = undefined;
        }
        continue;
      }
      const known = results.get(item.id);
      const verdict = classifyToolResult(item.name, item.args, known, known === undefined);
      const attention = verdict.kind === "error" || verdict.kind === "warning" || needsAnswer(item.name, record(known?.details));
      const timing = readToolTiming(known?.details);
      const call: Call = {
        id: item.id,
        name: item.name,
        args: item.args,
        verdict,
        running: known === undefined,
        attention,
        startedAt: timing?.startedAt,
        endedAt: timing?.endedAt,
        display: false,
        leadingBlank: false,
        live: known === undefined,
      };
      this.calls.set(item.id, call);
      if (attention) continue;
      run ??= { ids: [], names: [], live: false };
      run.ids.push(item.id);
      run.names.push(item.name);
      if (call.running) run.live = true;
    }
    const last = flush();
    if (last) this.current = last;

    // Visibility and the one blank line: only the first line of a turn's group
    // (or a broken-out row) is drawn, and a blank appears only where text meets
    // the first visible tool row. Ctrl+O bypasses all of this in the patch below.
    const calm = this.presentation.level() === "calm";
    let lastVisibleTool = false;
    // A user message's markdown ends with its own blank padding row, so the first
    // tool row after it needs no second blank from the thread.
    let blankSupplied = false;
    for (const item of items) {
      if (item.kind === "text") {
        lastVisibleTool = false;
        blankSupplied = false;
        continue;
      }
      if (item.kind === "user") {
        lastVisibleTool = false;
        blankSupplied = true;
        continue;
      }
      if (item.kind === "break") {
        lastVisibleTool = false;
        blankSupplied = false;
        continue;
      }
      const call = this.calls.get(item.id);
      if (!call) continue;
      call.leadingBlank = !lastVisibleTool && !blankSupplied;
      const owner = call.group === undefined || call.group.ids[0] === call.id;
      call.display = call.attention || (!calm && owner);
      if (call.display) {
        lastVisibleTool = true;
        blankSupplied = false;
      }
    }
  }
}

/** `3 tools` and `bash ×2 · tandem read`, in first-seen order, counts only when >1. */
function countedRun(theme: Theme, names: string[]): string {
  const order: string[] = [];
  const totals = new Map<string, number>();
  for (const name of names) {
    if (!totals.has(name)) order.push(name);
    totals.set(name, (totals.get(name) ?? 0) + 1);
  }
  return order.map((name) => {
    const label = toolName(theme, groupLabel(name));
    const count = totals.get(name) ?? 1;
    return count > 1 ? `${label} ${theme.fg("muted", `×${count}`)}` : label;
  }).join(theme.fg("dim", " · "));
}

function groupSpan(members: Call[], presentation: ThreadPresentation): { running?: Call; durationMs?: number } {
  const running = members.find((call) => call.running);
  const starts = members
    .map((call) => call.startedAt ?? presentation.liveStartedAt(call.id))
    .filter((value): value is number => value !== undefined);
  if (starts.length === 0) return { running };
  const first = Math.min(...starts);
  if (running) return { running, durationMs: Date.now() - first };
  const ends = members
    .map((call) => call.endedAt)
    .filter((value): value is number => value !== undefined);
  if (ends.length === 0) return { running };
  return { durationMs: Math.max(...ends) - first };
}

/** `● 3 tools · task move · manus start ×2 · now: manus start · 14s` */
function turnLine(theme: Theme, group: Group, members: Call[], presentation: ThreadPresentation): string {
  const span = groupSpan(members, presentation);
  const total = group.ids.length;
  const parts = [
    statusIcon(theme, span.running ? "pending" : "success") + " " + theme.fg("muted", `${total} tool${total === 1 ? "" : "s"}`),
    countedRun(theme, group.names),
  ];
  if (span.running) parts.push(theme.fg("muted", `now: ${groupLabel(span.running.name)}`));
  const duration = formatDuration(span.durationMs);
  if (duration) parts.push(theme.fg("muted", duration));
  return parts.filter((part) => part.length > 0).join(theme.fg("dim", " · "));
}

/** A single call keeps its own target and reason: one line, exactly as before. */
function singleLine(theme: Theme, call: Call, presentation: ThreadPresentation): string {
  const line = quietRowLine(theme, call.name, call.verdict, call.args);
  if (!call.running) return line;
  const startedAt = call.startedAt ?? presentation.liveStartedAt(call.id);
  const duration = startedAt !== undefined ? formatDuration(Date.now() - startedAt) : undefined;
  return duration ? `${line}${theme.fg("muted", ` · ${duration}`)}` : line;
}

function clip(line: string, width: number): string[] {
  return [truncateToWidth(line, Math.max(1, width), "…")];
}

/** The thread lines this row draws, or `undefined` to let Pi (and today's Quiet) draw it. */
function threadLines(row: ToolRow, width: number, presentation: ThreadPresentation, index: ThreadIndex): string[] | undefined {
  const level = presentation.level();
  if (level === "off" || width <= 0) return undefined;
  const theme = presentation.theme();
  if (!theme) return undefined;

  const id = typeof row.toolCallId === "string" ? row.toolCallId : "";
  const name = typeof row.toolName === "string" ? row.toolName : "";
  if (!id || !name) {
    presentation.degrade("a tool row has no toolName/toolCallId");
    return undefined;
  }
  // Ctrl+O (Pi's expanded state) always draws the untouched card.
  if (row.expanded === true) return undefined;
  // A tool whose own renderer deliberately draws nothing keeps drawing nothing.
  if (row.hideComponent === true) return [];
  // Images are content, not chrome: never hide them with the row.
  if (Array.isArray(row.imageComponents) && row.imageComponents.length > 0) return undefined;

  const call = index.view(id);
  if (!call) {
    // A call is constructed while its arguments stream, before Pi persists the
    // assistant message. Calm draws no tool row in the thread at all: the live
    // call appears in the working line above the editor, never here.
    if (level === "calm") return [];
    // Quiet draws one running line rather than its full card, then hands over to
    // the turn line as soon as the branch carries the call.
    const pending = row.result === undefined || row.isPartial === true;
    const verdict = classifyToolResult(name, row.args, row.result, pending);
    const line = quietRowLine(theme, name, verdict, row.args);
    return ["", ...clip(line, width)];
  }
  if (!call.display) return [];
  const signature = call.live ? "" : themeSignature(theme);
  if (!call.live) {
    const cached = index.cachedLines(id, width, signature);
    if (cached) return cached;
  }

  const line = call.attention || !call.group || call.group.ids.length === 1
    ? singleLine(theme, call, presentation)
    : turnLine(theme, call.group, index.members(call.group), presentation);
  if (!line) return [];
  const lines = clip(line, width);
  const drawn = call.leadingBlank ? ["", ...lines] : lines;
  if (!call.live) {
    index.storeLines(id, width, signature, drawn);
    return drawn.slice();
  }
  return drawn;
}

const SEAM = Symbol.for("pi-ui:quiet-thread-seam:pi-1.10");

type SeamState = {
  presentation: ThreadPresentation;
  index: ThreadIndex;
};

type SeamRegistry = {
  [key: symbol]: SeamState | undefined;
};

export function installQuietThreadSeam(presentation: ThreadPresentation): SeamResult {
  const registry = globalThis as unknown as SeamRegistry;
  try {
    const constructor = ToolExecutionComponent as unknown;
    if (typeof constructor !== "function") throw new Error("Pi does not export ToolExecutionComponent");
    const prototype = (constructor as { prototype?: Record<string, unknown> }).prototype;
    if (!prototype || typeof prototype.render !== "function") throw new Error("ToolExecutionComponent.render is missing");
    if (typeof prototype.setExpanded !== "function") throw new Error("ToolExecutionComponent.setExpanded is missing");

    const installed = registry[SEAM];
    if (installed) {
      // A reload replaces the extension instance: bind the patch to the new
      // mode state instead of leaving it on the replaced session's context.
      // The index also captures its presentation, so it is rebuilt with it.
      installed.presentation = presentation;
      installed.index = new ThreadIndex(presentation);
      return { ok: true };
    }

    const original = prototype.render as (this: unknown, width: number) => string[];
    const state: SeamState = { presentation, index: new ThreadIndex(presentation) };
    prototype.render = function (this: unknown, width: number): string[] {
      try {
        const painted = threadLines(this as ToolRow, width, state.presentation, state.index);
        return painted ?? original.call(this, width);
      } catch (error) {
        // One row must never take the view down; fall back and degrade once, loudly.
        state.presentation.degrade(error instanceof Error ? error.message : String(error));
        return original.call(this, width);
      }
    };
    registry[SEAM] = state;
    return { ok: true };
  } catch (error) {
    return { ok: false, reason: error instanceof Error ? error.message : String(error) };
  }
}

/**
 * The live call list for Calm's working line above the editor:
 * `task move ✓ · manus start ● Duplicate Read rows · 14s`. Static template from
 * branch data only; the seconds come from the recorded windows, never a timer.
 */
export function buildCalmWorkingLine(presentation: ThreadPresentation): string | undefined {
  if (presentation.level() !== "calm") return undefined;
  const theme = presentation.theme();
  if (!theme) return undefined;
  const index = new ThreadIndex(presentation);
  const turn = index.lastGroup();
  if (!turn) return undefined;
  const { calls } = turn;
  const parts: string[] = [];
  for (const call of calls) {
    const glyph = call.running
      ? statusIcon(theme, "pending")
      : call.verdict.kind === "error"
        ? statusIcon(theme, "error")
        : call.verdict.kind === "warning"
          ? statusIcon(theme, "warning")
          : statusIcon(theme, "success");
    let part = `${toolName(theme, groupLabel(call.name))} ${glyph}`;
    if (call.running) {
      const target = truncatePlain(quietRowTarget(call.name, call.args).split("\n")[0] ?? "", 64).trim();
      if (target) part += ` ${theme.fg("muted", target)}`;
    }
    parts.push(part);
  }
  const duration = formatDuration(groupSpan(calls, presentation).durationMs);
  if (duration) parts.push(theme.fg("muted", duration));
  return parts.join(theme.fg("dim", " · "));
}
