import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

const REWRITE_BYTES = 150_000;
const CACHE_READ_RATIO = 0.15;
const CONSECUTIVE_CALLS = 3;
const MESSAGE = "3 calls in a row re-sent most of a long conversation (low cache reads). An image budget or other mid-conversation edit is likely invalidating the prompt cache; check /request-metrics.";

/** One plain warning per run when repeated full-conversation rewrites suggest a broken cache prefix. */
export function registerCacheRewriteWarning(pi: ExtensionAPI): void {
  let streak = 0;
  let warned = false;
  const reset = () => { streak = 0; warned = false; };
  pi.on("session_start", reset);
  pi.on("session_shutdown", reset);
  pi.on("agent_settled", reset);
  pi.on("message_end", (event, ctx) => {
    if (event.message.role !== "assistant") return;
    const usage = event.message.usage;
    if (!usage) return;
    const { input, cacheRead, cacheWrite } = usage;
    if (![input, cacheRead, cacheWrite].every((value) => typeof value === "number" && Number.isFinite(value) && value >= 0)) return;
    const rewritten = input + cacheWrite;
    const total = rewritten + cacheRead;
    if (rewritten > REWRITE_BYTES && cacheRead < total * CACHE_READ_RATIO) {
      streak++;
      if (streak >= CONSECUTIVE_CALLS && !warned) {
        warned = true;
        ctx.ui.notify(MESSAGE, "warning");
      }
    } else {
      streak = 0;
    }
  });
}
