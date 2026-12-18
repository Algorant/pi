import { newId } from "../pi-agency/state.ts";
import { fileURLToPath } from "node:url";
import { readFileSync } from "node:fs";
import { execFile } from "node:child_process";
import { homedir } from "node:os";
import { promisify } from "node:util";
import type { ExtensionAPI, ExtensionCommandContext, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Box, Text } from "@earendil-works/pi-tui";
import { livePis, pullBehind, reloadOwner, resourceRevision } from "../../scripts/live-pis.ts";
import { terminalWho } from "../../scripts/whois.ts";
import type { Envelope, ReloadAck } from "../pi-agency/inbox/envelope.ts";
import { inboxGate } from "../pi-agency/inbox/gate.ts";
import { isStaleContextError, sendAgentMessage } from "../pi-agency/inbox/send.ts";
import { hcEndpoint, hcJson, hcMachines, reason } from "./core.ts";
import { registerModelCutover, type Owner } from "./model-cutover.ts";
import { sourceFingerprint } from "./fingerprint.ts";
import { explicitLaunch } from "../pi-agency/launch-model.ts";
import { isSuccess, settleOf, summarySweep, type Ack, type Row, type Sweep } from "./reload-summary.ts";
import { SELF_RELOAD_EVENT, type SelfReloadState } from "./turn-label.ts";

const ROOT = fileURLToPath(new URL("../../../", import.meta.url));
const REQUEST = "pi-reload-request";
const OUTCOME = "pi-reload-outcome";
const SUMMARY = "pi-reload-summary";
const ACK = "pi-reload-ack";
const SWEEP = "pi-reload-sweep";
const SWEEP_DONE = "pi-reload-sweep-done";
const NOTIFIED = "pi-reload-notified";
const PENDING = "pi-reload-pending";
const FAILURE = "pi-reload-failure";
/** The self-reload entry recorded at a trigger point; its text is the prompt the turn must not lose. */
const SELF = "pi-self-reload";
/** Append-only receipt that the entry's prompt was handed back (or deliberately dropped). */
const SELF_DONE = "pi-self-reload-done";
type SelfRequest = {
  id: string;
  at: string;
  from: string;
  expected: string;
  /** The prompt this trigger point consumed; empty at the idle boundary, where no turn was waiting. */
  text: string;
  images?: { type: "image"; data: string; mimeType: string }[];
  /** This attempt's number for its target fingerprint; a fresh fingerprint starts again at 1. */
  attempts?: number;
};
/** Attempts allowed for one target fingerprint before the runtime stops trying and says so once. */
const SELF_ATTEMPTS = 3;
type Request = { id: string; previous: string | null; expected: string; owner: Owner };
/** A recorded request plus the session entry's time, which bounds how long it may stay unapplied. */
type Recorded = Request & { at: string };
type SweepRequest = {
  id: string;
  previous: string | null;
  expected: string;
  /**
   * The caller's own loaded fingerprint no longer matched the sources on disk when it asked for the reload:
   * the sweep then also probes peers that are already at HEAD, since HEAD alone cannot see that change.
   */
  sourcesChanged?: true;
};
type Summary = { lines: string[]; detail: string[]; sweep?: Sweep };
const short = (value: string | null) => value?.slice(0, 8) ?? "unknown";
/** Private /pi-reload argument: Pi sends it to itself at the idle boundary. Argument completion never suggests it, so the command list stays one entry. */
const APPLY_ARG = "--internal-apply";
/** The second private argument: the one self-reload mechanism, reached from either trigger point. */
const SELF_ARG = "--internal-self";
/** A recorded request that still cannot apply after this long is answered with a visible outcome instead of staying pending. */
const DEFER_BOUND_MS = 10 * 60_000;
/** This process's group and its tty's foreground group, from /proc/self/stat (fields after the command name: state ppid pgrp session tty_nr tpgid). */
const ttyGroups = () => {
  const stat = readFileSync("/proc/self/stat", "utf8");
  const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
  return { pgid: Number(fields[2]), foreground: Number(fields[5]) };
};

/**
 * The working-tree edits a reload would load, from one git call made only when `resourcesDirty` already
 * says something local is there: tracked modifications with their short porcelain status. Untracked and
 * ignored files (settings.json, sessions, caches) are deliberately excluded: they are local state, not
 * edits to the code a reload loads. Empty when git cannot answer; this is a warning, never a gate.
 */
export const trackedEdits = async (resourcePath: string): Promise<string[]> => {
  try {
    const { stdout } = await runGit("git", ["-C", resourcePath, "status", "--porcelain", "--untracked-files=no"], { timeout: 5000 });
    return String(stdout).split("\n").map((line) => line.trimStart()).filter(Boolean);
  } catch { return []; }
};

/** One git invocation with a bounded timeout; the same promise form the resources revision already uses. */
const runGit = promisify(execFile);

/** The one warning wording for those edits; `~` names the resources checkout a person recognises. */
export const editsWarning = (resourcePath: string, edits: string[]): string => {
  const home = homedir();
  const at = resourcePath === home ? "~" : resourcePath.startsWith(`${home}/`) ? `~/${resourcePath.slice(home.length + 1)}` : resourcePath;
  return `Uncommitted changes in ${at}: ${edits.join(", ")}. Targets reloading HEAD will load these working-tree edits; commit or discard them.`;
};

/** The edits a notice names, with no second git call when the informational dirty flag is already false. */
const editsWhenDirty = async (resourcePath: string, dirty: boolean): Promise<string[]> => dirty ? trackedEdits(resourcePath) : [];

/** Existing inbox interception + documented target-owned command dispatch; never terminal keys. */
export function registerPiReload(pi: ExtensionAPI): {
  /** The inbox transform: typed control envelopes, and the model turns nothing else claims. */
  deliver: (env: Envelope, ctx: ExtensionContext) => Promise<null | undefined>;
  /** Keeps an inbox message queued when its turn would otherwise start on sources this Pi no longer matches. */
  keep: (env: Envelope, ctx: ExtensionContext) => boolean;
} {
  let loaded: string | null = null;
  /** The one fingerprint of the sources this Pi loaded at its last session_start; both triggers compare against it. */
  let sources = "";
  /**
   * The id of the self-reload entry whose `/pi-reload --internal-self` this runtime sent. The dispatch
   * runs synchronously, so an unresolved entry whose id is not this one has no dispatch in flight any
   * more: it will never complete, and leaving it open would latch every trigger (task-757).
   */
  let selfDispatch: string | null = null;
  /** One visible notice per target fingerprint when its attempts are exhausted. */
  let selfExhausted = "";
  /**
   * A reload this runtime started is in flight. Pi does not serialize reloads: a second one started
   * before the first has built its runner orphans the extensions the first loaded, and their pi.events
   * listeners then answer every later event on old code (task-890). Nothing here starts another until it ends.
   */
  let reloading = false;
  /** The one way this runtime reloads; a successful reload ends this runtime with it. */
  const reload = async (ctx: ExtensionCommandContext) => {
    reloading = true;
    try { await ctx.reload(); } finally { reloading = false; }
  };
  let localChanges = false;
  let own: Owner | undefined;
  let supported = false;
  // Request ids the private apply command was already sent for at this idle boundary; the next agent_settled clears it so a lost dispatch is retried, never stranded.
  let dispatched = "";
  // Deferral reasons already recorded per request id, so a waiting request shows once, not on every idle event.
  const deferrals = new Map<string, string>();
  const summarize = (lines: string[], detail: string[] = [], sweep?: Sweep) => pi.appendEntry<Summary>(SUMMARY, { lines, detail, ...(sweep ? { sweep } : {}) });
  // Acknowledgements recorded on this caller, rebuilt from its session entries; the sweep card reads them live.
  const acks = new Map<string, Ack>();
  const sent = new Set<string>();
  const notified = new Set<string>();
  let sweeping = false;
  const readAcks = (ctx: ExtensionContext) => {
    acks.clear();
    notified.clear();
    deferrals.clear();
    // A pending state already recorded for a request is not recorded again after a resume.
    for (const e of ctx.sessionManager.getBranch() as any[]) {
      if (e.type !== "custom") continue;
      if (e.customType === NOTIFIED) notified.add(e.data.sweep);
      else if (e.customType === ACK) acks.set(e.data.request, e.data);
      else if (e.customType === PENDING) deferrals.set(e.data.id, e.data.why);
    }
    model.readEntries(ctx);
  };
  // Entries are append-only: a late acknowledgement is a new hidden entry, and the card's component reads `acks` at render time, so the same card shows it on the repaint that appending triggers.
  const recordAck = (ack: Ack) => { pi.appendEntry(ACK, ack); acks.set(ack.request, ack); };
  /** The one ordinary message a sweep may send: once, when every request is answered and something failed. Everything else lives in the card. */
  const notifyIfSettled = (ctx: ExtensionContext) => {
    const latest = (ctx.sessionManager.getBranch() as any[]).findLast((e) => e.type === "custom" && e.customType === SUMMARY && e.data?.sweep?.id)?.data.sweep.id;
    for (const e of ctx.sessionManager.getBranch() as any[]) {
      const sweep: Sweep | undefined = e.type === "custom" && e.customType === SUMMARY ? e.data?.sweep : undefined;
      // Only the newest sweep reports: a late answer to an older, superseded sweep settles its card silently.
      if (!sweep?.id || notified.has(sweep.id) || sweep.id !== latest) continue;
      const { pending, failed } = settleOf(sweep, acks);
      if (pending || !failed) continue;
      notified.add(sweep.id);
      pi.appendEntry(NOTIFIED, { sweep: sweep.id });
      // Self-contained, with the card's own numbers: the model cannot see the card.
      const card = summarySweep(sweep, acks);
      pi.sendMessage({
        customType: FAILURE, display: true, details: { sweep: sweep.id, rows: card.rows },
        content: `Pi reload: ${card.compact.map((part) => part.text).join("; ")}`,
      }, ctx.isIdle() ? { triggerTurn: true } : { deliverAs: "steer" });
    }
  };
  const model = registerModelCutover(pi, {
    own: () => own,
    summarize,
    pending: (ctx, request, outcome) => pending(ctx, request, outcome),
    route: (owner) => route(owner),
  });
  const pending = <T = Recorded>(ctx: ExtensionContext, request = REQUEST, outcome = OUTCOME): T[] => {
    const branch = ctx.sessionManager.getBranch();
    const done = new Set(branch.filter((e) => e.type === "custom" && e.customType === outcome).map((e: any) => e.data?.id));
    return branch.filter((e) => e.type === "custom" && e.customType === request)
      .map((e: any) => ({ ...e.data, at: e.data?.at ?? e.timestamp }) as T & { id: string })
      .filter((r) => !done.has(r.id));
  };
  const route = async (owner: Owner): Promise<string> => {
    if (owner.core === own?.core) return owner.terminal;
    const machine = (await hcMachines()).find((m) => m.id === owner.core && m.state === "connected");
    if (!machine) throw new Error(`No connected native route back to ${owner.label}'s core.`);
    return `${machine.name}/${owner.terminal}`;
  };
  const acknowledge = async (ctx: ExtensionContext, request: Request, outcome: ReloadAck["outcome"]) => {
    // At most one attempt per request; no background retry or duplicate acknowledgement.
    const label = own!.label.slice(0, 80);
    const result = { verified: `reloaded, verified ${short(loaded)}`, current: `already current (${short(loaded)})`, "not-verified": `reload NOT verified (observed ${short(loaded)}, expected ${short(request.expected)})`, "not-reloaded": "not reloaded: repository HEAD changed; rerun explicitly", "not-applied": `not reloaded: still no idle boundary ${Math.round(DEFER_BOUND_MS / 60_000)} minutes after the request; rerun explicitly`, "not-foreground": "not reloaded: this Pi is a background job of its shell and would stop on tty input; restart it" }[outcome];
    const control: ReloadAck = { type: "pi-reload-ack", request: request.id, outcome, previous: request.previous, loaded, expected: request.expected, dirty: localChanges };
    // The first entry consumes the request even if delivery fails, so no later boundary retries it or sends a duplicate.
    const noteOutcome = (text: string, extra?: Record<string, unknown>) => {
      try { pi.appendEntry(OUTCOME, { id: request.id, result: text, loaded, expected: request.expected, ...extra }); }
      catch (error) { console.error(`[pi-reload] Could not record outcome ${request.id}: ${reason(error)}`); }
    };
    noteOutcome(result);
    // A request an older caller recorded for its own reload-last is acknowledged in place (this runtime's /pi-reload no longer writes one); everything else is one typed result, which the caller consumes silently on success.
    const local = isSuccess(outcome) && request.owner.core === own!.core && request.owner.terminal === own!.terminal;
    try {
      if (local) {
        recordAck({ request: request.id, outcome, previous: request.previous, loaded, expected: request.expected, dirty: localChanges, label: own!.label, machine: "" });
        return;
      }
      await sendAgentMessage(ctx, {
        terminal: await route(request.owner), kind: "result", control,
        ...(/^m[0-9a-f]{8}$/.test(request.id) ? { reply_to: request.id } : {}),
        body: `${label}: ${result}`,
      });
    } catch (error) {
      // Stale ctx/pi, an unreachable route and a failed send or record are contained here: an acknowledgement
      // failure must never reject into Pi. Record the failure accurately and keep it visible locally.
      const failure = reason(error);
      const why = local ? "could not be recorded" : "was not sent";
      noteOutcome(`${result}; acknowledgement ${why}: ${failure}`, { acknowledged: false });
      try {
        summarize([`Reload acknowledgement for ${label} (${request.id}) failed: ${failure}.`], [
          local ? "The in-place acknowledgement record could not be written." : "The caller was not acknowledged; it still shows this target as awaiting an acknowledgement.",
        ]);
      } catch (recordError) {
        console.error(`[pi-reload] Could not report acknowledgement failure for ${request.id}: ${reason(recordError)}`);
      }
    }
  };
  /** Record, once per reason, that a recorded request is waiting: the session shows a pending state instead of nothing. */
  const defer = (requests: Recorded[], why: string) => {
    const fresh = requests.filter((request) => deferrals.get(request.id) !== why);
    if (!fresh.length) return;
    for (const request of fresh) {
      deferrals.set(request.id, why);
      pi.appendEntry(PENDING, { id: request.id, why, expected: request.expected, at: new Date().toISOString() });
    }
    summarize(
      fresh.map((request) => `Reload request ${request.id} for ${own!.label} pending: ${why}.`),
      [
        "The typed request stays recorded and applies at this Pi's next idle boundary; no model turn and no composer input.",
        `If it still cannot apply ${Math.round(DEFER_BOUND_MS / 60_000)} minutes after it was sent, it is answered with a visible outcome instead of staying pending.`,
      ],
    );
  };
  /**
   * Drive recorded requests to an outcome from the events a Pi already emits; no timer, poll or watcher.
   * A request that cannot apply now is recorded as pending with its reason, and the next idle boundary retries it.
   * Only the private apply command can reload (ctx.reload() needs a command context), so anything that can apply hands over to it.
   */
  const applyNow = async (ctx: ExtensionContext) => {
    try {
      if (!own || !supported || reloading) return;
      const requests = pending(ctx);
      if (!requests.length) { dispatched = ""; return; }
      const overdue = requests.filter((request) => Date.now() - Date.parse(request.at) >= DEFER_BOUND_MS);
      const waiting = requests.filter((request) => !overdue.includes(request));
      // A request that has waited past its bound is answered here, even while the Pi is busy: it never stays silent.
      for (const request of overdue) await acknowledge(ctx, request, "not-applied");
      if (!ctx.isIdle()) { defer(waiting, "deferred: this Pi is working; applies at its next idle boundary"); return; }
      if (ctx.hasPendingMessages()) { defer(waiting, "deferred: waiting for queued messages to finish; applies at its next idle boundary"); return; }
      if (!waiting.length) { dispatched = ""; return; }
      // One dispatch per idle boundary for the same requests; a dispatch that never ran is retried by the next boundary.
      const ids = waiting.map((request) => request.id).join(",");
      if (dispatched === ids) return;
      dispatched = ids;
      try { pi.sendUserMessage(`/pi-reload ${APPLY_ARG}`, { expandPromptTemplates: true }); }
      catch (error) { dispatched = ""; defer(waiting, `deferred: dispatching the apply command failed: ${reason(error)}`); }
    } catch (error) {
      // A reload or session replacement during an acknowledgement makes this old runtime's ctx stale:
      // it has nothing left to apply and must not reject a settled or delivery handler. Record other failures.
      if (isStaleContextError(error)) return;
      try {
        summarize([`Reload apply failed: ${reason(error)}.`], ["The recorded request stays for the next idle boundary; rerun explicitly if it persists."]);
      } catch (recordError) {
        console.error(`[pi-reload] Could not record apply failure: ${reason(recordError)}`);
      }
    }
  };

  const fingerprintOf = (ctx: ExtensionContext) => sourceFingerprint(ctx.cwd);
  /** The self-reload entry whose prompt has not been handed back yet; at most one per reload. */
  const pendingSelf = (ctx: ExtensionContext): SelfRequest | undefined => {
    const branch = ctx.sessionManager.getBranch() as any[];
    const done = new Set(branch.filter((e) => e.type === "custom" && e.customType === SELF_DONE).map((e) => e.data?.id));
    return branch.filter((e) => e.type === "custom" && e.customType === SELF && !done.has(e.data?.id)).map((e) => e.data as SelfRequest).at(-1);
  };
  /** Hand a consumed prompt back to Pi; the entry that recorded it is already closed. */
  const handBack = (self: SelfRequest) => {
    if (!self.text) return;
    // A prompt Pi itself cannot start (no model) surfaces as its own send error; the entry keeps the text.
    pi.sendUserMessage(self.images?.length ? [{ type: "text" as const, text: self.text }, ...self.images] : self.text,
      { expandPromptTemplates: true });
  };
  /** Close an attempt and hand its prompt back exactly once; the turn then starts on the code just loaded. */
  const replaySelf = (self: SelfRequest) => {
    pi.appendEntry(SELF_DONE, { id: self.id });
    handBack(self);
  };
  /**
   * Close an attempt left open by a dispatch that is no longer in flight: it will never complete, and an
   * open entry latches every later trigger (task-757). Its recorded prompt is not dropped here; callers
   * carry it into the next attempt, or hand it back with `replaySelf` when there is no next attempt.
   */
  const abandonSelf = (ctx: ExtensionContext): SelfRequest | undefined => {
    const self = pendingSelf(ctx);
    if (!self) return undefined;
    pi.appendEntry(SELF_DONE, { id: self.id });
    return self;
  };
  /** One prompt made of the abandoned attempt's recorded prompt and the one this trigger consumes; each arrives once. */
  const carried = (self: SelfRequest | undefined, text: string, images?: SelfRequest["images"]) => ({
    text: [self?.text ?? "", text].filter(Boolean).join("\n\n"),
    images: [...(self?.images ?? []), ...(images ?? [])],
  });
  /** This attempt's number: an abandoned attempt's count carries over only when it targeted the same fingerprint. */
  const attemptNumber = (abandoned: SelfRequest | undefined, expected: string) => abandoned?.expected === expected ? (abandoned.attempts ?? 0) + 1 : 1;
  /** Record and dispatch one attempt; a dispatch that throws leaves nothing open. */
  const dispatchSelf = (ctx: ExtensionContext, expected: string, text: string, images: SelfRequest["images"], attempts: number): boolean => {
    const self: SelfRequest = { id: newId("self-"), at: new Date().toISOString(), from: sources, expected, text, ...(images.length ? { images } : {}), attempts };
    pi.appendEntry<SelfRequest>(SELF, self);
    selfDispatch = self.id;
    try { pi.sendUserMessage(`/pi-reload ${SELF_ARG}`, { expandPromptTemplates: true }); }
    catch (error) {
      selfDispatch = null;
      pi.appendEntry(SELF_DONE, { id: self.id });
      ctx.ui.notify(`Self-reload could not start: ${reason(error)}`, "warning");
      return false;
    }
    return true;
  };
  /**
   * The attempts for one source change are exhausted: the runtime stops dispatching and says so once, so
   * a failure that will not clear is visible instead of an endless dispatch loop. Turns then run on the
   * code that is loaded, with nothing held.
   */
  const stopSelf = (ctx: ExtensionContext, expected: string, abandoned: SelfRequest | undefined) => {
    // Nothing is held: the abandoned prompt is handed back once now, and runs on the loaded code.
    if (abandoned) handBack(abandoned);
    if (selfExhausted === expected) return;
    selfExhausted = expected;
    summarize([`Self-reload stopped for sources ${short(sources)} → ${short(expected)} after ${SELF_ATTEMPTS} attempts.`],
      ["Each attempt was dispatched and its recorded prompt was handed back once; later turns run on the code that is loaded until the sources change again."]);
  };
  /**
   * Both trigger points end here: one fingerprint, one reload, and the prompt (if a turn was waiting for
   * it) continues after the reload instead of on stale code. Never mid-turn: a reason not to reload is
   * said once as `reload pending`, and that turn runs on what is loaded with nothing dropped.
   */
  const applySelf = async (ctx: ExtensionCommandContext) => {
    selfDispatch = null;
    if (!supported || ctx.mode !== "tui") return;
    const self = pendingSelf(ctx);
    if (!self) return;
    const now = fingerprintOf(ctx);
    // Someone (a /pi-reload request, a person typing /reload) already loaded these exact sources.
    if (now.fingerprint === sources) { replaySelf(self); inboxGate.rescan(); return; }
    const groups = ttyGroups();
    const blocked = !ctx.isIdle() ? "this Pi started working"
      : ctx.hasPendingMessages() ? "queued messages are waiting"
        : groups.pgid !== groups.foreground ? "this Pi is a background job and a reload's tty replies would stop it"
          : "";
    if (blocked) {
      const state: SelfReloadState = { from: short(self.from), to: short(now.fingerprint), pending: blocked };
      pi.events.emit(SELF_RELOAD_EVENT, state);
      replaySelf(self);
      // Nothing more will reload: a message kept for this reload is delivered on the loaded code now.
      inboxGate.rescan();
      return;
    }
    summarize([`Reloading ${own!.label} before the turn: sources ${short(self.from)} → ${short(now.fingerprint)}.`],
      ["One fingerprint covers the agent dir and this project's .pi; the turn runs after this reload, never during it."]);
    await reload(ctx);
  };
  /**
   * The same fingerprint at the second trigger point, between turns: a Pi whose turns arrive as inbox
   * messages (which emit no input event) still notices, and no turn is ever reloaded underneath itself.
   */
  const selfCheck = async (ctx: ExtensionContext) => {
    if (!own || !supported || ctx.mode !== "tui" || selfDispatch !== null || reloading || sweeping) return;
    if (!ctx.isIdle() || ctx.hasPendingMessages()) return;
    // A typed inbox request reloads through its own path.
    if (pending(ctx).length) return;
    // No dispatch is in flight at this boundary, so an entry still open was abandoned by a lost dispatch.
    const abandoned = abandonSelf(ctx);
    const now = fingerprintOf(ctx);
    // Nothing to reload: the abandoned prompt still runs, now, on the code that is loaded.
    if (now.fingerprint === sources) { if (abandoned) handBack(abandoned); return; }
    // Exhaustion is a gate for every trigger at this fingerprint, not just the notice latch.
    if (selfExhausted === now.fingerprint) { if (abandoned) handBack(abandoned); return; }
    // A new source change starts counting again.
    selfExhausted = "";
    const attempts = attemptNumber(abandoned, now.fingerprint);
    if (attempts > SELF_ATTEMPTS) { stopSelf(ctx, now.fingerprint, abandoned); return; }
    // The abandoned attempt's prompt rides into this one, so the new runtime hands it back exactly once.
    const { text, images } = carried(abandoned, "");
    dispatchSelf(ctx, now.fingerprint, text, images, attempts);
  };

  pi.registerEntryRenderer<Summary>(SUMMARY, (entry, options, theme) => ({
    // Built at render time so a late acknowledgement shows in the same card on the next repaint.
    render: (width: number) => {
      const data = entry.data!;
      // Entry renderers get no outputPad (only message renderers do): the documented Box(1, 1) card.
      const box = new Box(1, 1, (text) => theme.bg("customMessageBg", text));
      let body: string;
      let detail = data.detail;
      if (data.sweep) {
        const sweep = summarySweep(data.sweep, acks);
        body = sweep.compact.map((part) => part.tone ? theme.fg(part.tone, part.text) : part.text).join(" · ");
        detail = sweep.detail;
      } else body = data.lines.join("\n");
      box.addChild(new Text(`${theme.fg("accent", theme.bold("Pi reload"))}\n${body}`, 0, 0));
      if (options.expanded && detail.length) box.addChild(new Text(theme.fg("muted", detail.join("\n")), 0, 0));
      return box.render(width);
    },
    invalidate() {},
  }));

  // The one failure message: one red line compact, the per-Pi rows expanded; same box as the card.
  pi.registerMessageRenderer(FAILURE, (message, options, theme) => {
    const rows = ((message.details ?? {}) as { rows?: string[] }).rows ?? [];
    const box = new Box(options.outputPad, 1, (text) => theme.bg("customMessageBg", text));
    box.addChild(new Text(theme.fg("error", String(message.content)), 0, 0));
    if (options.expanded && rows.length) box.addChild(new Text(theme.fg("muted", rows.join("\n")), 0, 0));
    return box;
  });

  pi.on("session_start", async (event, ctx) => {
    dispatched = "";
    deferrals.clear();
    model.reset();
    const endpoint = await hcEndpoint(process.env.HC_TERMINAL_ID!);
    own = { core: endpoint.core, terminal: endpoint.terminal, label: terminalWho(endpoint.record).label };
    supported = ctx.mode === "tui" && reloadOwner(endpoint.record);
    model.start(ctx);
    loaded = null;
    readAcks(ctx);
    try {
      const source = await resourceRevision(ROOT);
      loaded = source.targetRevision;
      localChanges = source.resourcesDirty;
      if (localChanges) ctx.ui.notify(`Resources HEAD ${short(loaded)}: local changes present (informational).`, "info");
    } catch (error) { ctx.ui.notify(`Cannot identify loaded resources: ${reason(error)}`, "warning"); }
    // One fingerprint of every source this Pi loads; both self-reload trigger points compare against it.
    sources = supported ? fingerprintOf(ctx).fingerprint : "";
    selfDispatch = null;
    // An explicit launch is never cut over (task-851, task-910): it advertises its pair, not cutover.
    let explicit = "";
    try { const pair = explicitLaunch(pi, ctx); explicit = pair ? `${pair.model}:${pair.thinking}` : ""; } catch { explicit = "invalid"; }
    // pi.pgid lets a sweep or sender see from hc's foreground whether this Pi still owns its terminal; pi.session is its restart hint.
    await hcJson(["label", own.terminal, `pi.resources=${loaded ?? "unknown"}`, `pi.fingerprint=${sources}`, `pi.reload=${supported ? "1" : ""}`, `pi.model-control=${model.supported() ? "1" : ""}`, `pi.cutover=${model.supported() && !explicit ? "1" : ""}`, `pi.explicit=${explicit}`,
      `pi.pgid=${ttyGroups().pgid}`, `pi.session=${ctx.sessionManager.getSessionFile() ?? ""}`]);
    if (event.reason === "reload") {
      for (const request of pending(ctx)) {
        await acknowledge(ctx, request, loaded === request.expected ? "verified" : "not-verified");
      }
    }
    // The self-reload this Pi asked for landed: record the new stamp, say it once, and continue the turn the
    // reload interrupted. A reload that never happened (a restart instead) never replays an old prompt silently.
    const self = pendingSelf(ctx);
    if (self && event.reason === "reload") {
      await hcJson(["label", own.terminal, `pi.reloaded=${short(sources)}`, `pi.say=reloaded to ${short(sources)}`]);
      if (self.text) {
        const state: SelfReloadState = { from: short(self.from), to: short(sources) };
        pi.events.emit(SELF_RELOAD_EVENT, state);
      }
      replaySelf(self);
    } else if (self) {
      pi.appendEntry(SELF_DONE, { id: self.id });
      summarize(["Self-reload did not complete: the prompt recorded for it was NOT replayed."], [self.text.slice(0, 400)]);
    }
    // A model request carried in the session is applied by this runtime at startup; reload requests still wait for their idle-boundary command.
    model.applyCarried(ctx);
    const carried = pending(ctx);
    if (carried.length) defer(carried, "deferred: recorded in an earlier session; applies at this Pi's next idle boundary");
    // The caller reloaded itself first: this NEW runtime, not the one that was asked, starts the sweep, once.
    const branch = ctx.sessionManager.getBranch() as any[];
    const done = new Set(branch.filter((e) => e.type === "custom" && e.customType === SWEEP_DONE).map((e) => e.data.id));
    const waiting = branch.filter((e) => e.type === "custom" && e.customType === SWEEP && !done.has(e.data.id)).map((e) => e.data as SweepRequest);
    for (const request of waiting) pi.appendEntry(SWEEP_DONE, { id: request.id });
    if (waiting.length && event.reason === "reload" && supported) {
      const last = waiting.at(-1)!;
      void runSweep(ctx, last.previous, last.sourcesChanged === true).catch((error) => ctx.ui.notify(`Pi reload sweep failed: ${reason(error)}`, "error"));
    }
  });
  pi.on("session_shutdown", async () => {
    await hcJson(["label", process.env.HC_TERMINAL_ID!, "pi.resources=", "pi.fingerprint=", "pi.reloaded=", "pi.reload=", "pi.model-control=", "pi.cutover=", "pi.explicit=", "pi.pgid=", "pi.session="]);
    own = undefined;
  });
  pi.on("agent_settled", (_event, ctx) => {
    dispatched = ""; // a fresh idle boundary: retry anything a lost or bailed dispatch left recorded
    selfDispatch = null; // and no self-reload dispatch is in flight at a settled boundary any more
    model.applyModel(ctx);
    void applyNow(ctx);
    // The second trigger point for the same fingerprint: between turns, never during one.
    void selfCheck(ctx).catch((error) => ctx.ui.notify(`Self-reload check failed: ${reason(error)}`, "warning"));
  });
  // A turn start: the prompt was typed for code that is no longer on disk. Consume it (so the turn never starts
  // on stale code), reload, and hand it back from the new runtime as the turn that continues.
  pi.on("input", (event, ctx) => {
    if (!own || !supported || ctx.mode !== "tui" || selfDispatch !== null || reloading) return;
    // A person's prompt before it is expanded; never a queued steer/follow-up and never a replay.
    if (event.source !== "interactive" || event.streamingBehavior) return;
    if (!ctx.isIdle() || ctx.hasPendingMessages()) return;
    // An entry still open here was abandoned by a lost dispatch; its prompt rides along, never dropped.
    const abandoned = abandonSelf(ctx);
    const now = fingerprintOf(ctx);
    // Nothing to reload: the abandoned prompt runs in this turn, ahead of the one just typed.
    if (now.fingerprint === sources) {
      if (!abandoned) return;
      const { text, images } = carried(abandoned, event.text, event.images);
      return { action: "transform" as const, text, ...(images.length ? { images } : {}) };
    }
    if (selfExhausted === now.fingerprint) {
      const { text, images } = carried(abandoned, event.text, event.images);
      return { action: "transform" as const, text, ...(images.length ? { images } : {}) };
    }
    selfExhausted = "";
    const attempts = attemptNumber(abandoned, now.fingerprint);
    const { text, images } = carried(abandoned, event.text, event.images);
    if (attempts > SELF_ATTEMPTS) {
      stopSelf(ctx, now.fingerprint, undefined);
      // Nothing is consumed and nothing is held: this turn runs now on the loaded code.
      return { action: "transform" as const, text, ...(images.length ? { images } : {}) };
    }
    if (!dispatchSelf(ctx, now.fingerprint, text, images, attempts)) return; // the prompt runs now on the loaded code
    return { action: "handled" as const };
  });

  /** Reload this Pi for its recorded typed inbox requests (the private /pi-reload mode). */
  const applyPending = async (ctx: ExtensionCommandContext) => {
    dispatched = "";
    if (!supported || ctx.mode !== "tui") return;
    try {
      // Not applicable now: record why. The next idle boundary retries; never re-dispatch from inside the dispatch.
      if (!ctx.isIdle() || ctx.hasPendingMessages()) {
        const requests = pending(ctx);
        if (requests.length) defer(requests, ctx.isIdle() ? "deferred: waiting for queued messages to finish; applies at its next idle boundary" : "deferred: this Pi is working; applies at its next idle boundary");
        return;
      }
      const accepted: Request[] = [];
      const seen = new Set<string>();
      let resourcePath = "";
      // Requests recorded while this runs (a second queued inbox reload, delivered during an acknowledgement) are answered in the same pass.
      for (let requests = pending(ctx); requests.length; requests = pending(ctx).filter((r) => !seen.has(r.id))) {
        const source = await resourceRevision(ROOT);
        resourcePath = source.resourcePath;
        localChanges = source.resourcesDirty;
        // A background job of its shell stops (SIGTTIN) on the tty replies a reload provokes (task-632): answer instead.
        const groups = ttyGroups();
        // HEAD alone cannot see a settings-only change: compare the sources on disk with the fingerprint this
        // Pi loaded at its last session_start, so such a request reloads instead of answering current.
        const changed = fingerprintOf(ctx).fingerprint !== sources;
        for (const request of requests) {
          seen.add(request.id);
          if (groups.pgid !== groups.foreground) await acknowledge(ctx, request, "not-foreground");
          // Nothing to load: at HEAD with exactly the sources this Pi loaded, so a request for an older revision is current too.
          else if (loaded === source.targetRevision && !changed) await acknowledge(ctx, request, "current");
          // Something to load (HEAD moved, or the sources changed while HEAD stayed put), but this request names
          // a different revision than the one it would load: stale, never reloaded silently to something else.
          else if (source.targetRevision !== request.expected) await acknowledge(ctx, request, "not-reloaded");
          else accepted.push(request);
        }
      }
      if (!accepted.length) return;
      const edits = await editsWhenDirty(resourcePath, localChanges);
      summarize([`Reloading ${own!.label} for ${accepted.map((request) => request.id).join(", ")}.`], [...(edits.length ? [editsWarning(resourcePath, edits)] : []), "Typed inbox request consumed: no model turn for control dispatch. A success is acknowledged silently; only a failure starts a turn on the caller."]);
      await reload(ctx);
    } catch (error) {
      // A session replacement during an acknowledgement makes this runtime's ctx stale; the new runtime owns the request.
      if (isStaleContextError(error)) return;
      // Never silent: name what stopped the apply. The request stays recorded and the next idle boundary retries it, bounded by DEFER_BOUND_MS.
      let ids: string[] = [];
      try { ids = pending(ctx).map((request) => request.id); }
      catch (pendingError) { console.error(`[pi-reload] Could not list pending reload requests: ${reason(pendingError)}`); }
      try {
        summarize([`Reload deferred${ids.length ? ` for ${ids.join(", ")}` : ""}: ${reason(error)}.`], ["The recorded request retries at the next idle boundary; it is answered with an outcome if it still cannot apply."]);
      } catch (recordError) {
        console.error(`[pi-reload] Could not record reload deferral: ${reason(recordError)}`);
      }
    }
    return;
  };

  /**
   * Runs in the caller's runtime that has the newest code: its loaded revision equals HEAD, or the card says it does not.
   * `probe` is set when that caller had to reload because its own loaded sources changed: peers already at HEAD
   * are then asked as well, because a pending settings-only change never moves HEAD.
   */
  const runSweep = async (ctx: ExtensionContext, reloadedFrom: string | null, probe = false) => {
    if (sweeping) return;
    sweeping = true;
    try {
      const inventory = await livePis();
      const source = await resourceRevision(ROOT);
      localChanges = source.resourcesDirty;
      const edits = await editsWhenDirty(source.resourcePath, localChanges);
      const sweep: Sweep = { id: newId("sweep-"), ranFrom: loaded, expected: source.targetRevision, rows: [], down: [], history: [] };
      const detail: string[] = [];
      for (const machine of inventory.machines) {
        if (machine.state !== "connected") sweep.down.push({ name: machine.name, why: "offline" });
        else if (machine.error) detail.push(`${machine.name}: ${machine.error}`);
        if (!machine.history) continue;
        // Only a strictly-behind machine is fast-forwarded, before any reload is requested there; everything else is shown, never forced.
        const pull = await pullBehind(machine);
        if (pull?.ok) {
          for (const peer of inventory.pis) if (peer.core === machine.core) peer.targetRevision = machine.targetRevision;
          sweep.history.push({ machine: machine.name, text: `pulled ${short(pull.from)} → ${short(pull.to)}`, ok: true });
          detail.push(`${machine.name}: ${machine.history}; git pull --ff-only brought its checkout from ${short(pull.from)} to ${short(pull.to)}${pull.to === source.targetRevision ? "" : ` (caller HEAD is ${short(source.targetRevision)})`}.`);
        } else {
          const relation = machine.relation === "unknown" ? "unknown history" : machine.relation;
          sweep.history.push({ machine: machine.name, text: `not pulled (${pull ? `pull failed: ${pull.why}` : relation})` });
          detail.push(`${machine.name}: ${machine.history}; not pulled${pull ? `: ${pull.why}` : ""}. Its Pis reload their own checkout (${short(machine.targetRevision)}).`);
        }
      }
      sent.clear();
      for (const peer of inventory.pis) {
        if (peer.core === own!.core && peer.terminal === own!.terminal) continue;
        const row: Row = { label: peer.label, machine: peer.machine, revision: peer.targetRevision, state: "skipped", note: "" };
        const flags = peer.resourcesDirty ? "local changes present" : "";
        if (peer.shortLived) {
          Object.assign(row, { why: "child/Worker", note: "unsupported short-lived child/Worker; its owner controls its lifecycle" });
        } else if (peer.background) {
          // Stopped, or running as a background job that a reload's tty replies would stop: no request (task-632).
          Object.assign(row, { state: "failed", why: `stopped or a background job (terminal foreground: ${peer.background})`, note: `restart${peer.machine === inventory.localMachine ? "" : ` on ${peer.machine}`}: ${peer.session ? `pi --session ${peer.session}` : "its Pi"}` });
        } else if (peer.error || !peer.targetRevision || !["idle", "done", "working"].includes(peer.status)) {
          Object.assign(row, { why: peer.error ? "unreadable" : peer.status === "unknown" || !peer.targetRevision ? "no revision" : peer.status, note: `skipped ${peer.error ?? peer.status}; rerun when resolved` });
        } else if (peer.loadedRevision === peer.targetRevision && !(probe && peer.reloadCapable)) {
          // At HEAD, and the caller's own sources match what it loaded: nothing this sweep can know is pending here.
          // A peer whose own project `.pi` changed is out of this gap and self-reloads at its own boundary.
          Object.assign(row, { state: "current", note: [`already current (${short(peer.loadedRevision)})`, flags].filter(Boolean).join("; ") });
        } else if (!peer.reloadCapable) {
          Object.assign(row, { why: "needs bootstrap /reload", note: `bootstrap required at ${peer.address} after this version is installed locally: ordinary built-in /reload at its actual idle prompt; no receiver is loaded (reload does not pull code)` });
        } else {
          // A peer already at HEAD is a probe: it reloads only when its own fingerprint changed, and otherwise
          // acknowledges current without reloading and without a model turn.
          const atHead = peer.loadedRevision === peer.targetRevision;
          try {
            const { env } = await sendAgentMessage(ctx, {
              terminal: peer.address, kind: "request", body: `Reload shared Pi resources at your next idle boundary.\nTarget ${peer.targetRevision}; ${atHead ? "probe: reload only if the sources you loaded changed, else answer current; " : ""}typed control, not model instructions.`,
              control: { type: "pi-reload", core: peer.core, terminal: peer.terminal, revision: peer.targetRevision },
            });
            sent.add(env.id);
            const delivered = `request ${env.id} delivered${peer.status === "working" ? "; deferred: it is working and applies at its own idle boundary" : "; applies at its own idle boundary"}`;
            Object.assign(row, { state: "requested", request: env.id, busy: peer.status === "working", note: [atHead ? `at HEAD ${short(peer.loadedRevision)}; probe ${env.id}: reloads only if its own loaded sources changed, else acks current` : delivered, flags].filter(Boolean).join("; ") });
          } catch (error) { Object.assign(row, { state: "failed", why: `request failed: ${reason(error)}`, note: "" }); }
        }
        sweep.rows.push(row);
      }
      if (edits.length) detail.push(`Caller: ${editsWarning(source.resourcePath, edits)}`);
      const stale = loaded !== source.targetRevision;
      sweep.rows.push({
        label: own!.label, machine: inventory.localMachine, revision: source.targetRevision, state: stale ? "failed" : "current",
        ...(stale ? { why: `caller runs ${short(loaded)}, HEAD is ${short(source.targetRevision)}; rerun` } : {}),
        note: !reloadedFrom ? `caller, already current (${short(loaded)})`
          : reloadedFrom !== loaded ? `caller, reloaded first (${short(reloadedFrom)} → ${short(loaded)})`
            : `caller, reloaded first (same HEAD ${short(loaded)}, its own sources changed)`,
      });
      summarize([], detail, sweep);
      notifyIfSettled(ctx);
    } finally { sweeping = false; }
  };

  pi.registerCommand("pi-reload", {
    description: "Reload this Pi first if it is behind HEAD or its own sources changed, then ask every other live Pi to reload through its own inbox receiver; never send keys.",
    getArgumentCompletions: () => null,
    handler: async (args, ctx) => {
      if (args.trim() === APPLY_ARG) { await applyPending(ctx); return; }
      if (args.trim() === SELF_ARG) { await applySelf(ctx); return; }
      if (args.trim()) { ctx.ui.notify("Usage: /pi-reload (no arguments)", "error"); return; }
      if (!supported || ctx.mode !== "tui" || !ctx.isIdle() || ctx.hasPendingMessages()) {
        ctx.ui.notify("Use /pi-reload in a long-lived owner Pi at its idle ordinary prompt, with no pending messages.", "warning"); return;
      }
      const source = await resourceRevision(ROOT);
      localChanges = source.resourcesDirty;
      const edits = await editsWhenDirty(source.resourcePath, localChanges);
      if (edits.length) ctx.ui.notify(editsWarning(source.resourcePath, edits), "warning");
      // HEAD, or the sources on disk, differ from what this Pi loaded: a settings-only change never moves HEAD.
      const sourcesChanged = fingerprintOf(ctx).fingerprint !== sources;
      if (loaded === source.targetRevision && !sourcesChanged) { await runSweep(ctx, null); return; }
      // The caller is behind HEAD (or its own sources changed): reload it first. The session entry is consumed once at the
      // next session_start, where the sweep runs from the new code and, for a source change, also probes peers already at HEAD.
      pi.appendEntry<SweepRequest>(SWEEP, { id: newId("sweep-"), previous: loaded, expected: source.targetRevision, ...(sourcesChanged ? { sourcesChanged: true as const } : {}) });
      await reload(ctx);
      return;
    },
  });

  /**
   * A message an idle Pi is about to turn into a turn, while the sources it loaded no longer match:
   * keep it in its folder for the runtime that loads them (task-751). An idle Pi's next turn is the
   * only turn it gets, so the same self-reload it already runs between turns is started here instead,
   * and the new runtime's own inbox scan delivers that message as its turn. Nothing is unlinked,
   * delivered or recorded by this runtime, so the message is never lost, duplicated or consumed first.
   */
  const keepForReload = (env: Envelope, ctx: ExtensionContext): boolean => {
    if (!own || !supported || ctx.mode !== "tui") return false;
    // Typed controls start no model turn, and a steer belongs to the turn already running.
    if (env.control || !ctx.isIdle() || ctx.hasPendingMessages()) return false;
    // A reload already dispatched or in flight delivers this message from its own session_start scan.
    if (selfDispatch !== null || reloading) return true;
    // A Pi that cannot reload — a background job of its shell, as the typed request path already says —
    // delivers on the loaded code: keeping the message there would leave no event to rescan it.
    const groups = ttyGroups();
    if (groups.pgid !== groups.foreground) return false;
    const now = fingerprintOf(ctx);
    if (now.fingerprint === sources) return false;
    if (selfExhausted === now.fingerprint) return false;
    selfExhausted = "";
    // An entry still open here was abandoned by a lost dispatch: its prompt rides along into this attempt,
    // so it is not held and not dropped. The message kept below is delivered by the new runtime once.
    const abandoned = abandonSelf(ctx);
    const attempts = attemptNumber(abandoned, now.fingerprint);
    if (attempts > SELF_ATTEMPTS) {
      stopSelf(ctx, now.fingerprint, abandoned);
      return false; // the message starts its turn on the loaded code
    }
    const { text, images } = carried(abandoned, "");
    return dispatchSelf(ctx, now.fingerprint, text, images, attempts);
  };

  const deliver = async (env: Envelope, ctx: ExtensionContext): Promise<null | undefined> => {
    const control = env.control;
    if (await model.deliver(env, ctx) === null) return null;
    if (control?.type === "pi-reload-ack") {
      if (acks.has(control.request)) return null; // already recorded
      const branch = ctx.sessionManager.getBranch() as any[];
      const known = sent.has(control.request) || branch.some((e) => e.type === "custom" && e.customType === SUMMARY && e.data?.sweep?.rows?.some((r: Row) => r.request === control.request));
      // A success is always silent, matched or not. A failure is the card's when it matches a sweep; with no card to hold it, it is the ordinary result it is.
      if (!known && !isSuccess(control.outcome)) return undefined;
      recordAck({ request: control.request, outcome: control.outcome, previous: control.previous, loaded: control.loaded, expected: control.expected, dirty: control.dirty, label: env.from.label, machine: env.from.machine });
      if (known) notifyIfSettled(ctx);
      return null;
    }
    if (!control || control.type !== "pi-reload") return undefined;
    if (!own || !supported || control.core !== own.core || control.terminal !== own.terminal || !/^[0-9a-f]{40,64}$/.test(control.revision) || !env.from.core || !env.from.terminal) {
      throw new Error("Misaddressed or malformed typed Pi reload request; no reload scheduled.");
    }
    if (!ctx.sessionManager.getBranch().some((e: any) => e.type === "custom" && e.customType === REQUEST && e.data?.id === env.id)) {
      pi.appendEntry<Request>(REQUEST, { id: env.id, expected: control.revision, previous: loaded, owner: { core: env.from.core, terminal: env.from.terminal, label: env.from.label } });
      summarize([`Reload request ${env.id} for ${own.label} recorded.`], ["Control consumed by the existing inbox: no model turn and no composer input. It applies at this Pi's next idle boundary."]);
    }
    await applyNow(ctx);
    return null;
  };

  return { deliver, keep: keepForReload };
}
