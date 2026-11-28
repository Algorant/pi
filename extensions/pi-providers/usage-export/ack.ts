import { isCanonicalTimestamp } from "./event.ts";

/**
 * Strict v1 ack validation, offline. A response is an outcome only if every check passes; anything else is
 * `unknown` and the caller changes nothing. This module never mutates anything.
 */
export type AckVerdict =
  | { kind: "unknown"; reason: string }
  | { kind: "committed" }
  /** Valid correlated indexed invalid/conflict: quarantine exactly these in-batch indexes. */
  | { kind: "indexed"; code: "invalid" | "conflict"; indexes: number[] }
  /** Valid correlated batch-level rejection (malformed, unsupported-version, invalid with problemCount 0): hold intact. */
  | { kind: "batch-level"; code: "malformed" | "unsupported-version" | "invalid" }
  /** Structurally valid too-large. `batchId` is the ack's own id: the batch id (correlated) or null. */
  | { kind: "too-large"; batchId: string | null };

const OPAQUE_ID = /^[A-Za-z0-9._:-]{1,128}$/;
const CODES = ["conflict", "invalid", "too-large", "unsupported-version", "malformed"];
const PROBLEM_CODES = { conflict: ["payload-differs"], invalid: ["field-invalid", "field-unknown", "field-missing", "id-invalid"] } as const;
const NULL_ID_CODES = ["malformed", "invalid", "unsupported-version", "too-large"];

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const isCount = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
const exactKeys = (value: Record<string, unknown>, keys: string[]): boolean => {
  const actual = Object.keys(value);
  return actual.length === keys.length && keys.every((key) => Object.hasOwn(value, key));
};
const unknown = (reason: string): AckVerdict => ({ kind: "unknown", reason });

/** `batch` describes the attempt as the caller sent it: its id and the origin ids by position. */
export function validateAck(text: string, batch: { batchId: string; originIds: string[] }): AckVerdict {
  if (typeof text !== "string") return unknown("not-text");
  let doc: unknown;
  try { doc = JSON.parse(text); } catch { return unknown("not-json"); }
  if (!isObject(doc)) return unknown("not-object");
  if (doc.v !== 1 || doc.kind !== "usage-ack") return unknown("not-v1-ack");
  const id = doc.batchId;
  if (id !== null && (typeof id !== "string" || !OPAQUE_ID.test(id))) return unknown("batch-id-invalid");
  const sent = batch.originIds.length;

  if (doc.status === "committed") {
    if (!exactKeys(doc, ["v", "kind", "batchId", "status", "committedAt", "events", "accountObservations"])) return unknown("field-set");
    if (id !== batch.batchId) return unknown("batch-id-mismatch");
    if (!isCanonicalTimestamp(doc.committedAt)) return unknown("committed-at-invalid");
    const { events, accountObservations } = doc;
    if (!isObject(events) || !exactKeys(events, ["accepted", "duplicate"]) || !isCount(events.accepted) || !isCount(events.duplicate)) return unknown("event-counts-invalid");
    if (!isObject(accountObservations) || !exactKeys(accountObservations, ["accepted", "duplicate"]) || !isCount(accountObservations.accepted) || !isCount(accountObservations.duplicate)) return unknown("observation-counts-invalid");
    if (events.accepted + events.duplicate !== sent) return unknown("event-counts-mismatch");
    if (accountObservations.accepted + accountObservations.duplicate !== 0) return unknown("observation-counts-mismatch");
    return { kind: "committed" };
  }

  if (doc.status !== "rejected") return unknown("status-invalid");
  if (!exactKeys(doc, ["v", "kind", "batchId", "status", "code", "problemCount", "problems"])) return unknown("field-set");
  const code = doc.code;
  if (typeof code !== "string" || !CODES.includes(code)) return unknown("code-unknown");
  const { problemCount, problems } = doc;
  if (!isCount(problemCount) || !Array.isArray(problems)) return unknown("problem-count-invalid");
  // Only events are sent, so no more than `sent` problems can exist, and the list is exactly the first min(problemCount, 20).
  if (problemCount > sent) return unknown("problem-count-exceeds-batch");
  if (problems.length !== Math.min(problemCount, 20)) return unknown("problem-list-length");
  if (id === null && !NULL_ID_CODES.includes(code)) return unknown("null-id-not-allowed");
  if (id !== null && id !== batch.batchId) return unknown("batch-id-mismatch");

  if (code === "too-large") {
    if (problemCount !== 0 || problems.length !== 0) return unknown("too-large-has-problems");
    return { kind: "too-large", batchId: id };
  }
  // Every other rejection is attributable only on this attempt's own id; a null id carries no attribution.
  if (id === null) return unknown("uncorrelated");

  if (problemCount === 0) {
    if (code === "conflict") return unknown("conflict-without-problems");
    return { kind: "batch-level", code: code as "malformed" | "unsupported-version" | "invalid" };
  }
  if (code !== "invalid" && code !== "conflict") return unknown("problems-on-batch-level-code");
  if (problems.length === 0) return unknown("problems-empty");
  const allowed: readonly string[] = PROBLEM_CODES[code];
  const indexes: number[] = [];
  for (const problem of problems) {
    if (!isObject(problem)) return unknown("problem-shape");
    const keys = Object.keys(problem);
    if (!["kind", "index", "code"].every((key) => keys.includes(key)) || keys.some((key) => !["kind", "index", "code", "id"].includes(key))) return unknown("problem-field-set");
    if (problem.kind !== "event") return unknown("problem-kind");
    const index = problem.index;
    if (!isCount(index) || index >= sent) return unknown("problem-index");
    if (indexes.length > 0 && index <= indexes[indexes.length - 1]) return unknown("problem-order");
    if (typeof problem.code !== "string" || !allowed.includes(problem.code)) return unknown("problem-code");
    if (Object.hasOwn(problem, "id")) {
      if (problem.code === "id-invalid") return unknown("problem-id-on-id-invalid");
      if (problem.id !== batch.originIds[index]) return unknown("problem-id-mismatch");
    }
    indexes.push(index);
  }
  return { kind: "indexed", code, indexes };
}
