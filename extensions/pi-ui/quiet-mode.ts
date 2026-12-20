import type { ExtensionAPI, ExtensionCommandContext, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { KeyId } from "@earendil-works/pi-tui";
import { installThinkingLayerSeam, invalidateAssistantReplies } from "./assistant-message";
import { invalidateUserMessages } from "./user-message";
import { QUIET_ENTRY_TYPE, QuietModeController, allLayers, type QuietLayers } from "./tool-ui/quiet";
import { installQuietThreadSeam, type ThreadPresentation } from "./tool-ui/quiet-thread";

/**
 * Quiet chat (task-1074): three per-chat presentation layers and one master.
 *
 * - Thinking: thinking blocks shown, or hidden.
 * - Tools: full tool cards, or one counted line per turn (failures keep their line).
 * - Reply: the full reply, or its closing TLDR with every Decision section.
 *
 * `/quiet` sets all three together (bare toggles: all quiet unless every layer is
 * already quiet). Ctrl+T, Ctrl+O and Alt+O flip one layer each. Pi's own
 * `app.thinking.toggle` and `app.tools.expand` are unbound in keybindings.json so
 * these keys reach this module; Pi's Ctrl+T would otherwise write
 * `hideThinkingBlock` to the shared settings.json.
 *
 * The state is one custom entry (`pi-ui-quiet-mode`, invisible) in the chat's
 * session branch and nowhere else: a new chat starts with every layer shown, a
 * Herdra handoff copies the entry, and `/tree` shows that branch's own state.
 * Entries written before the layers existed (`on`, `level`) mean all quiet or all
 * shown.
 */

const STATUS_KEY = "pi-ui-quiet-mode";

/** Published to pi-ui's footer owner so `Quiet` is visible in its one-line footer too. */
export const QUIET_STATE_EVENT = "pi-ui:quiet-state";
export type QuietState = { sessionId: string; on: boolean };

type QuietEntryData = { on?: unknown; level?: unknown; thinking?: unknown; tools?: unknown; reply?: unknown };

function readLayers(ctx: ExtensionContext): QuietLayers {
  let layers = allLayers(false);
  for (const entry of ctx.sessionManager.getBranch()) {
    if (entry.type !== "custom" || entry.customType !== QUIET_ENTRY_TYPE) continue;
    const data = (entry.data ?? {}) as QuietEntryData;
    if (typeof data.thinking === "boolean" && typeof data.tools === "boolean" && typeof data.reply === "boolean") {
      layers = { thinking: data.thinking, tools: data.tools, reply: data.reply };
    } else {
      layers = allLayers(data.level === "quiet" || data.level === "calm" || data.on === true);
    }
  }
  return layers;
}

const LAYER_TEXT: Record<keyof QuietLayers, [string, string]> = {
  thinking: ["Thinking hidden", "Thinking shown"],
  tools: ["Tool calls summarized", "Tool calls shown"],
  reply: ["Reply: TLDR", "Reply: full"],
};

export function registerQuietMode(pi: ExtensionAPI): QuietModeController {
  const controller = new QuietModeController();
  let currentCtx: ExtensionContext | undefined;
  // Start time of a running top-level call, from Pi's own event; a turn line's
  // duration is read from here and from the recorded result windows, never a timer.
  const liveStarts = new Map<string, number>();
  let diagnosticShown = false;

  let degraded = "";
  let seamOk = true;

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
    level: () => controller.level(),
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
      console.error(`pi-ui quiet chat: tool-row seam degraded, falling back to the previous Quiet rows. ${reason}`);
      notifyDiagnostic(currentCtx, `Quiet chat: tool-row seam unavailable (${reason}); showing the previous Quiet rows.`);
    },
  };

  const seam = installQuietThreadSeam(presentation);
  seamOk = seam.ok;
  controller.setThreadOwned(seam.ok);
  if (!seam.ok) {
    degraded = seam.reason;
    console.error(`pi-ui quiet chat: tool-row seam unavailable, keeping the previous Quiet rows. ${seam.reason}`);
  }
  const thinkingOk = installThinkingLayerSeam(() => controller.layers().thinking);
  if (!thinkingOk) console.error("pi-ui quiet chat: thinking seam unavailable; thinking follows Pi's own setting.");

  // Pi's tool expansion is process-wide and resets every card a person clicked, so
  // it is set only when a session starts or the tools layer itself changes.
  const apply = (layers: QuietLayers, ctx: ExtensionContext, start = false): void => {
    const toolsChanged = start || controller.layers().tools !== layers.tools;
    controller.setLayers(layers);
    const any = controller.anyQuiet();
    // Two surfaces: Pi's native footer status (any host) and pi-ui's own one-line
    // footer, which owns the footer slot in this setup and renders no statuses.
    ctx.ui.setStatus(STATUS_KEY, any ? "Quiet" : undefined);
    pi.events.emit(QUIET_STATE_EVENT, { sessionId: ctx.sessionManager.getSessionId(), on: any } satisfies QuietState);
    // A hidden thinking block draws no label row at all.
    ctx.ui.setHiddenThinkingLabel(layers.thinking ? "" : undefined);
    // Shown tools are full cards; quiet tools fold through the thread seam.
    if (toolsChanged) ctx.ui.setToolsExpanded(!layers.tools);
    invalidateAssistantReplies();
    invalidateUserMessages();
    if (toolsChanged) controller.invalidateAll();
    if (layers.tools && !seamOk) {
      notifyDiagnostic(ctx, `Quiet chat: tool-row seam unavailable (${degraded || "unknown"}); showing the previous Quiet rows.`);
    }
  };

  const save = (layers: QuietLayers, ctx: ExtensionContext): void => {
    pi.appendEntry<QuietEntryData>(QUIET_ENTRY_TYPE, { ...layers });
    apply(layers, ctx);
  };

  // The state entry is invisible: it must never draw a row of its own. Returning
  // no component (rather than an empty one) keeps Pi from adding its spacer too.
  pi.registerEntryRenderer<QuietEntryData>(QUIET_ENTRY_TYPE, () => undefined);

  const startSession = (ctx: ExtensionContext): void => {
    currentCtx = ctx;
    liveStarts.clear();
    controller.bindBranch(() => ctx.sessionManager.getBranch(), () => ctx.sessionManager.getLeafId() ?? "");
    apply(readLayers(ctx), ctx, true);
  };

  // Session start covers startup, reload, new, resume and fork; the tree event covers /tree.
  pi.on("session_start", (_event, ctx) => {
    // One visible seam diagnostic per loaded extension instance.
    diagnosticShown = false;
    startSession(ctx);
  });
  pi.on("session_tree", (_event, ctx) => {
    // A tree switch shows another branch, so old rows no longer belong to this one.
    controller.reset();
    startSession(ctx);
  });
  pi.on("session_shutdown", () => {
    controller.reset();
    liveStarts.clear();
    currentCtx = undefined;
  });

  pi.on("tool_execution_start", (event) => {
    if (event.parentToolCallId !== undefined) return;
    liveStarts.set(event.toolCallId, Date.now());
  });

  // tool_execution_end fires before the result is persisted; message_end carries it.
  pi.on("message_end", (event) => {
    if (event.message.role !== "toolResult") return;
    liveStarts.delete(event.message.toolCallId);
  });

  pi.registerCommand("quiet", {
    description: "Quiet this chat: hide thinking, summarize tool calls, show reply TLDRs (on|off; bare toggles)",
    handler: async (args: string, ctx: ExtensionCommandContext): Promise<void> => {
      const requested = args.trim().toLowerCase();
      if (requested !== "" && requested !== "on" && requested !== "off") {
        ctx.ui.notify("Usage: /quiet [on|off]", "warning");
        return;
      }
      const current = controller.layers();
      const allQuiet = current.thinking && current.tools && current.reply;
      const quiet = requested === "" ? !allQuiet : requested === "on";
      save(allLayers(quiet), ctx);
      ctx.ui.notify(quiet ? "Quiet chat on" : "Quiet chat off", "info");
    },
  });

  const layerKey = (key: KeyId, layer: keyof QuietLayers, description: string): void => {
    pi.registerShortcut(key, {
      description,
      handler: async (ctx) => {
        const next = controller.layers();
        next[layer] = !next[layer];
        save(next, ctx);
        ctx.ui.notify(`${LAYER_TEXT[layer][next[layer] ? 0 : 1]} in this chat`, "info");
      },
    });
  };
  layerKey("ctrl+t", "thinking", "Show or hide thinking in this chat");
  layerKey("ctrl+o", "tools", "Show tool cards or one line per turn in this chat");
  layerKey("alt+o", "reply", "Show the full reply or its TLDR in this chat");

  return controller;
}
