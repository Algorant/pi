import { closeSync, fstatSync, fsyncSync, openSync, readFileSync, readSync, writeSync } from "node:fs";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { ID_PATTERN, KINDS, LOG_PATH, inboxDir, inboxKey, indexAppendedEvent, withInboxLock, type Address, type Envelope, type LogEvent } from "./envelope.ts";
import { DropOutcomeError, dropResolvedEnvelope } from "./send.ts";

// Not a send: open/recent/thread and Herdra must never treat intent as transport evidence.
type Reservation = { op: "reserve-answer"; attempt: Envelope };
type HistoricalDelivery = { op: "deliver"; env: Envelope; at: string; session: string };
type Event = LogEvent | HistoricalDelivery | Reservation;
// Pre-cutover deliveries have no event.id; their validated envelope id is the only identity.
const eventId = (e: Event) => e.op === "reserve-answer" ? e.attempt.id : e.op === "send" ? e.env.id
  : e.op === "deliver" ? e.env?.id ?? e.id : e.id;
const address = (a: Address) => [a.machine, a.core, a.terminal];
const sameRequest = (a: Envelope, b: Envelope) => a.kind === "request" && b.kind === "request" && a.reply_to === null && b.reply_to === null
  && a.key === b.key && a.task === b.task && a.body === b.body && isDeepStrictEqual(address(a.from), address(b.from)) && isDeepStrictEqual(address(a.to), address(b.to));
const sameWindowAnswer = (a: Envelope, b: Envelope) => a.kind === "result" && b.kind === "result" && a.reply_to === null && b.reply_to === null
  && a.herdraWindowAnswer === true && b.herdraWindowAnswer === true && a.state === undefined && b.state === undefined
  && a.key === b.key && a.task === b.task && a.body === b.body
  && isDeepStrictEqual(address(a.from), address(b.from)) && isDeepStrictEqual(address(a.to), address(b.to));
const sameReservedMessage = (a: Envelope, b: Envelope) => a.kind === "request" ? sameRequest(a, b) : sameWindowAnswer(a, b);
// HC may update display labels; no other change to the reserved envelope is an acknowledgement.
const identity = (e: Envelope) => ({ ...e, from: { ...e.from, label: undefined }, to: { ...e.to, label: undefined } });
const sameAttempt = (a: Envelope, b: Envelope) => validEnvelope(a) && isDeepStrictEqual(identity(a), identity(b));
const validAddress = (a: Address) => a && [a.machine, a.core, a.terminal].every(s => typeof s === "string");
const validId = (id: unknown): boolean => typeof id === "string" && ID_PATTERN.test(id);
const validTime = (t: unknown) => typeof t === "string" && Number.isFinite(Date.parse(t));
const validEnvelope = (e: Envelope) => e?.v === 1 && validId(e.id) && KINDS.includes(e.kind) && validTime(e.at)
  && typeof e.body === "string" && validAddress(e.from) && validAddress(e.to) && (e.reply_to === null || validId(e.reply_to))
  && (e.task === undefined || typeof e.task === "string") && (e.key === undefined || typeof e.key === "string");

export function validJournalEvent(value: unknown): boolean {
  const e = value as Event;
  // The historical writer emitted exactly {op, env, at, session}; only the envelope carries its id.
  if (e?.op === "deliver" && e.id === undefined) {
    return Object.keys(e).sort().join(",") === "at,env,op,session" && validTime(e.at) && typeof e.session === "string" && validEnvelope(e.env);
  }
  if (e?.op === "reserve-answer") {
    const a = e.attempt;
    if (!validEnvelope(a) || a.reply_to !== null || typeof a.task !== "string" || !/^[^:\s]+:task-\d+$/.test(a.task)
      || typeof a.key !== "string" || !a.key.startsWith(`answer:${a.task}:`) || a.key.length === `answer:${a.task}:`.length
      || ![...address(a.to), ...address(a.from)].every(Boolean)) return false;
    if (a.kind === "request") return a.herdraWindowAnswer === undefined;
    return a.kind === "result" && a.herdraWindowAnswer === true && a.from.machine === a.to.machine
      && a.from.core === a.to.core && a.from.terminal === a.to.terminal && a.state === undefined;
  }
  if (e?.op === "send") return validEnvelope(e.env);
  if (!e || !validId(e.id) || !validTime(e.at)) return false;
  if (e.op === "deliver") return e.env === undefined || (validEnvelope(e.env) && e.env.id === e.id);
  if (e.op === "fail") return typeof e.note === "string";
  return (e.op === "close" || e.op === "reopen") && typeof e.note === "string" && typeof e.by?.machine === "string";
}

/**
 * Exactly the first `size` bytes (the fstat snapshot). Appenders that predate the shared lock do not take it, so the
 * journal may still grow meanwhile; bytes past the snapshot are never read,
 * parsed or counted, so a record that lands later is never evidence either way: a record we did not see can
 * only make a later call refuse, never resend. The snapshot must end on a newline (a crash-partial tail,
 * or a line caught mid-write, fails closed) and the file must not shrink under the read.
 */
function readSnapshot(log: number, size: number): Buffer {
  const bytes = Buffer.alloc(size);
  for (let read = 0; read < size;) {
    const n = readSync(log, bytes, read, size - read, read);
    if (n === 0) throw new Error("inbox journal shrank during read");
    read += n;
  }
  if (size > 0 && bytes[size - 1] !== 0x0a) throw new Error("incomplete inbox journal tail");
  return bytes;
}

// The lock is envelope.ts's withInboxLock, shared with every appendEvent writer. Only code that takes it is
// serialized: an older process that appends without it can still land bytes meanwhile. Do not use the
// ordinary reader's skip-bad-line or writer's tail repair. Our own append is O_APPEND, so it lands after
// anything appended since the snapshot.
function transaction<T>(fn: (events: Event[], append: (event: Event) => void) => T): T {
  return withInboxLock((dir) => {
    const log = openSync(LOG_PATH, "a+");
    try {
      const before = fstatSync(log);
      if (!before.isFile()) throw new Error("inbox journal is not a regular file");
      const lines = new TextDecoder("utf-8", { fatal: true }).decode(readSnapshot(log, before.size)).split("\n");
      lines.pop(); // the snapshot ends on a newline, so the last element is empty
      const events = lines.map((line, i) => {
        const e = JSON.parse(line);
        if (!validJournalEvent(e)) throw new Error(`invalid inbox journal event on line ${i + 1}`);
        return e as Event;
      });
      return fn(events, (event) => {
        const bytes = Buffer.from(`${JSON.stringify(event)}\n`);
        const beforeAppend = fstatSync(log);
        if (writeSync(log, bytes) !== bytes.length) throw new Error("incomplete inbox journal append");
        fsyncSync(log);
        fsyncSync(dir); // the journal itself may be new
        indexAppendedEvent(event as unknown as LogEvent | { op: "reserve-answer" }, beforeAppend, fstatSync(log), bytes.length);
      });
    } finally { closeSync(log); }
  });
}

/** Returns an id only on positive queue/delivery evidence. Never retry a reserved or failed attempt. */
export async function requestAnswer(env: Envelope): Promise<string> {
  const taskPattern = /^[^:\s]+:task-\d+$/;
  if (typeof env.task !== "string" || !taskPattern.test(env.task) || typeof env.key !== "string"
    || !env.key.startsWith(`answer:${env.task}:`) || !env.key.slice(`answer:${env.task}:`.length) || env.reply_to !== null)
    throw new Error("reserved answer needs its exact answer key, task and null reply_to");
  if (env.kind === "result") {
    if (env.herdraWindowAnswer !== true || env.state !== undefined || env.from.machine !== env.to.machine
      || env.from.core !== env.to.core || env.from.terminal !== env.to.terminal) throw new Error("window answer must be a self-recipient result with herdraWindowAnswer and no state");
  } else if (env.kind !== "request" || env.herdraWindowAnswer !== undefined) throw new Error("reserved answer must be an ordinary request or marked window-answer result");
  if ((env.from.core === env.to.core) !== (env.from.machine === env.to.machine)) throw new Error("answer recipient machine and core disagree");
  const existing = transaction((events, append) => {
    const reservations = events.filter((e): e is Reservation => e.op === "reserve-answer" && e.attempt.key === env.key);
    const sends = events.filter((e): e is Extract<Event, { op: "send" }> => e.op === "send" && e.env.key === env.key);
    if (reservations.length > 1 || sends.length > 1) throw new Error(`multiple records for answer key ${env.key}; refusing to resend`);
    const prior = reservations[0]?.attempt ?? sends[0]?.env;
    if (!prior) {
      if (events.some(e => eventId(e) === env.id)) throw new Error(`message id ${env.id} already exists`);
      append({ op: "reserve-answer", attempt: env });
      return undefined;
    }
    const refusal = `answer ${env.key} (${prior.id})`;
    if (!sameReservedMessage(prior, env)) throw new Error(`${refusal} conflicts with the requested body, kind, sender, recipient or marker`);
    const history = events.filter(e => eventId(e) === prior.id);
    for (const e of history) {
      if (e.op === "fail") throw new Error(`${refusal} has a recorded failure; refusing to resend (${e.note})`);
      const other = e.op === "reserve-answer" ? e.attempt : e.op === "send" || e.op === "deliver" ? e.env : undefined;
      if (other && !sameAttempt(other, prior)) throw new Error(`${refusal} has conflicting journal evidence`);
    }
    if (sends[0] && !sameAttempt(sends[0].env, prior)) throw new Error(`${refusal} has a conflicting send`);
    if (prior.from.core === prior.to.core) {
      let queued: string | undefined;
      try { queued = readFileSync(join(inboxDir(inboxKey(prior.to)), `${prior.id}.json`), "utf8"); }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
      if (queued !== undefined) {
        if (!sameAttempt(JSON.parse(queued), prior)) throw new Error(`${refusal} conflicts with the queued envelope`);
        return prior.id;
      }
      if (history.some(e => e.op === "deliver")) return prior.id;
    } else if (reservations.length && sends.length) return prior.id; // acknowledged remote enqueue, not remote delivery
    throw new Error(`${refusal} has no confirmed queue or delivery evidence; refusing to resend`);
  });
  if (existing) return existing;

  // No transport I/O while holding the lock. After reservation a crash or lost response is ambiguous.
  function finish(event: LogEvent) {
    try {
      transaction((events, append) => {
        if (!events.some(e => e.op === "reserve-answer" && sameAttempt(e.attempt, env))) throw new Error("missing reservation");
        append(event);
      });
    } catch (error) {
      throw new Error(`answer ${env.key} (${env.id}): could not record ${event.op}; do not resend (${error})`);
    }
  }
  try { await dropResolvedEnvelope(env); }
  catch (error) {
    const note = error instanceof Error ? error.message : String(error);
    if (error instanceof DropOutcomeError && error.outcome === "unknown") {
      throw new Error(`answer ${env.key} (${env.id}) outcome unknown; do not resend (${note})`);
    }
    finish({ op: "fail", id: env.id, at: new Date().toISOString(), note });
    throw new Error(`answer ${env.key} (${env.id}) was not enqueued; refusing to resend (${note})`);
  }
  finish({ op: "send", env });
  return env.id;
}
