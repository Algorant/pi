import type { ExtensionContext, TurnEndEvent } from "@earendil-works/pi-coding-agent";
import { Database } from "bun:sqlite";
import { createHash, randomBytes } from "node:crypto";
import { validateAck } from "./ack.ts";
import { projectTurn, type SkipCode, type UsageEvent } from "./event.ts";

/**
 * Bounded local durable queue plus offline v1 batch building and ack reaction, in one SQLite file (bun:sqlite,
 * rollback journal). Every state change is one `BEGIN IMMEDIATE` transaction. Nothing here opens a socket, and
 * nothing registers with Pi: a caller wires `capture` to `turn_end` and moves bytes itself.
 */

/** Wire caps of the contract (provisional there, confirmed by algOS): items and UTF-8 bytes per batch document. */
export const MAX_BATCH_ITEMS = 500;
export const MAX_BATCH_BYTES = 1024 * 1024;

const APPLICATION_ID = 0x70695578;
const USER_VERSION = 1;
/** SQLite's busy_timeout is a signed 32-bit millisecond count. */
const MAX_LOCK_WAIT_MS = 2 ** 31 - 1;
const TOKEN = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const OPAQUE_ID = /^[A-Za-z0-9._:-]{1,128}$/;

const LOG_CODES = [
  // capture skips (code only, never payload)
  "empty-entry-id", "no-file", "session-id-not-uuid", "not-assistant-entry", "nonfinal", "invalid-stop-reason", "invalid-name", "invalid-usage", "zero-usage", "bad-timestamp",
  // capture outcomes
  "queue-full", "origin-conflict", "capture-error",
  // batch and ack
  "batch-frozen", "source-mismatch", "ack-unknown", "ack-committed", "ack-quarantined", "ack-held", "ack-split", "ack-oversize-hold",
] as const;
type LogCode = (typeof LOG_CODES)[number];

export interface UsageStoreConfig {
  /** Scratch or production path is the caller's; there is no default. */
  dbPath: string;
  /** Strict shared cap on event rows: queued, in a batch, quarantined, oversize-held. Bound into the database at creation; opening it with another value throws. */
  maxEvents: number;
  /** Strict cap on diagnostic rows. At the cap nothing is appended and a suppressed counter grows. No rotation. Bound into the database at creation like maxEvents. */
  maxLogRows: number;
  /** Longest wait (ms, at most 2^31 - 1) for the database lock on any call, the turn path included, then `busy`. A lock wait only, not a deadline on disk I/O. Caller-local: not stored. */
  maxLockWaitMs: number;
}

export type LogOutcome = "written" | "saturated";
export type CaptureResult =
  | { status: "queued"; originEventId: string; log?: undefined }
  | { status: "duplicate"; originEventId: string }
  /** Same origin already stored with a different payload: the original is preserved, the new one is dropped. */
  | { status: "conflict"; originEventId: string; log: LogOutcome }
  | { status: "full"; originEventId: string; log: LogOutcome }
  | { status: "skipped"; code: SkipCode; log: LogOutcome }
  | { status: "busy" }
  | { status: "error" };

export type BuildResult =
  | { kind: "none" }
  | { kind: "invalid-source" }
  | { kind: "busy" }
  | { kind: "held"; batchId: string; code: string }
  | { kind: "source-mismatch"; batchId: string }
  | { kind: "batch"; batchId: string; body: string; bodySha256: string; eventCount: number; resumed: boolean };

export interface AckInput {
  /** Exactly what the caller sent: the batch id and the sha256 hex of the document bytes `buildBatch` returned. */
  attempt: { batchId: string; bodySha256: string };
  /**
   * The ack document read from that exchange. Pass it only when the exchange completed with exactly one ack
   * document and a zero exit. For a non-zero exit, a missing or truncated ack or a transport failure, do not call
   * `applyAck` at all: the module cannot see exit status, so that is the caller's boundary, and an unvalidated
   * ack is `unknown` anyway (queue unchanged; resend the same frozen batch later).
   */
  ack: string;
  /**
   * The caller's attestation that `ack` came from the single request/response exchange that carried exactly this
   * batch id and body. The module compares ids and hash to the open batch but cannot verify the claim from JSON
   * alone. Needed only to let a structurally valid `too-large` with `batchId: null` shrink the selection.
   */
  exchange?: { sameRequest: true; batchId: string; bodySha256: string };
}

export type AckResult =
  | { outcome: "unknown"; reason: string }
  | { outcome: "busy" }
  | { outcome: "committed"; removed: number }
  | { outcome: "quarantined"; originEventIds: string[] }
  | { outcome: "held"; code: string }
  | { outcome: "split"; kept: number; batchId: string }
  | { outcome: "oversize-hold"; originEventId: string };

export interface UsageStats {
  events: number;
  logRows: number;
  logSuppressed: number;
  quarantined: number;
  oversizeHeld: number;
  batch: { batchId: string; state: "open" | "held"; items: number } | null;
  /** In this process only; a lock timeout drops the event and cannot be written to the database. */
  contentionDrops: number;
}

export interface UsageStore {
  capture(event: Pick<TurnEndEvent, "messageEntryId">, ctx: Pick<ExtensionContext, "sessionManager">): CaptureResult;
  buildBatch(input: { source: string }): BuildResult;
  applyAck(input: AckInput): AckResult;
  stats(): UsageStats;
  close(): void;
}

const schema = (maxEvents: number, maxLogRows: number): string => `
CREATE TABLE events(
  origin_id TEXT PRIMARY KEY CHECK(length(origin_id) = 68),
  occurred_at TEXT NOT NULL,
  provider TEXT NOT NULL,
  model TEXT NOT NULL,
  response_model TEXT,
  input INTEGER NOT NULL CHECK(typeof(input) = 'integer' AND input BETWEEN 0 AND 9007199254740991),
  output INTEGER NOT NULL CHECK(typeof(output) = 'integer' AND output BETWEEN 0 AND 9007199254740991),
  cache_read INTEGER NOT NULL CHECK(typeof(cache_read) = 'integer' AND cache_read BETWEEN 0 AND 9007199254740991),
  cache_write INTEGER NOT NULL CHECK(typeof(cache_write) = 'integer' AND cache_write BETWEEN 0 AND 9007199254740991),
  total_tokens INTEGER NOT NULL CHECK(typeof(total_tokens) = 'integer' AND total_tokens BETWEEN 0 AND 9007199254740991),
  reasoning INTEGER CHECK(reasoning IS NULL OR (typeof(reasoning) = 'integer' AND reasoning BETWEEN 0 AND output)),
  cache_write_1h INTEGER CHECK(cache_write_1h IS NULL OR (typeof(cache_write_1h) = 'integer' AND cache_write_1h BETWEEN 0 AND cache_write)),
  outcome TEXT NOT NULL CHECK(outcome IN ('completed', 'error', 'aborted'))
);
CREATE INDEX events_order ON events(occurred_at, origin_id);
CREATE TABLE batch(
  id INTEGER PRIMARY KEY CHECK(id = 1),
  batch_id TEXT NOT NULL,
  source TEXT NOT NULL,
  sent_at TEXT NOT NULL,
  body_sha256 TEXT NOT NULL,
  state TEXT NOT NULL CHECK(state IN ('open', 'held')),
  code TEXT
);
CREATE TABLE batch_items(pos INTEGER PRIMARY KEY, origin_id TEXT NOT NULL UNIQUE);
CREATE TABLE quarantine(origin_id TEXT PRIMARY KEY);
CREATE TABLE oversize_hold(origin_id TEXT PRIMARY KEY);
CREATE TABLE sync_log(
  id INTEGER PRIMARY KEY,
  at TEXT NOT NULL,
  code TEXT NOT NULL CHECK(code IN (${LOG_CODES.map((code) => `'${code}'`).join(", ")})),
  batch_id TEXT,
  source TEXT,
  n INTEGER,
  origin_id TEXT,
  reason TEXT CHECK(reason IS NULL OR length(reason) <= 40)
);
CREATE TABLE meta(
  id INTEGER PRIMARY KEY CHECK(id = 1),
  event_count INTEGER NOT NULL,
  log_count INTEGER NOT NULL,
  log_suppressed INTEGER NOT NULL,
  max_events INTEGER NOT NULL CHECK(max_events > 0),
  max_log_rows INTEGER NOT NULL CHECK(max_log_rows > 0)
);
INSERT INTO meta VALUES(1, 0, 0, 0, ${maxEvents}, ${maxLogRows});
CREATE TRIGGER meta_caps_fixed BEFORE UPDATE OF max_events, max_log_rows ON meta BEGIN SELECT RAISE(ABORT, 'caps are bound at creation'); END;
CREATE TRIGGER events_count_up AFTER INSERT ON events BEGIN UPDATE meta SET event_count = event_count + 1; END;
CREATE TRIGGER events_count_down AFTER DELETE ON events BEGIN UPDATE meta SET event_count = event_count - 1; END;
CREATE TRIGGER events_immutable BEFORE UPDATE ON events BEGIN SELECT RAISE(ABORT, 'event rows are immutable'); END;
CREATE TRIGGER sync_log_count_up AFTER INSERT ON sync_log BEGIN UPDATE meta SET log_count = log_count + 1; END;
CREATE TRIGGER sync_log_immutable BEFORE UPDATE ON sync_log BEGIN SELECT RAISE(ABORT, 'sync log rows are immutable'); END;
CREATE TRIGGER sync_log_no_delete BEFORE DELETE ON sync_log BEGIN SELECT RAISE(ABORT, 'sync log rows are never deleted'); END;
`;

/** Excluded: quarantined and oversize-held events (selection metadata); index order; the batch cap. */
const SELECT_UNSENT = `
SELECT e.* FROM events e INDEXED BY events_order
WHERE NOT EXISTS (SELECT 1 FROM quarantine q WHERE q.origin_id = e.origin_id)
  AND NOT EXISTS (SELECT 1 FROM oversize_hold o WHERE o.origin_id = e.origin_id)
ORDER BY e.occurred_at, e.origin_id LIMIT ?`;

const isBusy = (error: unknown): boolean => {
  const e = error as { code?: unknown; errno?: unknown; message?: unknown } | null;
  return e?.code === "SQLITE_BUSY" || e?.errno === 5 || /database is locked|SQLITE_BUSY/i.test(String(e?.message ?? ""));
};
const isPositiveInteger = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value > 0;
const sha256 = (text: string): string => createHash("sha256").update(text).digest("hex");
const opaque = (value: unknown): string | null => (typeof value === "string" && OPAQUE_ID.test(value) ? value : null);

type Row = Record<string, any>;

function rowToEvent(r: Row): UsageEvent {
  const subsets: { reasoning?: number; cacheWrite1h?: number } = {};
  if (r.reasoning !== null) subsets.reasoning = r.reasoning;
  if (r.cache_write_1h !== null) subsets.cacheWrite1h = r.cache_write_1h;
  return {
    originEventId: r.origin_id,
    occurredAt: r.occurred_at,
    provider: r.provider,
    model: r.model,
    ...(r.response_model !== null ? { responseModel: r.response_model } : {}),
    usage: { input: r.input, output: r.output, cacheRead: r.cache_read, cacheWrite: r.cache_write, totalTokens: r.total_tokens },
    ...(Object.keys(subsets).length > 0 ? { subsets } : {}),
    route: { state: "unknown" },
    outcome: r.outcome,
  };
}

const envelope = (batchId: string, source: string, sentAt: string) => ({
  head: `{"v":1,"kind":"usage-batch","batchId":${JSON.stringify(batchId)},"source":${JSON.stringify(source)},"sentAt":${JSON.stringify(sentAt)},"events":[`,
  tail: `],"accountObservations":[]}`,
});

export function createUsageStore(config: UsageStoreConfig): UsageStore {
  if (!config || typeof config.dbPath !== "string" || config.dbPath.length === 0) throw new Error("usage store: dbPath is required");
  for (const key of ["maxEvents", "maxLogRows", "maxLockWaitMs"] as const) {
    if (!isPositiveInteger(config[key])) throw new Error(`usage store: ${key} must be a finite positive integer`);
  }
  if (config.maxLockWaitMs > MAX_LOCK_WAIT_MS) throw new Error(`usage store: maxLockWaitMs must be at most ${MAX_LOCK_WAIT_MS}`);
  const { maxEvents, maxLogRows, maxLockWaitMs } = config;
  const db = new Database(config.dbPath, { create: true, strict: true });
  let contentionDrops = 0;

  /** One write transaction. A failed BEGIN (lock wait over) throws before anything changed. */
  const immediate = <T>(work: () => T): T => {
    db.exec("BEGIN IMMEDIATE");
    try {
      const result = work();
      db.exec("COMMIT");
      return result;
    } catch (error) {
      try { db.exec("ROLLBACK"); } catch { /* transaction already closed by SQLite */ }
      throw error;
    }
  };

  try {
    db.exec(`PRAGMA busy_timeout = ${maxLockWaitMs}`);
    if ((db.query("PRAGMA busy_timeout").get() as Row).timeout !== maxLockWaitMs) throw new Error("usage store: SQLite did not accept maxLockWaitMs");
    db.exec("PRAGMA synchronous = FULL");
    immediate(() => {
      const appId = (db.query("PRAGMA application_id").get() as Row).application_id;
      const version = (db.query("PRAGMA user_version").get() as Row).user_version;
      if (appId === 0 && version === 0) {
        if ((db.query("SELECT count(*) AS n FROM sqlite_master").get() as Row).n !== 0) throw new Error("usage store: refusing to initialize a non-empty foreign database");
        db.exec(schema(maxEvents, maxLogRows));
        db.exec(`PRAGMA application_id = ${APPLICATION_ID}`);
        db.exec(`PRAGMA user_version = ${USER_VERSION}`);
      } else if (appId !== APPLICATION_ID || version !== USER_VERSION) {
        throw new Error("usage store: database is not a usage store of this version");
      }
      const bound = db.query("SELECT max_events, max_log_rows FROM meta").get() as Row;
      if (bound.max_events !== maxEvents || bound.max_log_rows !== maxLogRows) throw new Error(`usage store: caps differ from those bound at creation (maxEvents ${bound.max_events}, maxLogRows ${bound.max_log_rows})`);
    });
    if (String((db.query("PRAGMA journal_mode").get() as Row).journal_mode).toLowerCase() !== "delete") throw new Error("usage store: journal mode must be DELETE");
  } catch (error) {
    db.close();
    throw error;
  }

  /** Append a diagnostic inside the caller's transaction, or only count the refusal when the log is full. */
  const log = (code: LogCode, fields: { batchId?: string | null; source?: string; n?: number; originId?: string; reason?: string } = {}): LogOutcome => {
    if ((db.query("SELECT log_count FROM meta").get() as Row).log_count >= maxLogRows) {
      db.query("UPDATE meta SET log_suppressed = log_suppressed + 1").run();
      return "saturated";
    }
    db.query("INSERT INTO sync_log(at, code, batch_id, source, n, origin_id, reason) VALUES (?, ?, ?, ?, ?, ?, ?)").run(
      new Date().toISOString(), code, fields.batchId ?? null, fields.source ?? null, fields.n ?? null, fields.originId ?? null, fields.reason ?? null,
    );
    return "written";
  };

  const insertEvent = (event: UsageEvent): void => {
    db.query("INSERT INTO events VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)").run(
      event.originEventId, event.occurredAt, event.provider, event.model, event.responseModel ?? null,
      event.usage.input, event.usage.output, event.usage.cacheRead, event.usage.cacheWrite, event.usage.totalTokens,
      event.subsets?.reasoning ?? null, event.subsets?.cacheWrite1h ?? null, event.outcome,
    );
  };

  const capture: UsageStore["capture"] = (event, ctx) => {
    try {
      const projection = projectTurn(event, ctx.sessionManager);
      if (!projection.ok) {
        const logged = immediate(() => log(projection.code, { originId: projection.originId }));
        return { status: "skipped", code: projection.code, log: logged };
      }
      const incoming = projection.event;
      return immediate((): CaptureResult => {
        const existing = db.query("SELECT * FROM events WHERE origin_id = ?").get(incoming.originEventId) as Row | null;
        if (existing) {
          if (JSON.stringify(rowToEvent(existing)) === JSON.stringify(incoming)) return { status: "duplicate", originEventId: incoming.originEventId };
          return { status: "conflict", originEventId: incoming.originEventId, log: log("origin-conflict", { originId: incoming.originEventId }) };
        }
        if ((db.query("SELECT event_count FROM meta").get() as Row).event_count >= maxEvents) {
          return { status: "full", originEventId: incoming.originEventId, log: log("queue-full", { originId: incoming.originEventId }) };
        }
        insertEvent(incoming);
        return { status: "queued", originEventId: incoming.originEventId };
      });
    } catch (error) {
      if (isBusy(error)) {
        contentionDrops++;
        return { status: "busy" };
      }
      try { immediate(() => log("capture-error")); } catch { /* the turn continues either way */ }
      return { status: "error" };
    }
  };

  interface Loaded { row: Row; rows: Row[]; originIds: string[]; body: string; bodySha256: string }

  /** The one frozen batch, rebuilt from immutable rows; its document must hash to what was frozen. */
  const loadBatch = (): Loaded | null => {
    const row = db.query("SELECT * FROM batch WHERE id = 1").get() as Row | null;
    if (!row) return null;
    const rows = db.query("SELECT e.* FROM batch_items b JOIN events e ON e.origin_id = b.origin_id ORDER BY b.pos").all() as Row[];
    const count = (db.query("SELECT count(*) AS n FROM batch_items").get() as Row).n;
    const { head, tail } = envelope(row.batch_id, row.source, row.sent_at);
    const body = head + rows.map((r) => JSON.stringify(rowToEvent(r))).join(",") + tail;
    const bodySha256 = sha256(body);
    if (rows.length !== count || rows.length === 0 || bodySha256 !== row.body_sha256) throw new Error("usage store: frozen batch does not match its stored hash");
    return { row, rows, originIds: rows.map((r) => r.origin_id), body, bodySha256 };
  };

  const buildBatch: UsageStore["buildBatch"] = ({ source }) => {
    if (typeof source !== "string" || !TOKEN.test(source)) return { kind: "invalid-source" };
    try {
      return immediate((): BuildResult => {
        const open = loadBatch();
        if (open) {
          const batchId: string = open.row.batch_id;
          if (open.row.state === "held") return { kind: "held", batchId, code: open.row.code };
          if (open.row.source !== source) {
            log("source-mismatch", { batchId, n: open.rows.length });
            return { kind: "source-mismatch", batchId };
          }
          return { kind: "batch", batchId, body: open.body, bodySha256: open.bodySha256, eventCount: open.rows.length, resumed: true };
        }
        const batchId = "b-" + randomBytes(16).toString("hex");
        const sentAt = new Date().toISOString();
        const { head, tail } = envelope(batchId, source, sentAt);
        const candidates = db.query(SELECT_UNSENT).all(MAX_BATCH_ITEMS) as Row[];
        if (candidates.length === 0) return { kind: "none" };
        const picked = candidates.map((candidate) => JSON.stringify(rowToEvent(candidate)));
        const body = head + picked.join(",") + tail;
        // Schema-valid events are at most ~2 KB, so 500 of them stay under the byte cap; a breach means the event bounds changed.
        if (Buffer.byteLength(body) > MAX_BATCH_BYTES) throw new Error("usage store: batch document exceeds the byte cap");
        const bodySha256 = sha256(body);
        db.query("INSERT INTO batch(id, batch_id, source, sent_at, body_sha256, state, code) VALUES (1, ?, ?, ?, ?, 'open', NULL)").run(batchId, source, sentAt, bodySha256);
        const item = db.query("INSERT INTO batch_items(pos, origin_id) VALUES (?, ?)");
        picked.forEach((_, pos) => item.run(pos, candidates[pos].origin_id));
        log("batch-frozen", { batchId, source, n: picked.length });
        return { kind: "batch", batchId, body, bodySha256, eventCount: picked.length, resumed: false };
      });
    } catch (error) {
      if (isBusy(error)) return { kind: "busy" };
      throw error;
    }
  };

  /** Too-large: split the frozen selection (metadata only), or hold a singleton. Event rows are never touched. */
  const shrink = (open: Loaded): AckResult => {
    const batchId: string = open.row.batch_id;
    const n = open.rows.length;
    if (n === 1) {
      const originEventId = open.originIds[0];
      db.query("INSERT INTO oversize_hold(origin_id) VALUES (?)").run(originEventId);
      db.query("DELETE FROM batch_items").run();
      db.query("DELETE FROM batch").run();
      log("ack-oversize-hold", { batchId, originId: originEventId, n: 1 });
      return { outcome: "oversize-hold", originEventId };
    }
    const kept = Math.ceil(n / 2);
    const nextId = "b-" + randomBytes(16).toString("hex");
    const sentAt = new Date().toISOString();
    const { head, tail } = envelope(nextId, open.row.source, sentAt);
    const body = head + open.rows.slice(0, kept).map((r) => JSON.stringify(rowToEvent(r))).join(",") + tail;
    db.query("DELETE FROM batch_items WHERE pos >= ?").run(kept);
    db.query("UPDATE batch SET batch_id = ?, sent_at = ?, body_sha256 = ? WHERE id = 1").run(nextId, sentAt, sha256(body));
    log("ack-split", { batchId, n: kept });
    return { outcome: "split", kept, batchId: nextId };
  };

  const applyAck: UsageStore["applyAck"] = (input) => {
    try {
      return immediate((): AckResult => {
        const attemptId = opaque(input?.attempt?.batchId);
        if (!input || typeof input !== "object") throw new Error("usage store: applyAck needs an input object");
        const rejected = (reason: string): AckResult => {
          log("ack-unknown", { batchId: attemptId, reason });
          return { outcome: "unknown", reason };
        };
        const open = loadBatch();
        if (!open) return rejected("no-open-batch");
        if (typeof input.attempt?.batchId !== "string" || typeof input.attempt.bodySha256 !== "string" || input.attempt.batchId !== open.row.batch_id || input.attempt.bodySha256 !== open.bodySha256) return rejected("stale-attempt");
        if (open.row.state === "held") return rejected("batch-held");
        const batchId: string = open.row.batch_id;
        const verdict = validateAck(input.ack, { batchId, originIds: open.originIds });
        switch (verdict.kind) {
          case "unknown":
            return rejected(verdict.reason);
          case "committed": {
            db.query("DELETE FROM events WHERE origin_id IN (SELECT origin_id FROM batch_items)").run();
            db.query("DELETE FROM batch_items").run();
            db.query("DELETE FROM batch").run();
            log("ack-committed", { batchId, n: open.rows.length });
            return { outcome: "committed", removed: open.rows.length };
          }
          case "indexed": {
            const ids = verdict.indexes.map((index) => open.originIds[index]);
            const quarantine = db.query("INSERT INTO quarantine(origin_id) VALUES (?)");
            for (const id of ids) quarantine.run(id);
            db.query("DELETE FROM batch_items").run();
            db.query("DELETE FROM batch").run();
            for (const id of ids) log("ack-quarantined", { batchId, originId: id, reason: verdict.code });
            return { outcome: "quarantined", originEventIds: ids };
          }
          case "batch-level": {
            db.query("UPDATE batch SET state = 'held', code = ? WHERE id = 1").run(verdict.code);
            log("ack-held", { batchId, source: open.row.source, n: open.rows.length, reason: verdict.code });
            return { outcome: "held", code: verdict.code };
          }
          case "too-large": {
            if (verdict.batchId === null) {
              const evidence = input.exchange;
              const bound = evidence?.sameRequest === true && evidence.batchId === batchId && evidence.bodySha256 === open.bodySha256;
              if (!bound) return rejected("null-id-without-exchange");
            }
            return shrink(open);
          }
        }
      });
    } catch (error) {
      if (isBusy(error)) return { outcome: "busy" };
      throw error;
    }
  };

  const stats: UsageStore["stats"] = () => {
    const meta = db.query("SELECT * FROM meta").get() as Row;
    const batch = db.query("SELECT b.batch_id, b.state, (SELECT count(*) FROM batch_items) AS items FROM batch b").get() as Row | null;
    return {
      events: meta.event_count,
      logRows: meta.log_count,
      logSuppressed: meta.log_suppressed,
      quarantined: (db.query("SELECT count(*) AS n FROM quarantine").get() as Row).n,
      oversizeHeld: (db.query("SELECT count(*) AS n FROM oversize_hold").get() as Row).n,
      batch: batch ? { batchId: batch.batch_id, state: batch.state, items: batch.items } : null,
      contentionDrops,
    };
  };

  return { capture, buildBatch, applyAck, stats, close: () => db.close() };
}
