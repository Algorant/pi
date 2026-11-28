import type { ExtensionContext, TurnEndEvent } from "@earendil-works/pi-coding-agent";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";

/** Usage store contract v1 (algOS docs/usage-store-contract.md at 71043a2): one finalized-turn usage event. */
export interface UsageEvent {
  originEventId: string;
  occurredAt: string;
  provider: string;
  model: string;
  responseModel?: string;
  usage: { input: number; output: number; cacheRead: number; cacheWrite: number; totalTokens: number };
  subsets?: { reasoning?: number; cacheWrite1h?: number };
  route: { state: "unknown" };
  outcome: "completed" | "error" | "aborted";
}

export type SkipCode =
  | "empty-entry-id"
  | "no-file"
  | "session-id-not-uuid"
  | "not-assistant-entry"
  | "nonfinal"
  | "invalid-stop-reason"
  | "invalid-name"
  | "invalid-usage"
  | "zero-usage"
  | "bad-timestamp";

export type Projection = { ok: true; event: UsageEvent } | { ok: false; code: SkipCode; originId?: string };

type Turn = Pick<TurnEndEvent, "messageEntryId">;
type SessionView = Pick<ExtensionContext["sessionManager"], "getEntry" | "getHeader" | "getSessionFile" | "getSessionId">;

export const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
export const TIMESTAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
export const ORIGIN_ID = /^pi1\.[0-9a-f]{64}$/;
const COUNT_MAX = Number.MAX_SAFE_INTEGER;

/** Exact canonical contract Timestamp: the ISO form round-trips unchanged, so impossible dates (Feb 30) and offsets fail. */
export const isCanonicalTimestamp = (value: unknown): value is string =>
  typeof value === "string" && TIMESTAMP.test(value) && !Number.isNaN(Date.parse(value)) && new Date(value).toISOString() === value;

const isCount = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value >= 0 && value <= COUNT_MAX;

/** Contract `Name`: 1-128 code points, no control characters, well formed (never truncated). */
export function isName(value: unknown): value is string {
  if (typeof value !== "string" || !value.isWellFormed() || /\p{Cc}/u.test(value)) return false;
  const length = [...value].length;
  return length >= 1 && length <= 128;
}

export function originEventId(sessionUuid: string, entryId: string): string {
  return "pi1." + createHash("sha256").update(sessionUuid + "\n" + entryId).digest("hex");
}

/**
 * Project the exact persisted assistant entry named by `turn_end.messageEntryId` to a v1 event, or say why not.
 * Reads the session manager only; never the event's in-memory message, never a session file, never history.
 */
export function projectTurn(event: Turn, session: SessionView): Projection {
  const entryId = event.messageEntryId;
  if (typeof entryId !== "string" || entryId.length === 0) return { ok: false, code: "empty-entry-id" };
  const file = session.getSessionFile();
  if (typeof file !== "string" || file.length === 0 || !existsSync(file)) return { ok: false, code: "no-file" };
  const header = session.getHeader();
  const sessionId = header?.id;
  if (typeof sessionId !== "string" || !UUID.test(sessionId) || session.getSessionId() !== sessionId) return { ok: false, code: "session-id-not-uuid" };
  const originId = originEventId(sessionId, entryId);
  const skip = (code: SkipCode): Projection => ({ ok: false, code, originId });

  const entry = session.getEntry(entryId);
  if (!entry || entry.id !== entryId || entry.type !== "message" || entry.message.role !== "assistant") return skip("not-assistant-entry");
  const message = entry.message;
  const stopReason: unknown = message.stopReason;
  if (typeof stopReason !== "string" || stopReason.length === 0) return skip("invalid-stop-reason");
  if (stopReason === "pending" || stopReason === "deferred") return skip("nonfinal");
  if (!isName(message.provider) || !isName(message.model)) return skip("invalid-name");
  const responseModel: unknown = message.responseModel;
  // Omitted only when absent; anything present (an empty string included) must be a valid Name, never normalized or truncated.
  const hasResponseModel = responseModel !== undefined;
  if (hasResponseModel && !isName(responseModel)) return skip("invalid-name");

  const usage = message.usage;
  if (!usage || typeof usage !== "object") return skip("invalid-usage");
  const { input, output, cacheRead, cacheWrite, totalTokens } = usage;
  if (![input, output, cacheRead, cacheWrite, totalTokens].every(isCount)) return skip("invalid-usage");
  const { reasoning, cacheWrite1h } = usage;
  if (reasoning !== undefined && (!isCount(reasoning) || reasoning > output)) return skip("invalid-usage");
  if (cacheWrite1h !== undefined && (!isCount(cacheWrite1h) || cacheWrite1h > cacheWrite)) return skip("invalid-usage");
  if (input === 0 && output === 0 && cacheRead === 0 && cacheWrite === 0 && totalTokens === 0) return skip("zero-usage");

  const stamp: unknown = entry.timestamp;
  if (!isCanonicalTimestamp(stamp)) return skip("bad-timestamp");

  const subsets: { reasoning?: number; cacheWrite1h?: number } = {};
  if (reasoning !== undefined) subsets.reasoning = reasoning;
  if (cacheWrite1h !== undefined) subsets.cacheWrite1h = cacheWrite1h;
  return {
    ok: true,
    event: {
      originEventId: originId,
      occurredAt: stamp,
      provider: message.provider,
      model: message.model,
      ...(hasResponseModel ? { responseModel: responseModel as string } : {}),
      usage: { input, output, cacheRead, cacheWrite, totalTokens },
      ...(Object.keys(subsets).length > 0 ? { subsets } : {}),
      route: { state: "unknown" },
      outcome: stopReason === "error" ? "error" : stopReason === "aborted" ? "aborted" : "completed",
    },
  };
}
