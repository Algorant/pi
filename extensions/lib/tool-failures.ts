import { hostname } from "node:os";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

/** Finalized call metadata only. The sink owns the schema, redaction and file. */
export type ToolFailure = {
  at: string;
  host: string;
  session: string;
  call: string;
  parent: string | null;
  tool: string;
  reason: "exit" | "not-run" | "error";
  exit: number | null;
};

export type ToolFailureSink = {
  diagnostic: string;
  write(failure: ToolFailure, ctx: ExtensionContext, pi: ExtensionAPI): void;
};

/** The nonzero exit code of a bash result's structured content, else undefined. */
function bashExit(toolName: string, result: unknown): number | undefined {
  if (toolName !== "bash") return undefined;
  const code = (result as { structuredContent?: { exit_code?: unknown } } | undefined)?.structuredContent?.exit_code;
  return typeof code === "number" && Number.isSafeInteger(code) && code !== 0 ? code : undefined;
}

export function registerToolFailures(pi: ExtensionAPI, sink: ToolFailureSink): void {
  let reported = false;

  const diagnose = (ctx: ExtensionContext): void => {
    if (reported) return;
    reported = true;
    try {
      if (ctx.hasUI) void Promise.resolve(ctx.ui.notify(sink.diagnostic, "warning")).catch(() => {});
      else process.stderr.write(`${sink.diagnostic}\n`);
    } catch {}
  };

  pi.on("session_start", () => { reported = false; });

  pi.on("tool_execution_end", (event, ctx) => {
    const code = bashExit(event.toolName, event.result);
    if (code === undefined && !event.isError) return;
    try {
      sink.write({
        at: new Date().toISOString(),
        host: hostname().split(".")[0].slice(0, 63) || "unknown",
        session: String(ctx.sessionManager.getSessionId()),
        call: event.toolCallId,
        parent: event.parentToolCallId ?? null,
        tool: event.toolName,
        reason: code !== undefined ? "exit" : event.durationMs === undefined ? "not-run" : "error",
        exit: code ?? null,
      }, ctx, pi);
    } catch {
      diagnose(ctx);
    }
  });
}
