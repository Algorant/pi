import type { ExtensionAPI, ExtensionCommandContext, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { beginAssistantFoldTransition, endAssistantFoldTransition } from "./assistant-message";
import { QUIET_ENTRY_TYPE, QuietModeController, type QuietLevel } from "./tool-ui/quiet";
import { buildCalmWorkingLine, installQuietThreadSeam, type ThreadPresentation } from "./tool-ui/quiet-thread";

/**
 * Opt-in quiet tool rows: session-only mode with three levels (`off`, `quiet`,
 * `calm`), one `/quiet-mode` command.
 *
 * The mode is stored in the session branch as a custom entry
 * (`pi-ui-quiet-mode`, invisible through its entry renderer) and nowhere else:
 * never `settings.json`, never a global file. A brand-new session starts with
 * quiet mode off; a Herdra handoff copies the active branch's entry into its
 * successor (a same-file revive reads the entry from its own branch), and a
 * `/tree` switch shows that branch's own state. The footer shows `Quiet` while
 * the mode is on.
 *
 * This module owns the state, the command, the lifecycle, Thinking-row hiding
 * and Calm's working line. Steps 2-3 of the approved design live in
 * ./tool-ui/quiet-thread.ts, the guarded prototype patch of Pi's tool row: it
 * probes its seam, and when the seam is missing this module degrades to the
 * earlier Quiet rows with one visible diagnostic instead of failing silently.
 */

const STATUS_KEY = "pi-ui-quiet-mode";

/** Published to pi-ui's footer owner so `Quiet` is visible in its one-line footer too. */
export const QUIET_STATE_EVENT = "pi-ui:quiet-state";
export type QuietState = { sessionId: string; on: boolean };

type QuietEntryData = { on?: unknown; level?: unknown };

function readLevel(ctx: ExtensionContext): QuietLevel {
  let level: QuietLevel = "off";
  for (const entry of ctx.sessionManager.getBranch()) {
    if (entry.type !== "custom" || entry.customType !== QUIET_ENTRY_TYPE) continue;
    const data = entry.data as QuietEntryData | undefined;
    // Entries written before Calm existed carry only `on`; they mean quiet.
    if (data?.level === "calm") level = "calm";
    else if (data?.level === "quiet") level = "quiet";
    else level = data?.on === true ? "quiet" : "off";
  }
  return level;
}

export function registerQuietMode(pi: ExtensionAPI): QuietModeController {
  const controller = new QuietModeController();
  let currentCtx: ExtensionContext | undefined;
  // Start time of a running top-level call, from Pi's own event; Calm's duration
  // is read from here and from the recorded result windows, never from a timer.
  const liveStarts = new Map<string, number>();
  let diagnosticShown = false;

  // The seam's assumptions are checked once at load. If it is missing, the mode
  // keeps the earlier Quiet rows (calm becomes quiet) and one diagnostic says so.
  let degraded = "";
  let seamOk = true;
  const effectiveLevel = (): QuietLevel =>
    controller.level() === "calm" && degraded ? "quiet" : controller.level();

  const notifyDiagnostic = (ctx: ExtensionContext | undefined, message: string): void => {
    if (diagnosticShown || !ctx) return;
    try {
      if (!ctx.hasUI) return;
      diagnosticShown = true;
      ctx.ui.notify(message, "warning");
    } catch {
      // A stale context after reload is not a reason to repeat the message.
    }
  };

  const presentation: ThreadPresentation = {
    level: effectiveLevel,
    theme: () => {
      try {
        return currentCtx?.hasUI ? currentCtx.ui.theme : undefined;
      } catch {
        return undefined;
      }
    },
    branch: () => {
      try {
        return currentCtx?.sessionManager.getBranch() ?? [];
      } catch {
        return [];
      }
    },
    leaf: () => {
      try {
        return currentCtx?.sessionManager.getLeafId() ?? "";
      } catch {
        return "";
      }
    },
    liveStartedAt: (toolCallId) => liveStarts.get(toolCallId),
    degrade: (reason) => {
      if (degraded || !seamOk) return;
      degraded = reason;
      controller.setThreadOwned(false);
      console.error(`pi-ui quiet mode: tool-row seam degraded, falling back to the previous Quiet rows. ${reason}`);
      notifyDiagnostic(currentCtx, `Quiet mode: tool-row seam unavailable (${reason}); showing the previous Quiet rows.`);
    },
  };

  const seam = installQuietThreadSeam(presentation);
  seamOk = seam.ok;
  controller.setThreadOwned(seam.ok);
  if (!seam.ok) {
    degraded = seam.reason;
    console.error(`pi-ui quiet mode: tool-row seam unavailable, keeping the previous Quiet rows. ${seam.reason}`);
  }

  /** The live call list above the editor while Calm is on. */
  const refreshCalmWorkingLine = (ctx: ExtensionContext): void => {
    if (effectiveLevel() !== "calm" || !ctx.hasUI) return;
    const line = buildCalmWorkingLine(presentation);
    // No line means no call yet this turn: leave Pi's own working message alone.
    if (line) ctx.ui.setWorkingMessage(line);
  };

  const apply = (level: QuietLevel, ctx: ExtensionContext): void => {
    controller.setLevel(level);
    // Two surfaces: Pi's native footer status (any host) and pi-ui's own one-line
    // footer, which owns the footer slot in this setup and renders no statuses.
    ctx.ui.setStatus(STATUS_KEY, level === "off" ? undefined : "Quiet");
    pi.events.emit(QUIET_STATE_EVENT, { sessionId: ctx.sessionManager.getSessionId(), on: level !== "off" } satisfies QuietState);
    // Step 1: no Thinking rows while the mode is on; Pi's default label on off.
    ctx.ui.setHiddenThinkingLabel(level === "off" ? undefined : "");
    if (level !== "off" && !seamOk) {
      notifyDiagnostic(
        ctx,
        `Quiet mode: tool-row seam unavailable (${degraded || "unknown"}); showing the previous Quiet rows.`,
      );
    }
  };

  // The state entry is invisible: it must never draw a row of its own. Returning
  // no component (rather than an empty one) keeps Pi from adding its spacer too.
  pi.registerEntryRenderer<QuietEntryData>(QUIET_ENTRY_TYPE, () => undefined);

  const startSession = (_event: unknown, ctx: ExtensionContext): void => {
    currentCtx = ctx;
    liveStarts.clear();
    controller.bindBranch(() => ctx.sessionManager.getBranch(), () => ctx.sessionManager.getLeafId() ?? "");
    apply(readLevel(ctx), ctx);
    controller.invalidateAll();
  };

  // Session start covers startup, reload, new, resume and fork; the tree event covers /tree.
  pi.on("session_start", (event, ctx) => {
    // One visible seam diagnostic per loaded extension instance.
    diagnosticShown = false;
    startSession(event, ctx);
  });
  pi.on("session_tree", (event, ctx) => {
    // A tree switch shows another branch, so old rows no longer belong to this one.
    controller.reset();
    startSession(event, ctx);
  });
  pi.on("session_shutdown", () => {
    controller.reset();
    liveStarts.clear();
    currentCtx = undefined;
  });

  pi.on("tool_execution_start", (event, ctx) => {
    if (event.parentToolCallId !== undefined) return;
    liveStarts.set(event.toolCallId, Date.now());
    refreshCalmWorkingLine(ctx);
  });

  // tool_execution_end fires before the result is persisted; message_end carries it.
  pi.on("message_end", (event, ctx) => {
    if (event.message.role !== "toolResult") return;
    liveStarts.delete(event.message.toolCallId);
    refreshCalmWorkingLine(ctx);
  });

  pi.on("turn_start", (_event, ctx) => {
    refreshCalmWorkingLine(ctx);
  });

  pi.on("agent_settled", (_event, ctx) => {
    if (!ctx.hasUI) return;
    if (effectiveLevel() === "calm") ctx.ui.setWorkingMessage(undefined);
  });

  const command = async (args: string, ctx: ExtensionCommandContext): Promise<void> => {
    const requested = args.trim().toLowerCase();
    if (requested !== "" && requested !== "on" && requested !== "off" && requested !== "calm") {
      ctx.ui.notify("Usage: /quiet-mode [on|off|calm]", "warning");
      return;
    }
    const level: QuietLevel = requested === ""
      ? (controller.level() === "off" ? "quiet" : "off")
      : requested === "calm"
        ? "calm"
        : requested === "on"
          ? "quiet"
          : "off";
    pi.appendEntry<QuietEntryData>(QUIET_ENTRY_TYPE, { on: level !== "off", level });
    apply(level, ctx);
    controller.invalidateAll();
    // Force one transcript redraw while preserving the user's exact Ctrl+O state.
    // The transition flag makes the assistant seam redraw every reply on this
    // pass even when Quiet is turning off; ordinary Ctrl+O with Quiet off then
    // does no assistant work.
    beginAssistantFoldTransition();
    try {
      const expanded = ctx.ui.getToolsExpanded();
      ctx.ui.setToolsExpanded(!expanded);
      ctx.ui.setToolsExpanded(expanded);
    } finally {
      endAssistantFoldTransition();
    }
    ctx.ui.notify(
      level === "off" ? "Quiet mode off" : level === "calm" ? "Quiet mode calm" : "Quiet mode on",
      "info",
    );
  };

  pi.registerCommand("quiet-mode", {
    description: "One line per turn for this session; add calm to hide thread tool rows",
    handler: command,
  });

  return controller;
}
