import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { existsSync, mkdirSync, readdirSync, readFileSync, unlinkSync, watch, writeFileSync, type FSWatcher } from "node:fs";
import { basename, join } from "node:path";
import { dropToolSummary } from "../../lib/tool-summary.ts";
import { createAgentSendRenderer, renderAgentMessage } from "../../pi-ui/tool-ui/custom-tools/agent-inbox";
import { NSTAR_INBOX } from "../nstar-note.ts";
import { inboxGate } from "./gate.ts";
import { deliveryHint, sendAgentMessage, statusText, targetStatus, type SendParams } from "./send.ts";
import { InboxOverlay, type InboxRow } from "../../pi-ui/tool-ui/custom-tools/inbox-overlay";
import { addressText, ageText, closeMessage, HEADLINE_MAX, ID_PATTERN, INBOX_ROOT, inboxDir, inboxKey, inboxPausePath, KINDS, localMachine, messages, openMessages, readEvents, recordDelivery, withInboxLock, type Endpoint, type Envelope, type MessageView } from "./envelope.ts";
import { hcMachines, type HcMachine } from "../../pi-herdr/core.ts";
import { hcAddress, peerName, peerText } from "../../../scripts/whois.ts";
import { threadOf } from "./retention.ts";
import { claimInboxBatch, removeInboxClaim, returnInboxClaims, type InboxClaim, type QueueCandidate } from "./queue.ts";
import { armWake, registerWakeHook } from "./wake.ts";

/**
 * Agent inbox: one folder per native HC terminal, created by the first message queued for it. Senders drop a small JSON file via
 * temp file + rename; the Pi session in that terminal watches its folder, delivers
 * each file with pi.sendMessage as a labelled agent message (never through the
 * composer), then deletes it. Leftovers are delivered on session_start.
 */
const MESSAGE_TYPE = "pi-agent-message";
/** The most queued messages one turn may carry (task-902); the rest wait for the next settle. */
const BATCH_MAX = 10;

/** Preserve malformed/misaddressed files for inspection rather than delivering them. */
function readEnvelope(path: string, key: string): Envelope {
  const env = JSON.parse(readFileSync(path, "utf8"));
  if (env.v !== 1 || inboxKey(env.to) !== key) throw new Error("Unsupported or misaddressed inbox envelope.");
  return env;
}

/** The names in a terminal's inbox folder; the folder exists only once something was queued, so a missing one is empty. */
function inboxNames(dir: string): string[] {
  try { return readdirSync(dir); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return []; throw error; }
}

/** A sender in another hc core, and this core's native route back to it (by permanent core id). */
const foreignCore = (env: Envelope) => env.from.core !== env.to.core;
type Routes = HcMachine[] | Error;
/** Unresolved claims are visible for reconciliation after restart and are never deleted by id alone. */
function reconcileClaims(dir: string): void {
  for (const name of inboxNames(dir).filter((entry) => entry.endsWith(".json.claim"))) {
    console.error(`[pi-agent-inbox] Outcome unknown; do not resend; inbox claim requires reconciliation: ${join(dir, name)}`);
  }
}

/** The model-facing header: id, reply, kind, sender (label@machine when remote), its address and context. */
function header(env: Envelope, routes?: Routes): string {
  const sender = peerName(env.from, env.to.machine);
  const context = env.from.context === undefined ? "" : `, context ${env.from.context}%`;
  const reply = env.reply_to ? ` ↩ ${env.reply_to}` : "";
  const machine = env.from.machine === env.to.machine ? "" : ` on ${env.from.machine}`;
  // Only requests and blocked messages invite an answer; a hint on results would invite ping-pong.
  let answer = "";
  if (env.kind !== "result" && foreignCore(env)) {
    const route = routes instanceof Error ? undefined : routes?.find((m) => m.id === env.from.core);
    answer = route ? `; answer with agent_send terminal=${route.name}/${env.from.terminal} reply_to=${env.id}`
      : `; it cannot be answered from here: ${routes instanceof Error ? `hc machine ls failed (${routes.message})` : `no machine in hc machine ls has its core ${env.from.core}`}`;
  } else if (env.kind !== "result") {
    answer = `; answer with agent_send terminal=${env.from.terminal} reply_to=${env.id}`;
  }
  const taskState = env.task || env.state ? ` [${[env.task, env.state, env.checkAt && `check ${env.checkAt}`].filter(Boolean).join(" · ")}]` : "";
  return `[Agent message ${env.id}${reply} · ${env.kind} from ${sender} (${addressText(env.from)}${machine}${context}); not from Algorant${answer}]${taskState}`;
}

/** Typed-control callback: null explicitly consumes; undefined continues the same envelope once; throw leaves an unresolved claim. */
export type InboxTransform = (env: Envelope, ctx: ExtensionContext) => Promise<undefined | null>;

/**
 * Decide, before an envelope is claimed from its folder, that this runtime must not deliver it yet
 * (a reload has to land first): `true` leaves the file exactly where it is — never unlinked,
 * delivered or recorded — and a later scan delivers it on the code that is loaded then.
 */
export type InboxKeep = (env: Envelope, ctx: ExtensionContext) => boolean;

export default function piAgentInbox(pi: ExtensionAPI, transform?: InboxTransform, keep?: InboxKeep): void {
  let ctx: ExtensionContext | undefined;
  let endpoint: Endpoint | undefined;
  let watcher: FSWatcher | undefined;
  let lifecycle = 0;
  let turnStartEpoch = 0;
  let live = false;
  let detachCompactionAbort: (() => void) | undefined;

  function releaseCompaction(): void {
    detachCompactionAbort?.();
    detachCompactionAbort = undefined;
    inboxGate.release();
  }

  pi.registerMessageRenderer(MESSAGE_TYPE, (message, options, theme) => renderAgentMessage(message as any, options, theme));
  registerWakeHook(pi);

  async function deliverPending(): Promise<void> {
    // Held during any compaction (see gate.ts); files stay until the release rescan.
    const scanCtx = ctx;
    const scanLifecycle = lifecycle;
    const current = () => live && lifecycle === scanLifecycle && ctx === scanCtx;
    if (!scanCtx || !endpoint || inboxGate.held || !live) return;
    const touchContext = (): boolean => {
      if (!current()) return false;
      try {
        scanCtx.isIdle();
        return true;
      } catch (error) {
        if (!(error instanceof Error) || !error.message.startsWith("This extension ctx is stale after session replacement or reload.")) throw error;
        if (lifecycle === scanLifecycle && ctx === scanCtx) {
          live = false;
          watcher?.close(); watcher = undefined;
        }
        return false;
      }
    };
    const key = inboxKey(endpoint);
    const dir = inboxDir(key);
    const paused = existsSync(inboxPausePath(endpoint));
    scanCtx.ui.setStatus("pi-agency-inbox", paused ? "inbox paused" : undefined);
    if (paused) return;
    const pending: Array<{ path: string; env: Envelope }> = [];
    for (const name of inboxNames(dir).filter((n) => n.endsWith(".json"))) {
      const path = join(dir, name);
      try {
        pending.push({ path, env: readEnvelope(path, key) });
      } catch (error) {
        // Already consumed by an overlapping scan, or malformed. Malformed files
        // are never deleted: they stay for inspection and are reported each scan.
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") console.error(`[pi-agent-inbox] Unreadable message ${path}: ${error}`);
      }
    }
    // File names are message ids, so delivery follows the send time instead.
    pending.sort((a, b) => a.env.at.localeCompare(b.env.at));
    let routes: Routes | undefined;
    if (pending.some(({ env }) => foreignCore(env))) {
      routes = await hcMachines().catch((error) => error instanceof Error ? error : new Error(String(error)));
      if (!current() || inboxGate.held) return; // reloaded or compacting meanwhile: the files wait
    }
    const batch: QueueCandidate[] = [];
    const reportUnknown = (item: InboxClaim, stage: string, error: unknown) => {
      console.error(`[pi-agent-inbox] Outcome unknown during ${stage}; do not resend; unresolved claim ${item.claim}: ${error instanceof Error ? error.message : error}`);
    };
    const returnUnsubmitted = (items: InboxClaim[], reason: string) => {
      try {
        returnInboxClaims(items);
        console.error(`[pi-agent-inbox] No handoff or transform was attempted; inbox item remains queued: ${reason}`);
      } catch (error) {
        for (const item of items) reportUnknown(item, "returning known-unsubmitted work", error);
      }
    };
    const finishAccepted = (items: InboxClaim[], session: string) => {
      for (const item of items) {
        try { recordDelivery(item.env, session); }
        catch (error) { reportUnknown(item, "delivery journal append", error); continue; }
        armWake(item.env, "receiver");
        try { removeInboxClaim(item); }
        catch (error) { reportUnknown(item, "claim cleanup after journal append", error); }
      }
    };
    function sendBatch(candidates: QueueCandidate[]): void {
      if (!candidates.length || !current() || inboxGate.held || existsSync(inboxPausePath(endpoint))) return;
      let claimed: InboxClaim[] | undefined;
      try { claimed = claimInboxBatch(candidates, key); }
      catch (error) { console.error(`[pi-agent-inbox] Batch was not handed off; claim failed: ${error}`); return; }
      if (!claimed) return; // a source changed or another scan claimed it; nothing in this batch was removed
      if (!touchContext() || inboxGate.held || existsSync(inboxPausePath(endpoint)) || !scanCtx.isIdle()) {
        returnUnsubmitted(claimed, "pause, reload, or idle state changed while claiming the batch");
        return;
      }
      const session = scanCtx.sessionManager.getSessionId();
      const [first] = claimed;
      const epoch = turnStartEpoch;
      inboxGate.turnPending = true;
      try {
        pi.sendMessage({
          customType: MESSAGE_TYPE,
          content: claimed.map(({ env }) => `${header(env, routes)}\n${env.body}`).join("\n\n"),
          display: true,
          details: { ...first!.env, batch: claimed.map(({ env }) => env.id) },
        }, { deliverAs: "followUp", triggerTurn: true });
      } catch (error) {
        if (turnStartEpoch === epoch) inboxGate.turnPending = false;
        for (const item of claimed) reportUnknown(item, "batch handoff", error);
        return;
      }
      if (turnStartEpoch !== epoch) inboxGate.turnPending = false;
      for (const item of claimed) {
        try { pi.events.emit(NSTAR_INBOX, { env: item.env, ctx: scanCtx }); }
        catch (error) { console.error(`[pi-agent-inbox] Pi accepted ${item.env.id}, but its inbox event callback failed: ${error}`); }
      }
      finishAccepted(claimed, session);
    }
    function handoffSingle(item: InboxClaim, idle: boolean, session = scanCtx.sessionManager.getSessionId()): boolean {
      const epoch = turnStartEpoch;
      if (idle) inboxGate.turnPending = true;
      try {
        pi.events.emit(NSTAR_INBOX, { env: item.env, ctx: scanCtx });
        pi.sendMessage({
          customType: MESSAGE_TYPE,
          content: `${header(item.env, routes)}\n${item.env.body}`,
          display: true,
          details: item.env,
        }, idle ? { deliverAs: "followUp", triggerTurn: true } : { deliverAs: "steer" });
      } catch (error) {
        if (idle && turnStartEpoch === epoch) inboxGate.turnPending = false;
        reportUnknown(item, "single-message handoff", error);
        return false;
      }
      if (idle && turnStartEpoch !== epoch) inboxGate.turnPending = false;
      finishAccepted([item], session);
      return true;
    }
    function sendSingle(candidate: QueueCandidate, idle: boolean): boolean {
      let claimed: InboxClaim[] | undefined;
      try { claimed = claimInboxBatch([candidate], key); }
      catch (error) { console.error(`[pi-agent-inbox] Message was not handed off; claim failed: ${error}`); return false; }
      if (!claimed) return false;
      const item = claimed[0]!;
      if (!touchContext() || inboxGate.held || existsSync(inboxPausePath(endpoint))
        || (!scanCtx.isIdle() && item.env.kind !== "blocked" && !item.env.reply_to)) {
        returnUnsubmitted(claimed, "pause, reload, or recipient readiness changed while claiming the message");
        return false;
      }
      return handoffSingle(item, scanCtx.isIdle());
    }

    for (const candidate of pending) {
      const { env } = candidate;
      // Ordinary envelopes have a pure pass-through transform; leave them in the queue until handoff is ready.
      // Typed controls can have callback effects, so claim them before invoking their transform exactly once.
      if (existsSync(inboxPausePath(endpoint))) {
        scanCtx.ui.setStatus("pi-agency-inbox", "inbox paused");
        return;
      }
      if (!touchContext()) return;
      if (!env.control && env.kind !== "blocked" && !env.reply_to && !scanCtx.isIdle()) continue;
      if (keep?.(env, scanCtx)) continue;
      if (!touchContext()) return;
      if (existsSync(inboxPausePath(endpoint))) {
        scanCtx.ui.setStatus("pi-agency-inbox", "inbox paused");
        return;
      }
      const idle = scanCtx.isIdle();
      if (!env.control && idle) {
        batch.push(candidate);
        if (batch.length < BATCH_MAX) continue;
        sendBatch(batch.splice(0));
        return;
      }
      if (!env.control) {
        if (sendSingle(candidate, idle) && idle) return;
        continue;
      }

      let claimed: InboxClaim[] | undefined;
      try { claimed = claimInboxBatch([candidate], key); }
      catch (error) { console.error(`[pi-agent-inbox] Control was not handed off; claim failed: ${error}`); continue; }
      if (!claimed) continue;
      const item = claimed[0]!;
      if (!touchContext() || inboxGate.held || existsSync(inboxPausePath(endpoint))) {
        returnUnsubmitted([item], "pause or reload arrived before the control transform began");
        continue;
      }
      const session = scanCtx.sessionManager.getSessionId();
      let outcome: null | undefined;
      try { outcome = transform ? await transform(item.env, scanCtx) : undefined; }
      catch (error) { reportUnknown(item, "typed-control transform", error); continue; }
      if (outcome === null) {
        try {
          recordDelivery(item.env, session);
          removeInboxClaim(item);
        } catch (error) { reportUnknown(item, "consumed-control journal/cleanup", error); }
        continue;
      }
      // Undefined continues this exact claimed envelope; control callbacks may have side effects even on pass-through.
      if (!current() || inboxGate.held || existsSync(inboxPausePath(endpoint))) {
        reportUnknown(item, "post-transform pause/reload boundary", "control callback ran; claim retained and will not be replayed");
        continue;
      }
      let idleNow: boolean;
      try { idleNow = scanCtx.isIdle(); }
      catch (error) { reportUnknown(item, "post-transform context check", error); continue; }
      handoffSingle(item, idleNow, session);
    }
    if (batch.length) sendBatch(batch.splice(0));
  }

  function scan(): void {
    deliverPending().catch((error) => console.error(`[pi-agent-inbox] Inbox scan failed: ${error}`));
  }

  /**
   * Watch this terminal's folder. It does not exist until the first message is queued for it, so until then
   * watch the inbox root for that name and switch to the folder when it appears. Scan on any event: a rename is
   * reported under the temp name only. The caller scans once after this returns, so nothing queued meanwhile is missed.
   */
  function watchInbox(address: Endpoint, starting: number): void {
    watcher?.close(); watcher = undefined;
    const dir = inboxDir(inboxKey(address));
    if (existsSync(dir)) { watcher = watch(dir, () => scan()); return; }
    const name = basename(dir);
    mkdirSync(INBOX_ROOT, { recursive: true });
    watcher = watch(INBOX_ROOT, (_event, file) => {
      if (String(file) !== name || lifecycle !== starting) return;
      watchInbox(address, starting);
      scan();
    });
    if (existsSync(dir)) watchInbox(address, starting); // created between the check and the watch
  }

  pi.on("session_start", async (_event, context) => {
    const starting = ++lifecycle;
    live = false;
    watcher?.close(); watcher = undefined;
    ctx = undefined; endpoint = undefined;
    const address = await hcAddress(process.env.HC_TERMINAL_ID!);
    if (lifecycle !== starting) return;
    endpoint = address;
    ctx = context;
    live = true;
    // Reload/session replacement must not inherit the previous runtime's compaction hold; a hold a
    // caller named for its own swap (the in-place handoff) deliberately spans this session_start.
    detachCompactionAbort?.();
    detachCompactionAbort = undefined;
    inboxGate.sessionStart();
    reconcileClaims(inboxDir(inboxKey(endpoint)));
    context.ui.setStatus("pi-agency-inbox", existsSync(inboxPausePath(endpoint)) ? "inbox paused" : undefined);
    watchInbox(endpoint, starting);
    scan();
  });
  pi.on("agent_settled", () => scan());
  // session_compact fires before Pi has finished the compaction (it is not idle
  // yet, so a delivery would steer into nothing); the gate rescans once idle.
  inboxGate.register("inbox", { context: () => ctx, scan });
  pi.on("agent_start", () => { turnStartEpoch++; inboxGate.turnPending = false; });
  pi.on("session_before_compact", (event) => {
    detachCompactionAbort?.();
    inboxGate.hold();
    // Aborting a manual compaction must release delivery even before a terminal
    // compaction event arrives. Its rescan still waits for Pi to become idle.
    event.signal.addEventListener("abort", releaseCompaction, { once: true });
    detachCompactionAbort = () => event.signal.removeEventListener("abort", releaseCompaction);
    if (event.signal.aborted) releaseCompaction();
  });
  pi.on("session_compact", releaseCompaction);
  pi.on("session_compact_failed", releaseCompaction);
  pi.on("session_shutdown", () => {
    lifecycle++;
    live = false;
    watcher?.close(); watcher = undefined; ctx = undefined; endpoint = undefined;
    detachCompactionAbort?.(); detachCompactionAbort = undefined;
    inboxGate.reset();
  });

  pi.registerCommand("inbox", {
    description: "Browse agent-inbox history, or pause/resume this terminal's inbox.",
    handler: async (args, context) => {
      const action = args.trim();
      if (action === "pause" || action === "resume") {
        if (!endpoint) throw new Error("Inbox terminal identity is not ready.");
        const path = inboxPausePath(endpoint);
        if (action === "pause") {
          // Under the inbox lock: a sweep of empty folders must not remove it between the two steps.
          withInboxLock(() => {
            mkdirSync(inboxDir(inboxKey(endpoint!)), { recursive: true });
            writeFileSync(path, JSON.stringify(endpoint), { mode: 0o600 });
          });
        } else {
          if (!existsSync(path)) throw new Error("This inbox is not paused.");
          unlinkSync(path);
        }
        context.ui.setStatus("pi-agency-inbox", action === "pause" ? "inbox paused" : undefined);
        scan();
        context.ui.notify(action === "pause" ? "Inbox paused." : "Inbox resumed.", "info");
        return;
      }
      if (action) throw new Error("Usage: /inbox [pause|resume]");
      const local = localMachine();
      const row = (view: MessageView): InboxRow => ({
        id: view.id, kind: view.kind, at: view.at, from: peerText(view.from, local), to: peerText(view.to, local),
        headline: view.headline, body: view.body, replyTo: view.reply_to, replies: view.replies, closed: view.closed, failed: view.failed,
      });
      const source = {
        open: () => openMessages().map(row),
        recent: () => [...messages(readEvents()).values()].sort((a, b) => b.at.localeCompare(a.at)).slice(0, 100).map(row),
        thread: (id: string) => threadOf(id).map(row),
        close: (id: string, note: string) => closeMessage(id, note, { machine: local, ...endpoint }),
        age: (iso: string) => ageText(iso),
      };
      await context.ui.custom<void>(
        (tui, theme, _keybindings, done) => new InboxOverlay(theme, source, () => (tui as any).terminal?.rows ?? 40, () => tui.requestRender(), () => done()),
        { overlay: true, overlayOptions: { anchor: "center", width: "90%", maxHeight: "85%" } },
      );
    },
  });

  pi.registerTool({
    name: "agent_send",
    label: "Agent Send",
    description: "Queue a durable labelled message to another Pi. The recipient is terminal: an HC terminal id/name, or machine/terminal for another machine in hc machine ls, resolved at send time by its own core. Use hc ls for HC discovery; do not reuse a saved Herdra terminal id after relaunch. Delivery uses Pi's conversation API, never its composer; queued messages survive reload. A recipient that is working holds a request or result until that turn ends, then starts the next turn with it; only a blocked message or a reply (reply_to) is steered into the running turn. interrupt: true stops the recipient's current turn first, then queues this message for its next turn. Line 1 of body is the answer: one headline line of at most 160 characters, details below; a longer first line is split at its last word boundary within 160, and the rest becomes the first body line before any existing details (nothing is dropped). Optional task is <board>:<task-N>; state is working, delivered, blocked, done or pending, and only the agent bound to that task (a Worker or manus with its task label, or a Ceph working it directly) may send it: task-free senders and owners delegating the task omit state (task, kind and body still route). blocked requires a non-empty first-line note naming the action and who owes it. pending is a last resort: only when the ask's own next step depends on an outside event and no other part of it can move; do everything else first, and never hold an ask open for a follow-up check or a nice-to-know. Its body says what was finished and why nothing else can move. It returns to working with the next working report or his reply; its first line is \"<what it waits for> · <who owes it>\" (\"you\" or \"Algorant\" when he owes it). The list shows a pending task without check_at as Stuck unless it waits on Algorant. A pending report may carry check_at, when to check the wait again: a future YYYY-MM-DD (meaning 9 am local that day) or ISO 8601 time with an offset; it is refused with any other state. Kinds: request, result, blocked. A reply_to message id closes that request; so does a dispatch naming it (from:) or a manual close. The result says what the recipient is doing now. Results, questions and blockers go up one level: a manus to its starter, a Ceph to Herdra (local terminal herdra, or its supplied machine-qualified route), which relays choices Algorant must make. History: ~/.pi/agent/scripts/inbox (open, recent, thread, close, reopen).",
    promptSnippet: "Message another Pi by native HC terminal/name using its durable inbox.",
    prepareArguments: dropToolSummary,
    parameters: {
      type: "object",
      additionalProperties: false,
      properties: {
        terminal: { type: "string", minLength: 1, description: "HC terminal: id/name in the local core (e.g. herdra), or machine/terminal on a machine from hc machine ls (e.g. laptop/t3); resolved by its own core at send time." },
        kind: { type: "string", enum: [...KINDS], description: "request, result, or blocked." },
        body: { type: "string", minLength: 1, description: `Message text: line 1 is the answer, a one-line headline of at most ${HEADLINE_MAX} characters; details below. A longer first line is split at its last word boundary within ${HEADLINE_MAX} and the overflow becomes the first body line, before any existing details; nothing is dropped.` },
        reply_to: { type: "string", pattern: ID_PATTERN.source, description: "Id of the agent message this answers, e.g. m4f1a2c9." },
        task: { type: "string", pattern: "^[^:\\s]+:task-[0-9]+$", description: "Task key <board>:<task-N>, e.g. home:task-16." },
        state: { type: "string", enum: ["working", "delivered", "blocked", "done", "pending"], description: "Task state carried with this message; omit it unless you are the agent doing this task's work (task-free and delegating senders omit it). blocked requires a non-empty first-line note naming the action and who owes it. pending: last resort, only when the next step depends on an outside event and no other part of the ask can move; it returns to working with the next working report or his reply; requires a first line \"<what it waits for> · <who owes it>\". The list shows a pending task without check_at as Stuck unless it waits on Algorant." },
        check_at: { type: "string", description: "With state pending only: when to check the wait again, in the future: YYYY-MM-DD (9 am local that day) or an ISO 8601 time with an offset. Without check_at the list shows a pending task as Stuck unless it waits on Algorant. Saved as given." },
        interrupt: { type: "boolean", description: "Set true to stop the recipient's current turn first, then queue this message for its next turn. The result reports whether hc confirmed a stop or observed the terminal idle; if the stop is unconfirmed, the message is still queued. Default false preserves ordinary durable delivery. Blocked messages and replies (reply_to) still steer." },
      },
      required: ["terminal", "kind", "body"],
    },
    ...createAgentSendRenderer(),
    async execute(_id: string, params: SendParams, _signal: unknown, _update: unknown, context: ExtensionContext) {
      const { env, file, interruptOutcome, rebound } = await sendAgentMessage(context, params);
      const to = peerName(env.to, localMachine());
      // Delivery itself is asynchronous; the recipient's status now says when it lands (task-555).
      const target = await targetStatus(env.to, env.from.core!);
      const now = target ? ` ${to} is ${statusText(target)} now: ${deliveryHint(target, interruptOutcome)}.` : interruptOutcome ? ` ${deliveryHint({ state: "unknown", route: params.terminal }, interruptOutcome)}.` : "";
      const undated = env.state === "pending" && !env.checkAt ? " It has no check date; the list shows the task as Stuck unless it waits on Algorant. Add check_at to a pending report to say when to check the wait again." : "";
      return {
        content: [{ type: "text" as const, text: `Queued ${env.kind} ${env.id}${env.reply_to ? ` (reply to ${env.reply_to})` : ""} for ${to} (${addressText(env.to)}); it is delivered into that Pi conversation when it is running.${now}${rebound ?? ""}${undated} inbox thread ${env.id} shows queued, delivered or failed.` }],
        details: { envelope: env, file, ...(target ? { target } : {}) },
      };
    },
  } as any);
}
