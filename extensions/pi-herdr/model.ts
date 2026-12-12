import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { EXPLICIT_PAIR_CONTROL_EVENT } from "../pi-agency/launch-model.ts";
import { hcJson } from "./core.ts";

/**
 * Pi's reload never re-reads models.json or replaces the session's Model object, so a changed
 * contextWindow/maxTokens would stay stale (getContextUsage, footer, idle compaction) until restart.
 * Re-read the catalog and swap in the same provider/id; thinking and explicit pins are untouched.
 */
export function registerModelWindowRefresh(pi: ExtensionAPI): void {
  pi.on("session_start", async (event, ctx) => {
    if (event.reason !== "reload" || !ctx.model) return;
    await ctx.modelRegistry.refresh({ allowNetwork: false });
    const { provider, id, contextWindow, maxTokens } = ctx.model;
    const fresh = ctx.modelRegistry.find(provider, id);
    if (!fresh) { ctx.ui.notify(`Model ${provider}/${id} is no longer in the catalog; its context window was not refreshed.`, "warning"); return; }
    if (fresh.contextWindow === contextWindow && fresh.maxTokens === maxTokens) return;
    const level = pi.getThinkingLevel();
    // The explicit-pair guard must see this as the owner's own change, not a model switch.
    pi.events.emit(EXPLICIT_PAIR_CONTROL_EVENT, { active: true });
    try {
      if (!await pi.setModel(fresh)) throw new Error(`no authentication for ${provider}/${id}`);
      pi.setThinkingLevel(level);
    } finally { pi.events.emit(EXPLICIT_PAIR_CONTROL_EVENT, { active: false }); }
  });
}

/** Pi owns this fact; HC owns the label storage and terminal identity. */
export function registerHcModelLabel(pi: ExtensionAPI): void {
  const publish = async (ctx: ExtensionContext) => {
    if (!ctx.model) throw new Error("Cannot publish pi.model: Pi has no current model.");
    await hcJson(["label", process.env.HC_TERMINAL_ID!, `pi.model=${ctx.model.provider}/${ctx.model.id}`]);
  };
  pi.on("session_start", async (_event, ctx) => publish(ctx));
  pi.on("model_select", async (_event, ctx) => publish(ctx));
  pi.on("session_shutdown", async () => {
    await hcJson(["label", process.env.HC_TERMINAL_ID!, "pi.model="]);
  });
}
