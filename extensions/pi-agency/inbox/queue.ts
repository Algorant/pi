import { existsSync, readFileSync, renameSync, unlinkSync } from "node:fs";
import { isDeepStrictEqual } from "node:util";
import { inboxKey, withInboxLock, type Envelope } from "./envelope.ts";

export type InboxClaim = { path: string; claim: string; env: Envelope };
export type QueueCandidate = { path: string; env: Envelope };

function readQueueEnvelope(path: string, key: string): Envelope {
  const env = JSON.parse(readFileSync(path, "utf8"));
  if (env.v !== 1 || inboxKey(env.to) !== key) throw new Error("Unsupported or misaddressed inbox envelope.");
  return env;
}

/** Claim a ready set as atomic renames under one short shared-lock acquisition. */
export function claimInboxBatch(candidates: QueueCandidate[], key: string): InboxClaim[] | undefined {
  return withInboxLock(() => {
    const items: InboxClaim[] = [];
    for (const candidate of candidates) {
      if (!existsSync(candidate.path)) return undefined;
      const env = readQueueEnvelope(candidate.path, key);
      if (!isDeepStrictEqual(env, candidate.env)) return undefined;
      const claim = `${candidate.path}.claim`;
      if (existsSync(claim)) throw new Error(`unresolved inbox claim already exists: ${claim}`);
      items.push({ path: candidate.path, claim, env });
    }
    const renamed: InboxClaim[] = [];
    try {
      for (const item of items) { renameSync(item.path, item.claim); renamed.push(item); }
    } catch (error) {
      const rollbackErrors: string[] = [];
      for (const item of renamed.reverse()) {
        try {
          if (existsSync(item.path)) throw new Error(`queue path already exists: ${item.path}`);
          renameSync(item.claim, item.path);
        } catch (rollbackError) { rollbackErrors.push(`${item.claim}: ${rollbackError}`); }
      }
      if (rollbackErrors.length) throw new Error(`claim batch failed and rollback is incomplete; outcome unknown, do not resend: ${rollbackErrors.join("; ")}`);
      throw error;
    }
    return items;
  });
}

/** Return known-unsubmitted work as a batch; no callback or handoff has run on this path. */
export function returnInboxClaims(items: InboxClaim[]): void {
  withInboxLock(() => {
    if (items.some((item) => existsSync(item.path))) throw new Error("queue destination already exists; claims retained");
    const returned: InboxClaim[] = [];
    try {
      for (const item of items) { renameSync(item.claim, item.path); returned.push(item); }
    } catch (error) {
      const rollbackErrors: string[] = [];
      for (const item of returned.reverse()) {
        try { renameSync(item.path, item.claim); }
        catch (rollbackError) { rollbackErrors.push(`${item.path}: ${rollbackError}`); }
      }
      if (rollbackErrors.length) throw new Error(`claim return failed and rollback is incomplete; outcome unknown: ${rollbackErrors.join("; ")}`);
      throw error;
    }
  });
}

/** Remove a claim only after its delivery/consume journal append succeeded. */
export function removeInboxClaim(item: InboxClaim): void {
  withInboxLock(() => { if (existsSync(item.claim)) unlinkSync(item.claim); });
}
