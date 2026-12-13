import { closeSync, existsSync, fstatSync, fsyncSync, mkdirSync, openSync, readFileSync, readSync, readdirSync, renameSync, rmdirSync, unlinkSync, writeSync } from "node:fs";
import { gunzipSync, gzipSync } from "node:zlib";
import { join } from "node:path";
import { hcJson } from "../../pi-herdr/core.ts";
import { newId } from "../state.ts";
import { INBOX_ROOT, LOG_PATH, isOpen, messages, rebuildOpenIndex, thread, withInboxLock, readEvents, type LogEvent, type MessageView } from "./envelope.ts";

/**
 * Manual inbox housekeeping (`inbox archive`, `inbox sweep`); nothing runs it automatically.
 *
 * Archive: settled message threads move, byte for byte, from `log.jsonl` into `archive/<stamp>.jsonl.gz`. The
 * journal keeps everything a reader decides on: every keyed event (answer:, start:, check-in: reservations and
 * sends), every open message, and (unless asked) every thread that names a task, which Herdra reads for as
 * long as the task is open. Lines are moved whole and never rewritten; a line this code cannot classify stays.
 * Archived threads are read back by id (`findMessage`, `threadOf`) when the journal has no such message.
 */
export const ARCHIVE_DIR = join(INBOX_ROOT, "archive");

type Raw = { op?: string; id?: string; at?: string; env?: any; attempt?: any };
const idOf = (e: Raw): string | undefined => e.op === "reserve-answer" ? e.attempt?.id : e.op === "send" ? e.env?.id : e.op === "deliver" ? e.env?.id ?? e.id : e.id;
const envOf = (e: Raw) => e.env ?? e.attempt;
const KNOWN = new Set(["send", "deliver", "close", "reopen", "fail", "reserve-answer"]);

export type ArchiveOptions = { olderThanMs: number; includeTasks?: boolean; dryRun?: boolean; now?: number };
export type ArchiveResult = { messages: number; events: number; keptEvents: number; bytesBefore: number; bytesAfter: number; file?: string; dryRun: boolean };

/** The newline-terminated lines of `bytes`, as slices (no copy), plus the unterminated tail. */
function splitLines(bytes: Buffer): { lines: Buffer[]; tail: Buffer } {
  const lines: Buffer[] = [];
  let start = 0;
  for (let at = bytes.indexOf(0x0a); at >= 0; at = bytes.indexOf(0x0a, start)) { lines.push(bytes.subarray(start, at + 1)); start = at + 1; }
  return { lines, tail: bytes.subarray(start) };
}

function writeAll(fd: number, bytes: Buffer): void {
  for (let done = 0; done < bytes.length;) done += writeSync(fd, bytes, done, bytes.length - done);
}

function writeFileDurable(path: string, bytes: Buffer, mode: number): void {
  const fd = openSync(path, "wx", mode);
  try { writeAll(fd, bytes); fsyncSync(fd); } finally { closeSync(fd); }
}

/**
 * Move settled threads out of the journal. A thread (the messages joined by reply_to, with every event that names
 * them) moves only when all of these hold: none of its events carries a key or is a reservation; none of its
 * messages is open; none of its envelopes carries a task (unless `includeTasks`); its newest event is older than
 * `olderThanMs`; and every line of it parsed. The whole run holds the inbox lock, which every journal writer
 * takes: snapshot, archive file, replacement of log.jsonl and the open-index rebuild.
 */
export function archiveSettled(options: ArchiveOptions): ArchiveResult {
  return withInboxLock((dir) => {
    let bytes: Buffer;
    let mode: number;
    try {
      const fd = openSync(LOG_PATH, "r");
      try { const stat = fstatSync(fd); mode = stat.mode & 0o777; bytes = readFileSync(fd); } finally { closeSync(fd); }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return { messages: 0, events: 0, keptEvents: 0, bytesBefore: 0, bytesAfter: 0, dryRun: !!options.dryRun };
      throw error;
    }
    const { lines, tail } = splitLines(bytes);
    const parsed = lines.map((line): Raw | undefined => {
      try { const event = JSON.parse(line.toString("utf8")); return event && typeof event === "object" && KNOWN.has(event.op) && typeof idOf(event) === "string" ? event : undefined; }
      catch { return undefined; }
    });

    // Threads: messages joined by reply_to, whether the reply is a send or a received delivery.
    const parent = new Map<string, string>();
    const find = (id: string): string => { let root = id; while (parent.has(root) && parent.get(root) !== root) root = parent.get(root)!; return root; };
    const link = (a: string, b: string) => { const x = find(a), y = find(b); if (!parent.has(x)) parent.set(x, x); if (!parent.has(y)) parent.set(y, y); if (x !== y) parent.set(x, y); };
    for (const event of parsed) {
      const id = event && idOf(event);
      if (!event || !id) continue;
      if (!parent.has(id)) parent.set(id, id);
      const reply = envOf(event)?.reply_to;
      if (typeof reply === "string") link(id, reply);
    }
    const open = new Set<string>(), known = new Set<string>();
    const views = messages(parsed.filter((e): e is LogEvent => !!e && e.op !== "reserve-answer"));
    for (const [id, view] of views) { known.add(id); if (isOpen(view)) open.add(id); }

    type Thread = { pinned: boolean; newest: number };
    const threads = new Map<string, Thread>();
    const threadOfId = (id: string) => { const root = find(id); let t = threads.get(root); if (!t) threads.set(root, t = { pinned: false, newest: 0 }); return t; };
    for (const event of parsed) {
      if (!event) continue; // an unparseable line pins nothing it cannot name, and itself always stays
      const id = idOf(event)!, t = threadOfId(id), env = envOf(event);
      const at = Date.parse(String(event.at ?? env?.at));
      if (!Number.isFinite(at)) t.pinned = true; else t.newest = Math.max(t.newest, at);
      if (event.op === "reserve-answer" || env?.key !== undefined) t.pinned = true;
      if (env?.task !== undefined && !options.includeTasks) t.pinned = true;
      if (open.has(id) || !known.has(id)) t.pinned = true; // an open message, or an id this journal never saw sent or received
    }
    const cutoff = (options.now ?? Date.now()) - options.olderThanMs;
    const archivable = (id: string) => { const t = threads.get(find(id))!; return !t.pinned && t.newest < cutoff; };

    const moved: Buffer[] = [], kept: Buffer[] = [];
    const movedThreads = new Set<string>();
    lines.forEach((line, i) => {
      const event = parsed[i];
      if (event && archivable(idOf(event)!)) { moved.push(line); movedThreads.add(find(idOf(event)!)); } else kept.push(line);
    });
    const result: ArchiveResult = { messages: [...known].filter((id) => movedThreads.has(find(id))).length,
      events: moved.length, keptEvents: kept.length, bytesBefore: bytes.length, bytesAfter: bytes.length, dryRun: !!options.dryRun };
    if (!moved.length) return result;
    const keptBytes = Buffer.concat([...kept, tail]);
    result.bytesAfter = keptBytes.length;
    if (options.dryRun) return result;

    // The size is rechecked before and just before the swap: a writer that does not take the lock (code that
    // predates it) could have appended, and its line must never be lost.
    const unchanged = () => { try { return fstatSyncPath(LOG_PATH) === bytes.length; } catch { return false; } };
    if (!unchanged()) throw new Error("inbox journal changed during archive; nothing was moved");
    mkdirSync(ARCHIVE_DIR, { recursive: true });
    const stamp = new Date().toISOString().replace(/[-:]/g, "").replace(/\.\d+Z$/, "Z");
    const archiveFile = join(ARCHIVE_DIR, `${stamp}-${newId("", 6)}.jsonl.gz`);
    const archiveTemp = join(ARCHIVE_DIR, `.${stamp}.tmp`);
    const logTemp = join(INBOX_ROOT, `.log.jsonl.${newId("", 12)}.tmp`);
    try {
      writeFileDurable(archiveTemp, gzipSync(Buffer.concat(moved)), 0o600);
      renameSync(archiveTemp, archiveFile);
      writeFileDurable(logTemp, keptBytes, mode);
      if (!unchanged()) throw new Error("inbox journal changed during archive; nothing was moved");
      renameSync(logTemp, LOG_PATH);
    } catch (error) {
      for (const path of [archiveTemp, logTemp]) { try { unlinkSync(path); } catch { /* not created */ } }
      // The journal still holds every line; the archive file written so far is a harmless duplicate, removed unless the swap happened.
      if (existsSync(LOG_PATH) && fstatSyncPath(LOG_PATH) === bytes.length) { try { unlinkSync(archiveFile); } catch { /* not created */ } }
      throw error;
    }
    fsyncSync(dir); // the new journal and the archive entry are durable before the index is rebuilt
    rebuildOpenIndex();
    result.file = archiveFile;
    return result;
  });
}

function fstatSyncPath(path: string): number {
  const fd = openSync(path, "r");
  try { return fstatSync(fd).size; } finally { closeSync(fd); }
}

/** Every archived event, lines de-duplicated (a crash between the archive write and the swap can leave a copy in both places). */
function archivedEvents(): LogEvent[] {
  let names: string[];
  try { names = readdirSync(ARCHIVE_DIR).filter((name) => name.endsWith(".jsonl.gz")).sort(); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return []; throw error; }
  const seen = new Set<string>(), events: LogEvent[] = [];
  for (const name of names) {
    for (const line of gunzipSync(readFileSync(join(ARCHIVE_DIR, name))).toString("utf8").split("\n")) {
      if (!line.trim() || seen.has(line)) continue;
      seen.add(line);
      const event = JSON.parse(line);
      if (event.op !== "reserve-answer") events.push(event);
    }
  }
  return events;
}

/** The conversation `id` belongs to, from the journal, else from the archive (only a miss reads archive files). */
export function threadOf(id: string): MessageView[] {
  const active = thread(readEvents(), id);
  return active.length ? active : thread(archivedEvents(), id);
}

/** One message by id, from the journal, else from the archive. */
export function findMessage(id: string): MessageView | undefined {
  return messages(readEvents()).get(id) ?? messages(archivedEvents()).get(id);
}

/** Is `id` a message that was archived (settled, older than the cutoff it was archived with)? */
export const isArchived = (id: string): boolean => !messages(readEvents()).has(id) && messages(archivedEvents()).has(id);

export type SweepResult = { removed: number; live: number; foreign: number; nonEmpty: number; other: number };

/**
 * Remove the empty inbox folders of terminals of this core that are no longer live. A folder is removed only with
 * rmdir (a queued message, a claim, a paused file or anything else makes it non-empty and it stays), only when its
 * core is this core and its terminal is not in `hc ls`, and under the inbox lock that every send, claim and pause
 * takes. If hc cannot say which terminals are live, nothing is removed.
 */
export async function sweepEmptyFolders(): Promise<SweepResult> {
  const own = (await hcJson(["server", "status"]))?.core?.id;
  const listed = await hcJson(["ls", "--json"]);
  if (typeof own !== "string" || !own || !Array.isArray(listed?.terminals)) throw new Error("hc did not report this core and its live terminals; nothing was removed");
  const live = new Set<string>(listed.terminals.filter((t: any) => t?.state === "live" && typeof t.address === "string").map((t: any) => t.address));
  const result: SweepResult = { removed: 0, live: 0, foreign: 0, nonEmpty: 0, other: 0 };
  const candidates: string[] = [];
  for (const entry of readdirSync(INBOX_ROOT, { withFileTypes: true })) {
    if (!entry.isDirectory() || entry.name === "archive") continue;
    let key: string;
    try { key = decodeURIComponent(entry.name); } catch { result.other++; continue; }
    const match = /^hc:([^:]+):(.+)$/.exec(key);
    if (!match) { result.other++; continue; }
    if (match[1] !== own) { result.foreign++; continue; }
    if (live.has(match[2]!)) { result.live++; continue; }
    candidates.push(entry.name);
  }
  withInboxLock(() => {
    for (const name of candidates) {
      try { rmdirSync(join(INBOX_ROOT, name)); result.removed++; }
      catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code === "ENOTEMPTY" || code === "EEXIST") result.nonEmpty++;
        else if (code !== "ENOENT") throw error;
      }
    }
  });
  return result;
}
