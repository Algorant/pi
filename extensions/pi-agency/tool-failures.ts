import { createHash } from "node:crypto";
import { chmodSync, closeSync, constants, fchmodSync, fstatSync, lstatSync, mkdirSync, openSync, writeSync, type Stats } from "node:fs";
import { hostname } from "node:os";
import { isAbsolute, join } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { stateDir } from "./state.ts";

/**
 * Private failed-tool-call record (task-1020, Herdra review db3be393, Option A: every Pi that
 * loads this hook). Observes `tool_execution_end`, the one event every finalized call reaches:
 * preflight failures (unknown tool, invalid arguments, blocks, aborts) skip `tool_result`, and
 * nested calls (codemode scripts, `ctx.executeTool`) carry `parentToolCallId`.
 *
 * One row per failed call; a failed child and its failed parent are two rows linked by `parent`.
 * Success writes nothing. Reason, first match:
 *   exit    a `bash` result whose structured `exit_code` is nonzero (even when the enclosing script
 *           or tool succeeded; `exit` carries the code)
 *   not-run `isError` with no `durationMs` (the call never executed)
 *   error   any other `isError`
 * No text is inspected. Never saved: arguments, commands, bodies, output, exception text, or a tool
 * name that is not registered (`unknown`). Ids are the first 12 hex digits of SHA-256.
 *
 * File: `$XDG_STATE_HOME/pi-agency/tool-failures/YYYY-MM.jsonl` (UTC month, default `~/.local/state`),
 * directory 0700, file 0600, O_APPEND|O_NOFOLLOW|O_NONBLOCK (a FIFO or other non-regular entry never
 * blocks), one write of at most 512 bytes. The shared `pi-agency` parent must be a real directory of
 * this user and is never chmodded. No timer, watcher, cleanup, sync or reader. A failed write shows one fixed diagnostic per session and changes nothing else.
 */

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

const MAX_ROW = 512;
const MAX_TOOL = 100;
const DIAGNOSTIC = "pi-agency: tool-failure record could not be written";

const short = (id: string): string => createHash("sha256").update(id).digest("hex").slice(0, 12);

/** The nonzero exit code of a bash result's structured content, else undefined. */
function bashExit(toolName: string, result: unknown): number | undefined {
  if (toolName !== "bash") return undefined;
  const code = (result as { structuredContent?: { exit_code?: unknown } } | undefined)?.structuredContent?.exit_code;
  return typeof code === "number" && Number.isSafeInteger(code) && code !== 0 ? code : undefined;
}

/** `directory`, created 0700 when absent; refused unless a real (not symlinked) directory of this user. Its mode is never touched. */
function ownDirectory(directory: string): Stats {
  let stat = lstatSync(directory, { throwIfNoEntry: false });
  if (!stat) {
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    stat = lstatSync(directory);
  }
  if (!stat.isDirectory() || stat.uid !== process.getuid!()) throw new Error("unsafe directory");
  return stat;
}

/**
 * Append `line` to `file` in one write. Refused without blocking unless the entry is absent or a
 * regular, unlinked file of this user (a FIFO or device is rejected by the pre-check, and by
 * O_NONBLOCK, which fails a reader-less FIFO open at once); then forced to 0600.
 */
function appendPrivate(file: string, line: Buffer): void {
  const existing = lstatSync(file, { throwIfNoEntry: false });
  if (existing && !existing.isFile()) throw new Error("unsafe file");
  const fd = openSync(file, constants.O_WRONLY | constants.O_APPEND | constants.O_CREAT | constants.O_NOFOLLOW | constants.O_NONBLOCK, 0o600);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.uid !== process.getuid!() || stat.nlink !== 1) throw new Error("unsafe file");
    if ((stat.mode & 0o777) !== 0o600) fchmodSync(fd, 0o600);
    if (writeSync(fd, line) !== line.length) throw new Error("short write");
  } finally {
    closeSync(fd);
  }
}

export function registerToolFailures(pi: ExtensionAPI): void {
  let reported = false;

  const diagnose = (ctx: ExtensionContext): void => {
    if (reported) return;
    reported = true;
    try {
      if (ctx.hasUI) void Promise.resolve(ctx.ui.notify(DIAGNOSTIC, "warning")).catch(() => {});
      else process.stderr.write(`${DIAGNOSTIC}\n`);
    } catch {}
  };

  pi.on("session_start", () => { reported = false; });

  pi.on("tool_execution_end", (event, ctx) => {
    const code = bashExit(event.toolName, event.result);
    if (code === undefined && !event.isError) return;
    try {
      const now = new Date();
      const at = now.toISOString();
      const known = event.toolName.length <= MAX_TOOL && pi.getAllTools().some((tool) => tool.name === event.toolName);
      const row: ToolFailure = {
        at,
        host: hostname().split(".")[0].slice(0, 63) || "unknown",
        session: short(ctx.sessionManager.getSessionId()),
        call: short(event.toolCallId),
        parent: event.parentToolCallId === undefined ? null : short(event.parentToolCallId),
        tool: known ? event.toolName : "unknown",
        reason: code !== undefined ? "exit" : event.durationMs === undefined ? "not-run" : "error",
        exit: code ?? null,
      };
      const line = Buffer.from(`${JSON.stringify(row)}\n`);
      if (line.length > MAX_ROW) throw new Error("row too long");
      const stateRoot = stateDir();
      if (!isAbsolute(stateRoot)) throw new Error("relative state directory");
      const shared = join(stateRoot, "pi-agency");
      ownDirectory(shared);
      const directory = join(shared, "tool-failures");
      if ((ownDirectory(directory).mode & 0o777) !== 0o700) chmodSync(directory, 0o700);
      appendPrivate(join(directory, `${at.slice(0, 7)}.jsonl`), line);
    } catch {
      diagnose(ctx);
    }
  });
}
