import type { ExtensionAPI, ExtensionCommandContext, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { Component } from "@earendil-works/pi-tui";
import { QUIET_ENTRY_TYPE, QuietModeController } from "./tool-ui/quiet";

/**
 * Opt-in quiet tool rows: session-only mode, one `/quiet-mode` command.
 *
 * The mode is stored in the session branch as a custom entry
 * (`pi-ui-quiet-mode`, invisible through its entry renderer) and nowhere else:
 * never `settings.json`, never a global file, so every new session starts with
 * quiet mode off and a `/tree` switch shows that branch's own state. The footer
 * shows `Quiet` while the mode is on.
 */

const STATUS_KEY = "pi-ui-quiet-mode";
const EMPTY: Component = { render: () => [], invalidate() {} };

/** Published to pi-ui's footer owner so `Quiet` is visible in its one-line footer too. */
export const QUIET_STATE_EVENT = "pi-ui:quiet-state";
export type QuietState = { sessionId: string; on: boolean };

type QuietEntryData = { on?: unknown };

/** Read the newest quiet-mode entry on the active branch; no entry means off. */
function readMode(ctx: ExtensionContext): boolean {
  let on = false;
  for (const entry of ctx.sessionManager.getBranch()) {
    if (entry.type === "custom" && entry.customType === QUIET_ENTRY_TYPE) {
      on = (entry.data as QuietEntryData | undefined)?.on === true;
    }
  }
  return on;
}

export function registerQuietMode(pi: ExtensionAPI): QuietModeController {
  const controller = new QuietModeController();

  const apply = (on: boolean, ctx: ExtensionContext): void => {
    controller.setEnabled(on);
    // Two surfaces: Pi's native footer status (any host) and pi-ui's own one-line
    // footer, which owns the footer slot in this setup and renders no statuses.
    ctx.ui.setStatus(STATUS_KEY, on ? "Quiet" : undefined);
    pi.events.emit(QUIET_STATE_EVENT, { sessionId: ctx.sessionManager.getSessionId(), on } satisfies QuietState);
  };

  // The state entry is invisible: it must never draw a row of its own.
  pi.registerEntryRenderer<QuietEntryData>(QUIET_ENTRY_TYPE, () => EMPTY);

  // Session start covers startup, reload, new, resume and fork; the tree event covers /tree.
  const restore = (_event: unknown, ctx: ExtensionContext): void => {
    controller.bindBranch(() => ctx.sessionManager.getBranch());
    apply(readMode(ctx), ctx);
    controller.invalidateAll();
  };
  pi.on("session_start", restore);
  pi.on("session_tree", (event, ctx) => {
    // A tree switch shows another branch, so old rows no longer belong to this one.
    controller.reset();
    restore(event, ctx);
  });
  pi.on("session_shutdown", () => controller.reset());

  pi.registerCommand("quiet-mode", {
    description: "Collapse settled tool calls to quiet rows for this session",
    handler: async (args: string, ctx: ExtensionCommandContext) => {
      const requested = args.trim().toLowerCase();
      if (requested !== "" && requested !== "on" && requested !== "off") {
        ctx.ui.notify("Usage: /quiet-mode [on|off]", "warning");
        return;
      }
      const on = requested === "" ? !controller.enabled() : requested === "on";
      pi.appendEntry<QuietEntryData>(QUIET_ENTRY_TYPE, { on });
      apply(on, ctx);
      controller.invalidateAll();
      ctx.ui.notify(on ? "Quiet mode on" : "Quiet mode off", "info");
    },
  });

  return controller;
}
