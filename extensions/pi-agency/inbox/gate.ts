import type { ExtensionContext } from "@earendil-works/pi-coding-agent";

/**
 * In-process coordination between notice delivery and compaction (task-399,
 * task-438). In Pi 1.x a message delivered while a compaction runs is either
 * stranded (steer: it lands in the transcript but starts no turn) or races the
 * summary (followUp + triggerTurn), so every owner of a delivery path (the
 * inbox, the Worker handoff scan) must not send while `held`, and each is woken
 * once the compaction ended and the session is idle again. The idle-compaction
 * hook also does not start when the inbox has just started a turn.
 *
 * Holds are named. A compaction hold belongs to the runtime that took it and is
 * dropped by the next `sessionStart()`; a hold a caller names for its own swap
 * (`HANDOFF_HOLD`, taken by pi-herdr's in-place handoff before `ctx.newSession`
 * and released by the replacement runtime once its first message is sent)
 * deliberately survives that session_start, so mail arriving across the swap is
 * delivered by the new runtime instead of racing the first message.
 */
interface Owner {
  context: () => ExtensionContext | undefined;
  scan: () => void;
}

/** The default hold name: a compaction in progress on this runtime. */
const COMPACTION_HOLD = "compaction";
/** The in-place handoff's hold across its own session replacement (pi-herdr). */
export const HANDOFF_HOLD = "handoff";

const owners = new Map<string, Owner>();
const holds = new Set<string>();

export const inboxGate = {
  /** Delivery is held: nothing is sent until every hold is released. */
  get held(): boolean { return holds.size > 0; },
  /** The inbox delivered a message to an idle session and a turn will follow. */
  turnPending: false,
  /**
   * Ask every registered path to scan now, with no timer: a hold that ended without an event of its
   * own (a reload that was refused or found nothing to load) must not leave its message queued.
   */
  rescan(): void {
    if (this.held) return;
    for (const owner of owners.values()) {
      const ctx = owner.context();
      if (ctx?.isIdle()) owner.scan();
    }
  },
  /** Register (or, after a reload, replace) a delivery path to rescan after each release. */
  register(name: string, owner: Owner): void { owners.set(name, owner); },
  hold(reason = COMPACTION_HOLD): void { holds.add(reason); },
  /**
   * A session starts on this process (reload, or an in-place replacement): a compaction hold
   * belonged to the runtime that ended, while a caller's own cross-session hold stays in force.
   */
  sessionStart(): void {
    holds.delete(COMPACTION_HOLD);
    this.turnPending = false;
  },
  /** A runtime ends without a replacement: every hold goes with it, or the next runtime would never deliver. */
  reset(): void {
    holds.clear();
    this.turnPending = false;
  },
  /** Release one hold; every owner rescans once its session is idle (a held-over message must start a turn). */
  release(reason = COMPACTION_HOLD): void {
    holds.delete(reason);
    if (this.held) return;
    for (const owner of owners.values()) {
      const tick = () => {
        const ctx = owner.context();
        if (!ctx || this.held) return;
        if (ctx.isIdle()) owner.scan();
        else setTimeout(tick, 100);
      };
      setTimeout(tick, 0);
    }
  },
};
