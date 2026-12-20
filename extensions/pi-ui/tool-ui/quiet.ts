import type { Theme, ToolRenderResultOptions } from "@earendil-works/pi-coding-agent";
import type { Component } from "@earendil-works/pi-tui";
import { truncateToWidth } from "@earendil-works/pi-tui";
import { bashNoMatches } from "./bash-renderers";
import { terminalSafeLine } from "./core/render-cache";
import {
  bashExitCode,
  getTextOutput,
  isErrorResult,
  statusIcon,
  stripBashDisplayStatus,
  toolName,
  truncatePlain,
} from "./core/text";
import type { ToolUiTone } from "./core/types";

/**
 * Fallback quiet tool rows (Algorant's quiet chat, herdra:task-508, task-1074).
 *
 * `./quiet-thread.ts` owns the current thread presentation (stacked rows, one
 * counted line per user turn for every tool). This module is what draws a
 * row when that patch is missing or has degraded: while the mode is on, a settled
 * row draws one physical line (`✓` success, `!` warning, `✗` failure, `●` running),
 * and consecutive successes of the five cards pi-ui owns collapse onto the first
 * row of the run. Pi's global expansion (`options.expanded` / Ctrl+O) always draws
 * the unchanged card. Classification lives here and is shared by both layers.
 *
 * While the thread seam owns the rows, this wrapper always hands out the untouched
 * card, so Ctrl+O and HTML export keep the full stock output.
 *
 * Nothing is persisted here: grouping is rebuilt from Pi's own session branch, and
 * `/reload` therefore rebuilds the same rows. The mode itself is owned by
 * `../../quiet-mode.ts`.
 */

/** The branch entry type that carries the session's quiet-mode state (owned by quiet-mode.ts). */
export const QUIET_ENTRY_TYPE = "pi-ui-quiet-mode";

/** The five pi-ui cards whose warning/failure signals this module mirrors exactly. */
const QUIET_TOOLS = new Set(["read", "bash", "edit", "write", "codemode"]);

export type QuietKind = "success" | "warning" | "error" | "running" | "opaque";
export type QuietVerdict = { kind: QuietKind; reason?: string };

/** The tool layer's two states: full cards, or one counted line per turn. */
export type QuietLevel = "off" | "quiet";

/**
 * One chat's three presentation layers (task-1074); `true` means that layer is quiet.
 * `/quiet` sets all three together; Ctrl+T, Ctrl+O and Alt+O flip one each.
 */
export type QuietLayers = { thinking: boolean; tools: boolean; reply: boolean };

export function allLayers(quiet: boolean): QuietLayers {
  return { thinking: quiet, tools: quiet, reply: quiet };
}

/** `true` when quiet mode may collapse and group this tool's rows. */
export function isQuietTool(name: string): boolean {
  return QUIET_TOOLS.has(name);
}

type Record_ = Record<string, unknown>;
type QuietResultLike = { content?: unknown; details?: unknown; isError?: boolean };

type BranchEntry = { id?: unknown; type?: unknown; customType?: unknown; message?: BranchMessage };
type BranchMessage = {
  role?: unknown;
  content?: unknown;
  toolCallId?: unknown;
  toolName?: unknown;
  details?: unknown;
  isError?: unknown;
};
type ContentBlock = { type?: unknown; id?: unknown; name?: unknown; arguments?: unknown; text?: unknown };

/** One run of consecutive successful calls, in session order. */
export type QuietGroup = { ids: string[]; names: string[] };
type QuietMembership = { group: QuietGroup; position: number };

function sameGroup(a: QuietGroup, b: QuietGroup | undefined): boolean {
  if (!b || a.ids.length !== b.ids.length || a.names.length !== b.names.length) return false;
  for (let i = 0; i < a.ids.length; i++) {
    if (a.ids[i] !== b.ids[i] || a.names[i] !== b.names[i]) return false;
  }
  return true;
}

function sameMembership(a: QuietMembership | undefined, b: QuietMembership | undefined): boolean {
  return a === b || (a !== undefined && b !== undefined && a.group === b.group && a.position === b.position);
}

function record(value: unknown): Record_ | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record_) : undefined;
}

function array(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

function string(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function firstLine(value: string): string {
  return value.split("\n").map((line) => line.trim()).find((line) => line.length > 0) ?? "";
}

function truncationReason(truncation: Record_ | undefined): string {
  const shown = typeof truncation?.outputLines === "number" ? truncation.outputLines : undefined;
  const total = typeof truncation?.totalLines === "number" ? truncation.totalLines : undefined;
  return shown !== undefined && total !== undefined ? `${shown}/${total} lines` : "output clipped";
}

/**
 * Classify one settled result from the result itself: `isError`, `details` and text.
 * This is the only warning source quiet mode uses; there is no private renderer state
 * and no guessed phrasing. Anything that is not positively a warning or failure stays
 * a visible row.
 */
export function classifyToolResult(
  name: string,
  args: unknown,
  result: QuietResultLike | undefined,
  pending = false,
): QuietVerdict {
  if (pending || !result) return { kind: "running" };
  const text = getTextOutput(result as never);
  const details = record(result.details);
  const failed = Boolean(result.isError) || isErrorResult(result as never, text);

  if (name === "bash") {
    // Mirror the bash card: a semantically empty grep/rg exit 1 is "no matches", not a failure.
    const exitCode = bashExitCode(text);
    const timedOut = /Command timed out after/i.test(text);
    const aborted = /Command aborted/i.test(text);
    const baseFailed = failed || timedOut || aborted || (exitCode !== undefined && exitCode !== 0);
    if (baseFailed) {
      const noMatches = bashNoMatches({
        command: string(record(args)?.command),
        outputText: stripBashDisplayStatus(text, details as never),
        exitCode,
        timedOut,
        aborted,
      });
      if (!noMatches) return { kind: "error", reason: bashErrorReason(exitCode, timedOut, aborted) };
    }
    return { kind: "success" };
  }

  if (failed) return { kind: "error", reason: errorReason(name, text, details) };
  const warning = warningReason(name, details, text);
  if (warning) return { kind: "warning", reason: warning };
  return { kind: isQuietTool(name) ? "success" : "opaque" };
}

/** The warning state the owning pi-ui card itself derives, from result data only. */
function warningReason(name: string, details: Record_ | undefined, text: string): string | undefined {
  const truncation = record(details?.truncation);
  // read.ts warns on truncated output; the other built-in cards show truncation as a detail.
  if (name === "read" && truncation?.truncated === true) return truncationReason(truncation);

  if (name === "codemode") {
    const calls = array(details?.calls).map(record);
    const failedCalls = calls.filter((call) => call?.status === "error").length;
    if (failedCalls > 0) return `${failedCalls} nested call${failedCalls === 1 ? "" : "s"} failed`;
    const cancelled = calls.filter((call) => call?.status === "cancelled").length;
    if (cancelled > 0) return `${cancelled} nested call${cancelled === 1 ? "" : "s"} cancelled`;
    const unfinished = calls.filter((call) => call?.status === "unfinished").length;
    if (unfinished > 0) return `${unfinished} nested call${unfinished === 1 ? "" : "s"} unfinished`;
  }

  const parsed = record(details?.parsedJson);
  const parsedWarnings = array(parsed?.warnings).length + array(details?.warnings).length;
  if (parsedWarnings > 0) return `${parsedWarnings} warning${parsedWarnings === 1 ? "" : "s"}`;
  if (details?.cancelled === true) return "cancelled";
  if (details?.rejected === true) return "declined";
  if (details?.weak === true) return "weak match";
  if (details?.nextCursor !== undefined && details?.nextCursor !== null) return "more results";
  if (typeof details?.skipped === "number" && details.skipped > 0) return `${details.skipped} skipped`;
  const notChecked = array(details?.notChecked).length;
  if (notChecked > 0) return `${notChecked} unchecked`;
  for (const key of ["requestCloseError", "tabError"]) {
    const value = string(details?.[key]).trim();
    if (value) return truncatePlain(firstLine(value), 60);
  }
  // Only outside the bash card, whose own tone ignores output truncation.
  if (name !== "bash" && truncation?.truncated === true) return truncationReason(truncation);
  if (/^\s*(warning|caution)\s*:/i.test(text)) return truncatePlain(firstLine(text), 60);
  return undefined;
}

function bashErrorReason(exitCode: number | undefined, timedOut: boolean, aborted: boolean): string {
  if (exitCode !== undefined) return `exit ${exitCode}`;
  if (timedOut) return "timed out";
  if (aborted) return "aborted";
  return "failed";
}

function errorReason(name: string, text: string, details: Record_ | undefined): string | undefined {
  for (const key of ["error", "message", "diagnostic", "reason"]) {
    const value = string(details?.[key]).trim();
    if (value) return truncatePlain(firstLine(value), 80);
  }
  if (name === "bash") {
    const exitCode = bashExitCode(text);
    if (exitCode !== undefined) return `exit ${exitCode}`;
    if (/Command timed out after/i.test(text)) return "timed out";
    if (/Command aborted/i.test(text)) return "aborted";
    return "failed";
  }
  const line = firstLine(text);
  return line ? truncatePlain(line, 80) : undefined;
}

const TOOL_TITLES: Record<string, string> = {
  read: "Read",
  bash: "Bash",
  edit: "Edit",
  write: "Write",
  codemode: "CodeMode",
};

/** `Read`, `CodeMode`, `tandem_add` → `Tandem Add`. */
export function quietToolLabel(name: string): string {
  const known = TOOL_TITLES[name];
  if (known) return known;
  const parts = name.split(/[_-]/).filter((part) => part.length > 0);
  return parts.map((part) => part[0]!.toUpperCase() + part.slice(1)).join(" ") || "Tool";
}

function toneFor(kind: QuietKind): ToolUiTone {
  if (kind === "warning") return "warning";
  if (kind === "error") return "error";
  if (kind === "running") return "pending";
  if (kind === "opaque") return "neutral";
  return "success";
}

/** One short, single-line target for a row, from the call arguments only. */
export function quietRowTarget(name: string, args: unknown): string {
  const values = record(args);
  if (!values) return "";
  if (name === "bash") return string(values.command);
  if (name === "codemode") return string(values.code).split("\n")[0] ?? "";
  for (const key of ["path", "command", "pattern", "query", "code", "prompt", "title", "id"]) {
    const value = string(values[key]).trim();
    if (value) return value;
  }
  return "";
}

/** One compact line: glyph, tool name, its own short target, then the state reason. */
export function quietRowLine(theme: Theme, name: string, verdict: QuietVerdict, args: unknown): string {
  const target = truncatePlain(terminalSafeLine(quietRowTarget(name, args)), 96);
  const reason = truncatePlain(terminalSafeLine(verdict.reason ?? ""), 72);
  const parts = [`${statusIcon(theme, toneFor(verdict.kind))} ${toolName(theme, quietToolLabel(name))}`];
  if (target) parts.push(theme.fg("muted", `· ${target}`));
  if (reason) parts.push(theme.fg("muted", `· ${reason}`));
  return parts.join(" ");
}

/** `Read ×2 · Bash ×1`: the run's tools and counts, in first-seen order. */
function runCounts(theme: Theme, names: string[]): string {
  const order: string[] = [];
  const totals = new Map<string, number>();
  for (const name of names) {
    if (!totals.has(name)) order.push(name);
    totals.set(name, (totals.get(name) ?? 0) + 1);
  }
  return order
    .map((name) => `${toolName(theme, quietToolLabel(name))}${theme.fg("muted", ` ×${totals.get(name)}`)}`)
    .join(theme.fg("dim", " · "));
}

/** The first row of a run: the whole run as a counted summary. */
export function quietGroupLine(theme: Theme, names: string[]): string {
  const total = names.length;
  const counted = theme.fg("muted", `${total} tool call${total === 1 ? "" : "s"}`);
  return `${statusIcon(theme, "success")} ${counted}${theme.fg("dim", " · ")}${runCounts(theme, names)}`;
}

/**
 * Group membership rebuilt from Pi's session branch only when the branch changes.
 * A renderer sees one call and never its neighbours, so the branch is the only
 * source of runs; it is also what makes `/reload` rebuild identical rows.
 */
export class QuietIndex {
  private leaf: string | undefined;
  private views = new Map<string, QuietMembership>();

  constructor(
    private readonly branch: () => BranchEntry[],
    private readonly leafId: () => string,
  ) {}

  reset(): void {
    this.leaf = undefined;
    this.views.clear();
  }

  /** The run and this call's position, or `undefined` for a solo or non-quiet row. */
  lookup(toolCallId: string | undefined): QuietMembership | undefined {
    if (!toolCallId) return undefined;
    this.refresh();
    return this.views.get(toolCallId);
  }

  private refresh(): void {
    // Asked once per row: compare Pi's leaf id first and walk the branch only when it moved.
    let leaf: string;
    try {
      leaf = this.leafId();
    } catch {
      return; // no session yet: every row stays its own line, never a hidden one
    }
    if (leaf === this.leaf) return;
    let entries: BranchEntry[];
    try {
      entries = this.branch();
    } catch {
      return;
    }
    this.leaf = leaf;
    this.compute(entries);
  }

  private compute(entries: BranchEntry[]): void {
    const results = new Map<string, { name: string; result: QuietResultLike }>();
    for (const entry of entries) {
      const message = entry?.message;
      if (message?.role !== "toolResult" || typeof message.toolCallId !== "string") continue;
      results.set(message.toolCallId, {
        name: string(message.toolName),
        result: { content: message.content, details: message.details, isError: message.isError === true },
      });
    }

    const previousViews = this.views;
    this.views = new Map();
    let run: { ids: string[]; names: string[] } | undefined;
    const flush = () => {
      if (!run) return;
      const previous = previousViews.get(run.ids[0]!)?.group;
      const group = previous && sameGroup(run, previous) ? previous : { ids: run.ids, names: run.names };
      run.ids.forEach((id, position) => this.views.set(id, { group, position }));
      run = undefined;
    };

    for (const entry of entries) {
      if (entry.type !== "message") {
        // The quiet-mode state entry is invisible and is not conversation content.
        if (!(entry.type === "custom" && entry.customType === QUIET_ENTRY_TYPE)) flush();
        continue;
      }
      const message = entry.message;
      if (message?.role === "toolResult") continue;
      if (message?.role !== "assistant") {
        flush();
        continue;
      }
      const blocks = array(message.content) as ContentBlock[];
      if (blocks.some((block) => block?.type === "text" && typeof block.text === "string" && block.text.trim().length > 0)) flush();
      for (const block of blocks) {
        if (block?.type !== "toolCall" || typeof block.id !== "string") continue;
        const name = string(block.name);
        const known = results.get(block.id);
        const verdict = classifyToolResult(name, block.arguments, known?.result, known === undefined);
        // Only a settled success of a card pi-ui owns may join (and later hide inside) a run.
        if (verdict.kind === "success" && isQuietTool(name)) {
          run ??= { ids: [], names: [] };
          run.ids.push(block.id);
          run.names.push(name);
          continue;
        }
        flush();
      }
    }
    flush();
  }
}

/** What the controller needs from each rendered row: a live way to ask Pi to redraw it. */
type QuietRow = { invalidate: () => void; membership: QuietMembership | undefined };

/**
 * Quiet mode state shared by the command, the session lifecycle and the renderers.
 *
 * Rows register Pi's own `context.invalidate` callback, so a mode toggle or any group
 * membership change redraws exactly the affected rows (the first row of a run, its
 * hidden siblings, or every row on toggle). The registry is keyed by top-level
 * `toolCallId` and cleared on every session lifecycle event; no row state is kept.
 */
export class QuietModeController {
  private layersValue: QuietLayers = allLayers(false);
  // True while the guarded thread seam owns the transcript rows: the renderer
  // wrapper then always hands out the untouched card (Ctrl+O, HTML export),
  // because it no longer decides what the thread draws.
  private seamOwned = false;
  private branch: () => BranchEntry[] = () => [];
  private leafId: () => string = () => "";
  private readonly rows = new Map<string, QuietRow>();
  private readonly index = new QuietIndex(() => this.branch(), () => this.leafId());
  private refreshQueued = false;

  /** The tool layer is quiet: tool rows fold to one line per turn. */
  enabled(): boolean {
    return this.layersValue.tools;
  }

  level(): QuietLevel {
    return this.layersValue.tools ? "quiet" : "off";
  }

  layers(): QuietLayers {
    return { ...this.layersValue };
  }

  /** At least one layer is quiet (compact user rails, the footer's Quiet mark). */
  anyQuiet(): boolean {
    const l = this.layersValue;
    return l.thinking || l.tools || l.reply;
  }

  setLayers(layers: QuietLayers): void {
    const toolsChanged = this.layersValue.tools !== layers.tools;
    this.layersValue = { ...layers };
    if (toolsChanged) {
      this.index.reset();
      for (const row of this.rows.values()) row.membership = undefined;
    }
  }

  threadOwned(): boolean {
    return this.seamOwned;
  }

  setThreadOwned(owned: boolean): void {
    if (this.seamOwned === owned) return;
    const wasOwned = this.seamOwned;
    this.seamOwned = owned;
    if (wasOwned && !owned) {
      // The backup index was intentionally idle while the thread seam owned rows.
      // Rebuild from the live branch before the fallback rows redraw.
      this.index.reset();
      for (const row of this.rows.values()) row.membership = undefined;
      this.invalidateAll();
    }
  }

  /** Point the group index at the active session branch, keeping rendered rows for a redraw. */
  bindBranch(source: () => BranchEntry[], leafId: () => string): void {
    this.branch = source;
    this.leafId = leafId;
    this.index.reset();
  }

  /** Forget every rendered row and cached group; called on session tree and shutdown. */
  reset(): void {
    this.rows.clear();
    this.index.reset();
  }

  lookup(toolCallId: string | undefined): QuietMembership | undefined {
    return this.backupActive() ? this.index.lookup(toolCallId) : undefined;
  }

  /** Register (or refresh) one top-level row's redraw callback. */
  track(toolCallId: string | undefined, invalidate: (() => void) | undefined): void {
    if (!toolCallId || typeof invalidate !== "function" || toolCallId.includes("/")) return;
    const row = this.rows.get(toolCallId);
    if (row) row.invalidate = invalidate;
    else this.rows.set(toolCallId, {
      invalidate,
      membership: this.backupActive() ? this.index.lookup(toolCallId) : undefined,
    });
  }

  /** Redraw every row after a mode toggle or a branch change. */
  invalidateAll(): void {
    for (const row of this.rows.values()) this.fire(row);
  }

  /** Redraw the rows whose run membership changed, once the current frame has settled. */
  scheduleRefresh(): void {
    if (!this.backupActive() || this.refreshQueued) return;
    this.refreshQueued = true;
    queueMicrotask(() => {
      this.refreshQueued = false;
      this.refresh();
    });
  }

  private backupActive(): boolean {
    return this.enabled() && !this.seamOwned;
  }

  private refresh(): void {
    if (!this.backupActive()) return;
    for (const [toolCallId, row] of this.rows) {
      const membership = this.index.lookup(toolCallId);
      if (sameMembership(membership, row.membership)) continue;
      row.membership = membership;
      this.fire(row);
    }
  }

  private fire(row: QuietRow): void {
    try {
      row.invalidate();
    } catch {
      // A row Pi has already dropped cannot be redrawn; its siblings still can.
    }
  }
}

export type ToolRenderer = {
  renderShell?: "self" | string;
  renderCall?: (args: any, theme: Theme, context: any) => Component;
  renderResult?: (result: any, options: ToolRenderResultOptions, theme: Theme, context: any) => Component;
};

type QuietRowState = {
  quietArgs?: unknown;
  quietTheme?: Theme;
  quietResult?: QuietResultLike;
  quietOptions?: ToolRenderResultOptions;
  quietContext?: { expanded?: boolean; isPartial?: boolean; executionStarted?: boolean };
  quietVerdict?: QuietVerdict;
  quietToolCallId?: string;
  quietCall?: Component;
  quietResultComp?: Component;
  [key: string]: unknown;
};

/** Draws the delegated card, the single quiet line, or nothing, for whichever slot owns the row. */
class QuietSlot implements Component {
  constructor(
    private readonly role: "call" | "result",
    private readonly name: string,
    private readonly state: QuietRowState,
    private readonly mode: QuietModeController,
  ) {}

  render(width: number): string[] {
    const inner = this.role === "call" ? this.state.quietCall : this.state.quietResultComp;
    const card = (): string[] => (inner ? [...inner.render(width)] : []);
    // The thread seam chooses the thread lines and hides rows; this wrapper must
    // not collapse anything it does not own. Pi's HTML export calls these same
    // renderers with expanded false/true, so the full card reaches the export.
    if (this.mode.threadOwned()) return card();
    if (!this.mode.enabled() || width <= 0) return card();
    const expanded = Boolean(this.state.quietOptions?.expanded || this.state.quietContext?.expanded);
    if (expanded) return card();

    if (this.role === "call") {
      // Once a result exists the result slot owns the row; while it has none the call slot does.
      if (this.state.quietResult !== undefined) return [];
      return this.line(this.state.quietVerdict ?? { kind: "running" }, width);
    }

    if (this.state.quietResult === undefined) return card();
    const verdict = this.state.quietVerdict ?? { kind: "running" };
    if (verdict.kind === "success" && isQuietTool(this.name)) {
      const membership = this.mode.lookup(this.state.quietToolCallId);
      if (membership && membership.group.ids.length > 1) {
        if (membership.position !== 0) return []; // hidden successful sibling
        const theme = this.state.quietTheme;
        if (!theme) return this.line(verdict, width);
        return this.clip(quietGroupLine(theme, membership.group.names), width);
      }
    }
    return this.line(verdict, width);
  }

  invalidate(): void {
    this.state.quietCall?.invalidate();
    this.state.quietResultComp?.invalidate();
  }

  private line(verdict: QuietVerdict, width: number): string[] {
    const theme = this.state.quietTheme;
    if (!theme) return [];
    return this.clip(quietRowLine(theme, this.name, verdict, this.state.quietArgs), width);
  }

  private clip(line: string, width: number): string[] {
    return [truncateToWidth(line, width, "…")];
  }
}

/**
 * Wrap one resolved renderer with the quiet layer. Registration and the underlying
 * card stay with the tool's own renderer; this only chooses which of the two shapes
 * the row draws, and it keeps the inner renderer's shell and slot set unchanged.
 */
export function createQuietRenderer(name: string, inner: ToolRenderer, mode: QuietModeController): ToolRenderer {
  const wrapped: ToolRenderer = {};
  if (inner.renderShell !== undefined) wrapped.renderShell = inner.renderShell;

  if (inner.renderCall) {
    wrapped.renderCall = (args: unknown, theme: Theme, context: any) => {
      const state = context.state as QuietRowState;
      state.quietArgs = args;
      state.quietTheme = theme;
      state.quietToolCallId = context.toolCallId;
      state.quietContext = {
        expanded: context.expanded,
        isPartial: context.isPartial,
        executionStarted: context.executionStarted,
      };
      state.quietCall = inner.renderCall!(args, theme, { ...context, lastComponent: state.quietCall });
      mode.track(context.toolCallId, context.invalidate);
      return new QuietSlot("call", name, state, mode);
    };
  }

  if (inner.renderResult) {
    wrapped.renderResult = (result: unknown, options: ToolRenderResultOptions, theme: Theme, context: any) => {
      const state = context.state as QuietRowState;
      state.quietArgs = context.args;
      state.quietTheme = theme;
      state.quietToolCallId = context.toolCallId;
      state.quietResult = result as QuietResultLike;
      state.quietOptions = options;
      state.quietContext = {
        expanded: context.expanded,
        isPartial: context.isPartial,
        executionStarted: context.executionStarted,
      };
      const pending = Boolean(options.isPartial || context.isPartial);
      state.quietVerdict = classifyToolResult(name, context.args, result as QuietResultLike, pending);
      state.quietResultComp = inner.renderResult!(result, options, theme, {
        ...context,
        lastComponent: state.quietResultComp,
      });
      mode.track(context.toolCallId, context.invalidate);
      mode.scheduleRefresh();
      return new QuietSlot("result", name, state, mode);
    };
  }

  return wrapped;
}
