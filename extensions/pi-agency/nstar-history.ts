import { execFile as execFileCallback } from "node:child_process";
import { promisify } from "node:util";
import { hostname } from "node:os";
import { basename } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { createNstarHistoryRenderer } from "../pi-ui/tool-ui/custom-tools/nstar-history.ts";

const execFile = promisify(execFileCallback);
const MESSAGE_QUERY = '[inputs | capture("^(?<file>.*?):(?<json>[{].*)$") | . as $hit | ($hit.json | fromjson? | select(.type == "message" and .message.role == "user") | (.message.content | if type == "string" then . else map(select(.type == "text") | .text) | join("") end) | select(contains($phrase)) | .[0:1200]) as $text | {file: $hit.file, text: $text}] | to_entries | sort_by([(.value.file | split("/") | last), .key]) | reverse | map(.value) | .[0:5]';
const HEADER_QUERY = '{($file): (fromjson? | .cwd? // null)}';
const AGENT_SYNC = '"$HOME/scripts/agent-sync"';
const ARCHBOX_LOCAL_NAME = "homelab-server";
const REMOTE_ROOT = "/srv/data/BIGNAS/agentic/sessions";
const MAX_OUTPUT = 65_536;
const MAX_SESSION_BYTES = 32 * 1024 * 1024;
const MAX_PHRASE = 300;

type HistoryInput = { phrase: string; otherMachine?: boolean };
export type HistoryExcerpt = { text: string; host: string; project: string; time: string; file: string };
type HistoryDetails = { source: "local" | "homelab-server"; messages: number; excerpts: HistoryExcerpt[]; skipped: number };

function shellQuote(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

// Output: line 1 = count of files over the size cap (not searched), line 2 = JSON array of the newest
// five {file,text} hits, line 3 = JSON object mapping each hit file to its session cwd.
function searchScript(phrase: string, roots: string): string {
  return `phrase=${shellQuote(phrase)}; q=${shellQuote(MESSAGE_QUERY)}; h=${shellQuote(HEADER_QUERY)}; set +e; ` +
    `skipped=$(set -o pipefail; find ${roots} -type f -size +${MAX_SESSION_BYTES}c | wc -l) || exit 3; printf '%s\\n' "$skipped"; ` +
    `hits=$(rg --hidden --no-ignore --max-filesize ${MAX_SESSION_BYTES} --with-filename --no-line-number -F -- "$phrase" ${roots} | jq -Rnc --arg phrase "$phrase" "$q"; statuses=("\${PIPESTATUS[@]}"); if [ "\${statuses[0]}" -gt 1 ]; then exit "\${statuses[0]}"; fi; exit "\${statuses[1]}") || exit $?; ` +
    `printf '%s\\n' "$hits"; ` +
    `jq -r '.[].file' <<<"$hits" | sort -u | while IFS= read -r f; do head -n 1 -- "$f" | jq -Rc --arg file "$f" "$h"; done | jq -sc 'add // {}'`;
}

function localScript(phrase: string, synced = false): string {
  if (synced) return `roots=(${shellQuote(REMOTE_ROOT)}); ${searchScript(phrase, '"\${roots[@]}"')}`;
  return `agent_sync=${AGENT_SYNC}; if [ ! -x "$agent_sync" ]; then printf '%s\\n' "agent-sync not found or not executable: $agent_sync" >&2; exit 2; fi; out=$("$agent_sync" roots) || exit 2; mapfile -t roots <<<"$out"; if [ "\${#roots[@]}" -eq 0 ] || [ -z "\${roots[0]}" ]; then printf '%s\\n' 'agent-sync roots printed no session roots.' >&2; exit 2; fi; ${searchScript(phrase, '"\${roots[@]}"')}`;
}

function remoteScript(phrase: string): string {
  return searchScript(phrase, shellQuote(REMOTE_ROOT));
}

function sessionTime(file: string): string {
  const match = /^(\d{4}-\d{2}-\d{2})T(\d{2})-(\d{2})-(\d{2})-\d+Z_/.exec(basename(file));
  if (!match) throw new Error(`Session file name has no timestamp: ${file}`);
  return `${match[1]}T${match[2]}:${match[3]}:${match[4]}Z`;
}

function hostOf(file: string, source: "local" | "homelab-server"): string {
  if (source === "local") return hostname().split(".")[0];
  const prefix = `${REMOTE_ROOT}/`;
  if (!file.startsWith(prefix)) throw new Error(`Store hit outside ${REMOTE_ROOT}: ${file}`);
  return file.slice(prefix.length).split("/")[0];
}

function parseResult(stdout: string, source: "local" | "homelab-server"): { excerpts: HistoryExcerpt[]; skipped: number } {
  const lines = stdout.trimEnd().split("\n");
  if (lines.length !== 3) throw new Error(`expected 3 result lines, got ${lines.length}`);
  const skipped = Number(lines[0]);
  if (!Number.isInteger(skipped) || skipped < 0) throw new Error("skipped count is not a number");
  const hits: unknown = JSON.parse(lines[1]);
  const cwds: unknown = JSON.parse(lines[2]);
  if (!Array.isArray(hits) || !cwds || typeof cwds !== "object") throw new Error("unexpected result shape");
  const excerpts = hits.slice(0, 5).map((hit: unknown) => {
    const { file, text } = (hit ?? {}) as { file?: unknown; text?: unknown };
    if (typeof file !== "string" || typeof text !== "string") throw new Error("Search returned a non-text user message.");
    const cwd = (cwds as Record<string, unknown>)[file];
    return {
      text: text.slice(0, 1200),
      host: hostOf(file, source),
      project: typeof cwd === "string" && cwd ? (basename(cwd) || cwd) : "unknown",
      time: sessionTime(file),
      file,
    };
  });
  return { excerpts, skipped };
}

function skipLine(skipped: number): string {
  return `⚠ ${skipped} session file${skipped === 1 ? "" : "s"} over 32 MiB ${skipped === 1 ? "was" : "were"} not searched.`;
}

async function recover(phrase: string, otherMachine: boolean, signal?: AbortSignal): Promise<{ text: string; details: HistoryDetails }> {
  if (!phrase.trim() || phrase.length > MAX_PHRASE) throw new Error(`phrase must contain 1–${MAX_PHRASE} characters.`);
  const source = otherMachine ? "homelab-server" : "local";
  const onArchbox = otherMachine && hostname().split(".")[0] === ARCHBOX_LOCAL_NAME;
  const command = otherMachine && !onArchbox ? "ssh" : "bash";
  const args = command === "ssh"
    ? ["homelab-server", `bash -lc ${shellQuote(remoteScript(phrase))}`]
    : ["-lc", localScript(phrase, onArchbox)];
  let stdout: string;
  try {
    ({ stdout } = await execFile(command, args, { encoding: "utf8", timeout: 90_000, maxBuffer: MAX_OUTPUT, signal }));
  } catch (error) {
    const failure = error as { stderr?: unknown; killed?: unknown; message?: unknown };
    const stderr = typeof failure.stderr === "string" ? failure.stderr.trim() : "";
    const message = failure.killed === true && !signal?.aborted ? "timed out after 90 s (the session store was too slow to search)" : stderr || (error instanceof Error ? error.message : String(error));
    throw new Error(`${source === "local" ? "Local" : "Archbox"} conversation search failed: ${message.slice(0, 500)}`);
  }
  let parsed: { excerpts: HistoryExcerpt[]; skipped: number };
  try {
    parsed = parseResult(stdout, source);
  } catch (error) {
    throw new Error(`Could not parse bounded ${source} conversation results: ${error instanceof Error ? error.message : String(error)}`);
  }
  const { excerpts, skipped } = parsed;
  const body = excerpts.length
    ? excerpts.map((e, i) => `[${i + 1}] ${e.host} · ${e.project} · ${e.time}\nfile: ${e.file}\n${e.text}`).join("\n\n")
    : `No matching user messages found in ${source} session roots.`;
  return {
    text: skipped ? `${body}\n\n${skipLine(skipped)}` : body,
    details: { source, messages: excerpts.length, excerpts, skipped },
  };
}

export function registerNstarHistory(pi: ExtensionAPI): void {
  pi.registerTool({
    name: "history",
    label: "Conversation History",
    description: "Recover up to five user messages (each clipped to 1200 characters) containing a known literal phrase from this machine's Pi session folders. Set otherMachine only when the requested conversation happened on another machine; that searches homelab-server's synced session store over SSH, or directly on homelab-server itself. Read-only; never returns assistant or tool transcript entries. User-role is a transcript role, not proof of Algorant authorship or approval.",
    promptSnippet: "Recover bounded user-message excerpts from Pi sessions using a distinctive known phrase",
    promptGuidelines: ["Use history only for recovering a known conversation by a literal distinctive phrase; set otherMachine only when that conversation happened on another machine."],
    parameters: Type.Object({
      phrase: Type.String({ minLength: 1, maxLength: MAX_PHRASE, description: "Distinctive literal phrase from the conversation, not a regex or path." }),
      otherMachine: Type.Optional(Type.Boolean({ description: "Set true only when the requested conversation happened on another machine; searches homelab-server over SSH, or locally when already on homelab-server." })),
    }),
    ...createNstarHistoryRenderer(),
    async execute(_toolCallId, params: HistoryInput, signal) {
      const result = await recover(params.phrase, params.otherMachine === true, signal);
      return { content: [{ type: "text", text: result.text }], details: result.details };
    },
  });
}
