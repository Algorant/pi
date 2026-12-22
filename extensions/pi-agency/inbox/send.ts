import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { isDeepStrictEqual } from "node:util";
import { basename, isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { appendEvent, appendEventLocked, inboxDir, inboxKey, localMachine, newId, splitHeadline, withInboxLock, type Envelope } from "./envelope.ts";
import { hcFind, hcJson, hcMachine, hcMachines, hcText, piBackground } from "../../pi-herdr/core.ts";
import { hcAddress, terminalWho } from "../../../scripts/whois.ts";
import { writeAtomic } from "../state.ts";
import { listHcWorkerRecordsForTask } from "../workers/hc-record.ts";
import { armWake } from "./wake.ts";

export type SendParams = { terminal: string; kind: Envelope["kind"]; body: string; reply_to?: string; interrupt?: boolean; control?: Envelope["control"]; task?: string; state?: Envelope["state"]; check_at?: string };
type VerifiedState = { task: string; authority: "bound" };

export class DropOutcomeError extends Error {
  constructor(readonly outcome: "not-enqueued" | "unknown", message: string) { super(message); }
}

/** A captured extension ctx is invalid after its session was replaced or reloaded. */
export const isStaleContextError = (error: unknown): boolean =>
  error instanceof Error && error.message.startsWith("This extension ctx is stale after session replacement or reload.");

function localDrop(env: Envelope, recordSend: boolean): string {
  if (env.herdraHold !== undefined) throw new DropOutcomeError("not-enqueued", "herdraHold is written only by `inbox hold-reserved`, never sent");
  const file = join(inboxDir(inboxKey(env.to)), `${env.id}.json`);
  let queued = false;
  try {
    return withInboxLock(() => {
      if (existsSync(`${file}.claim`) || existsSync(file)) throw new DropOutcomeError("unknown", `inbox queue entry or claim already exists: ${file}`);
      writeAtomic(file, JSON.stringify(env), 0o644);
      queued = true;
      if (recordSend) appendEventLocked({ op: "send", env });
      return file;
    });
  } catch (error) {
    if (error instanceof DropOutcomeError) throw error;
    throw new DropOutcomeError(queued ? "unknown" : "not-enqueued", error instanceof Error ? error.message : String(error));
  }
}

/** Local queue insertion takes the shared lock before any queue effect and refuses to replace an entry. */
export function dropLocalEnvelope(env: Envelope): string { return localDrop(env, false); }

/**
 * The receiving machine runs these same Pi resources at the same path below
 * its home (normally `.pi/agent`), so its inbox CLI is at this relative path;
 * `hc exec --on` starts in that machine's home.
 */
function peerInboxCli(): string {
  const path = relative(homedir(), fileURLToPath(new URL("../../../scripts/inbox", import.meta.url)));
  if (path.startsWith("..") || isAbsolute(path)) throw new Error(`Pi resources at ${path} are outside the home folder, so no peer path for the inbox CLI exists.`);
  return path;
}

/**
 * Queue an envelope for a native HC terminal: `t7`/a name in this core, or
 * `machine/t7` on a machine from `hc machine ls`. A remote terminal is resolved
 * and dropped by that machine's own core and inbox CLI (`inbox drop`, through
 * native `hc exec --on`), into the same atomic queue its Pi watches.
 * `env.to` is replaced by the resolved recipient; returns where it landed.
 */
export async function dropHcEnvelope(env: Envelope, terminal: string, recordSend = false): Promise<string> {
  if (env.herdraHold !== undefined) throw new DropOutcomeError("not-enqueued", "herdraHold is written only by `inbox hold-reserved`, never sent");
  const slash = terminal.indexOf("/");
  if (slash < 0) {
    env.to = { machine: env.from.machine, ...await hcAddress(terminal) };
    return localDrop(env, recordSend);
  }
  const name = terminal.slice(0, slash);
  const remote = terminal.slice(slash + 1);
  if (!name || !remote || remote.includes("/")) throw new Error(`HC address ${terminal} must be machine/terminal.`);
  const peer = await hcMachine(name);
  env.to = { machine: peer.name, terminal: remote, core: peer.id, label: "" };
  const landed = await remoteDrop(env, true);
  env.to = landed.env.to;
  if (recordSend) {
    try { appendEvent({ op: "send", env }); }
    catch (error) { throw new DropOutcomeError("unknown", `remote enqueue was acknowledged, but the local send journal could not be recorded: ${error}`); }
  }
  return `${peer.name}:${landed.file}`;
}

async function remoteDrop(env: Envelope, allowTerminalResolution = false): Promise<{ env: Envelope; file: string }> {
  const cli = peerInboxCli();
  const payload = JSON.stringify(env);
  try {
    const landed = JSON.parse(await hcText(["exec", "--on", env.to.machine, "-i", "--timeout", "10", "--", cli, "drop"], payload));
    const landedTerminal = landed?.env?.to?.terminal;
    const expectedTo = { ...env.to, label: landed?.env?.to?.label,
      ...(allowTerminalResolution ? { terminal: landedTerminal } : {}) };
    if (typeof landed?.file !== "string" || !landed.file || typeof landedTerminal !== "string" || !landedTerminal
      || !isDeepStrictEqual(landed.env, { ...env, to: expectedTo })) {
      throw new Error("peer drop acknowledgment did not match the exact envelope and allowed address resolution");
    }
    return landed;
  } catch (error) {
    const failure = error instanceof Error ? error.message : String(error);
    // The peer resolves the terminal before it enqueues anything, so its hc not-found is a definite refusal.
    if (/hc get: no terminal "/.test(failure)) throw new DropOutcomeError("not-enqueued", `on ${env.to.machine}: the terminal is closed or does not exist; the message was not queued (${failure})`);
    throw new DropOutcomeError("unknown", `on ${env.to.machine}: remote drop outcome unknown after invocation: ${error instanceof Error ? error.message : error}`);
  }
}

/** Queue the exact reserved native address. Never resolve a route again into a different core. */
export async function dropResolvedEnvelope(env: Envelope): Promise<void> {
  if (env.to.core === env.from.core) {
    const live = await hcAddress(env.to.terminal);
    if (live.core !== env.to.core || live.terminal !== env.to.terminal) throw new Error("reserved recipient no longer matches the live terminal");
    dropLocalEnvelope(env);
    return;
  }
  const landed = await remoteDrop(env);
  env.to = landed.env.to;
}

/**
 * An unqualified recipient: what hc itself resolves (an address or name) always wins. Only when hc answers
 * a definitive not_found is it read as a project name, the target being that project's one live Ceph on
 * this core: whois's terminal rule (a pi in its space's `main` tab, `kind` ceph), the project compared
 * without case as the app space's name is. A machine/terminal address is never reinterpreted, nor is any
 * other hc failure (an unreachable core, a gone terminal): those fail as before. Several Cephs match, or
 * `hc ls` failing, is an error naming the cause, never a guess.
 */
export async function resolveRecipient(terminal: string): Promise<string> {
  if (terminal.includes("/")) return terminal;
  try {
    await hcJson(["get", terminal]);
    return terminal;
  } catch (error) {
    if ((error as { kind?: string }).kind !== "not_found") throw error;
    const project = terminal.toLowerCase();
    let listed;
    try { listed = await hcJson(["ls", "--json"]); }
    catch (lsError) { throw new Error(`${error instanceof Error ? error.message : error}; as a project name it could not be looked up (${lsError instanceof Error ? lsError.message : lsError}).`); }
    if (!Array.isArray(listed?.terminals)) throw new Error(`${error instanceof Error ? error.message : error}; as a project name it could not be looked up (hc ls returned no terminal list).`);
    const cephs: string[] = [];
    for (const entry of listed.terminals) {
      const where = typeof entry?.where === "string" ? entry.where : "";
      if (entry.state !== "live" || typeof entry.address !== "string" || entry.address.includes("/") || entry.agent !== "pi" || !where.endsWith(" / main")) continue;
      if (where.slice(0, -" / main".length).toLowerCase() !== project) continue;
      const who = terminalWho(await hcJson(["get", entry.address]));
      if (who.kind === "ceph") cephs.push(entry.address);
    }
    if (cephs.length === 1) return cephs[0]!;
    if (cephs.length > 1) throw new Error(`hc get: no terminal "${terminal}", and ${cephs.length} Cephs match project ${terminal} (${cephs.join(", ")}); send to one by address.`);
    throw error;
  }
}

/** A recipient's current hc status: hc's own state word (idle, working, done, blocked, error), `none`, `gone`, `background` (its Pi no longer owns the terminal) or `unknown`. */
export type TargetStatus = { route: string; state: string; kind?: string; msg?: string };

/**
 * Read once, now, from the recipient's own core (`machine/terminal` for another machine, found by its
 * core id in hc machine ls): what its Pi is doing decides when a queued message is delivered.
 * A recipient that never resolved to a core has no hc status (undefined).
 */
export async function targetStatus(to: Envelope["to"], ownCore: string): Promise<TargetStatus | undefined> {
  if (!to.core) return undefined; // a send that never resolved its recipient
  let route = to.terminal;
  try {
    if (to.core !== ownCore) {
      const machine = (await hcMachines()).find((entry) => entry.id === to.core);
      if (!machine) return { route: `${to.machine}/${to.terminal}`, state: "unknown", msg: `no machine in hc machine ls has core ${to.core}` };
      route = `${machine.name}/${to.terminal}`;
    }
    const found = await hcFind(route);
    if (!found || found.state !== "live") return { route, state: "gone" };
    // hc's status word is the Pi's last report; a stopped or backgrounded Pi keeps reporting idle/done (task-632).
    const foreground = piBackground(found);
    if (foreground) return { route, state: "background", msg: `terminal foreground: ${foreground}` };
    const status = found.status;
    if (!status?.state) return { route, state: "none" };
    return { route, state: status.state, ...(status.kind ? { kind: status.kind } : {}), ...(status.msg ? { msg: status.msg } : {}) };
  } catch (error) {
    return { route, state: "unknown", msg: error instanceof Error ? error.message : String(error) };
  }
}

/** `blocked (permission: Allow edit?)`, `working`, `gone`, `reporting no hc status`: reads after "is". */
export const statusText = (status: TargetStatus) => status.state === "none" ? "reporting no hc status"
  : `${status.state}${status.kind || status.msg ? ` (${[status.kind, status.msg].filter(Boolean).join(": ")})` : ""}`;

type InterruptOutcome = { state: "stopped" | "idle" | "unconfirmed"; detail: string };
type InterruptObservation = { key: string; outcome: string };

function statusState(record: any): string | undefined {
  return typeof record?.status?.state === "string" ? record.status.state : undefined;
}

function shortObservation(value: string): string {
  const oneLine = value.replace(/\s+/g, " ").trim();
  return oneLine.length > 120 ? `${oneLine.slice(0, 117)}...` : oneLine;
}

/** What the recipient's status means for a message just queued for it. */
export function deliveryHint(status: TargetStatus, interruptOutcome?: InterruptOutcome): string {
  if (interruptOutcome?.state === "stopped") return `stopped it (${interruptOutcome.detail}) and queued; it reads this as its next turn`;
  if (interruptOutcome?.state === "idle") return `it was idle (${interruptOutcome.detail}); queued; it delivers now`;
  if (interruptOutcome?.state === "unconfirmed") return `stop not confirmed: ${interruptOutcome.detail}; queued; ${status.state === "idle" || status.state === "done" ? "it delivers now" : "it will deliver when the recipient can receive it"}`;
  switch (status.state) {
    case "idle": case "done": return "it delivers now and starts a turn";
    case "working": return "it is held until that turn ends and then starts the next turn";
    case "blocked": return "it waits until that is answered";
    case "none": return "no Pi status is reported there; it waits until a Pi runs";
    case "gone": return "the terminal is gone; nothing will deliver it";
    case "background": return "its Pi is stopped or a background job of its shell; it waits until that Pi is restarted";
    default: return "its delivery state is unknown";
  }
}

/** Why `check_at` is refused, or undefined. A bare date means 9 am that day in this sender's local time; a time needs its offset. */
function checkAtError(value: string): string | undefined {
  const match = /^(\d{4})-(\d{2})-(\d{2})(?:T(\d{2}):(\d{2})(?::(\d{2})(?:\.\d+)?)?(Z|[+-](\d{2}):(\d{2})))?$/.exec(value);
  const shape = `check_at "${value}" must be a real date, YYYY-MM-DD, or an ISO 8601 time with an offset (2027-01-05T15:00+01:00).`;
  if (!match) return shape;
  const year = Number(match[1]), month = Number(match[2]), day = Number(match[3]);
  const hour = Number(match[4] ?? 0), minute = Number(match[5] ?? 0), second = Number(match[6] ?? 0);
  const date = new Date(0);
  date.setUTCHours(0, 0, 0, 0);
  date.setUTCFullYear(year, month - 1, day);
  const validDate = date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day;
  const offsetHour = Number(match[8] ?? 0), offsetMinute = Number(match[9] ?? 0);
  if (!validDate || hour > 23 || minute > 59 || second > 59 || offsetHour > 23 || offsetMinute > 59) return shape;
  let due: number;
  if (match[4] === undefined) {
    const local = new Date(0);
    local.setHours(9, 0, 0, 0);
    local.setFullYear(year, month - 1, day);
    due = local.getTime();
  } else {
    due = Date.parse(value);
    if (!Number.isFinite(due)) return shape;
  }
  if (due <= Date.now()) return `check_at "${value}" is not in the future (a bare date means 9 am local that day); give a later date or time.`;
  return undefined;
}

/** The single durable send path, shared by agent_send and other extension callers. */
export async function sendAgentMessage(context: ExtensionContext, params: SendParams, verifiedState?: VerifiedState): Promise<{ env: Envelope; file: string; interruptOutcome?: InterruptOutcome; rebound?: string }> {
  if (!params.terminal) throw new Error("agent_send requires terminal: an HC terminal id/name or machine/terminal.");
  if (params.task !== undefined && !/^[^:\s]+:task-[0-9]+$/.test(params.task)) throw new Error('task must match <board>:<task-N>, e.g. "home:task-16".');
  if (params.state !== undefined && !["working", "delivered", "blocked", "done", "pending"].includes(params.state)) throw new Error('state must be "working", "delivered", "blocked", "done", or "pending".');
  if (params.state === "pending") {
    const first = params.body.split(/\r?\n/, 1)[0] ?? "";
    const cut = first.lastIndexOf(" · ");
    if (cut < 0 || !first.slice(0, cut).trim() || !first.slice(cut + 3).trim()) throw new Error('state pending requires a first-line note "<what it waits for> · <who owes it>".');
  }
  if (params.check_at !== undefined) {
    if (params.state !== "pending") throw new Error("check_at is accepted only with state pending.");
    const refusal = checkAtError(params.check_at);
    if (refusal) throw new Error(refusal);
  }
  if (params.state === "blocked" && !params.body.split(/\r?\n/, 1)[0]?.trim()) throw new Error("state blocked requires a non-empty first-line note naming the action and who owes it.");
  if (!process.env.HC_TERMINAL_ID) throw new Error("agent_send requires a Pi running in an HC terminal (HC_TERMINAL_ID is unset).");
  // Capture plain session metadata before any await: a reload or session replacement during the HC
  // calls makes the captured ctx stale, and reading it afterwards throws. An already-stale ctx still
  // has enough to route the message, so only its optional metadata is omitted.
  let session: string | undefined;
  let percent: number | undefined;
  try {
    session = context.sessionManager.getSessionId();
    percent = context.getContextUsage()?.percent;
  } catch (error) {
    if (!isStaleContextError(error)) throw error;
  }
  const [own, self] = await Promise.all([hcAddress(process.env.HC_TERMINAL_ID), hcJson(["get", process.env.HC_TERMINAL_ID])]);
  const senderTask = typeof self.labels?.task === "string" && /^[^:\s]+:task-[0-9]+$/.test(self.labels.task) ? self.labels.task : undefined;
  let stateAuthority: "bound" | "ceph" | undefined;
  if (params.state !== undefined) {
    const taskKey = verifiedState?.task ?? senderTask ?? params.task;
    const boundToTask = taskKey !== undefined && senderTask === taskKey;
    if (verifiedState) {
      if (params.task !== verifiedState.task) throw new Error("Verified task-state notice must use the bound child's exact task label.");
      stateAuthority = verifiedState.authority;
    } else {
      if (boundToTask) {
        stateAuthority = "bound";
      }
      const who = terminalWho(self);
      let cephWorksDirectly = false;
      if (!boundToTask && params.task && who.kind === "ceph" && basename(resolve(self.cwd ?? "")) === params.task.slice(0, params.task.indexOf(":"))) {
        const taskId = params.task.slice(params.task.indexOf(":") + 1);
        const records = await listHcWorkerRecordsForTask(taskId);
        const taskWorkers = records.filter((record) => record.taskId === taskId && record.child &&
          (record.taskKey === params.task || `${basename(resolve(record.integration.repoKey, ".."))}:${record.taskId}` === params.task));
        const liveChildren = await Promise.all(taskWorkers.map(async (record) => {
          try {
            let route = record.child!.terminal;
            if (record.child!.core !== own.core) {
              const machine = (await hcMachines()).find((entry) => entry.id === record.child!.core);
              if (!machine) return true;
              route = `${machine.name}/${route}`;
            }
            const child = await hcFind(route);
            return child ? child.state === "live" : false;
          } catch { return true; }
        }));
        cephWorksDirectly = !liveChildren.some(Boolean);
        if (cephWorksDirectly) stateAuthority = "ceph";
      }
    }
    if (!stateAuthority) throw new Error(`Only the agent doing the work sets state for a task, and this terminal is ${senderTask ? `bound to ${senderTask}` : "not bound to any task (no hc task= label)"}${senderTask && params.task ? ` (not ${params.task})` : ""}. Resend the same message without \`state\`: task-free senders and owners delegating the task (a Ceph with live Workers, a manus starter, Herdra) omit it. Task, kind and body still route, and nothing is bound automatically.`);
  }
  const target = await resolveRecipient(params.terminal);
  const machine = localMachine();
  // The sender's own hc `task=` label is the authoritative default for task routing.
  const task = verifiedState?.task ?? senderTask;
  const env: Envelope = {
    v: 1, id: newId(), at: new Date().toISOString(), kind: params.kind, reply_to: params.reply_to ?? null,
    from: { machine, ...own, ...(session !== undefined ? { session } : {}), ...(typeof percent === "number" ? { context: Math.round(percent) } : {}) },
    to: { machine, terminal: target, core: "", label: "" },
    body: splitHeadline(params.body),
    ...(params.control ? { control: params.control } : {}),
    ...(params.interrupt ? { interrupt: true } : {}),
    ...((task ?? params.task) ? { task: task ?? params.task } : {}),
    ...(params.state ? { state: params.state, stateVerified: true, stateAuthority: stateAuthority! } : {}),
    ...(params.check_at !== undefined ? { checkAt: params.check_at } : {}),
  };
  let interruptOutcome: InterruptOutcome | undefined;
  let rebound: string | undefined;
  if (params.kind === "request" && params.task && !target.includes("/")) {
    try {
      const recipient = await hcJson(["get", target]);
      // Only a task-bound child (a Worker or manus carrying its own task= label) is rebound; a Ceph works
      // many tasks on its board and binding it to one would refuse its state on the others (task-900).
      const starter = recipient.labels?.kind === "ceph" || typeof recipient.labels?.task !== "string" ? undefined : recipient.labels.starter;
      const senderRoute = `${machine}/${own.terminal}`;
      const isStarter = typeof starter === "string" && (starter === own.terminal || starter === self.name || starter === senderRoute ||
        (starter.includes("/") ? starter === senderRoute || starter === `${machine}/${self.name}` : (await hcFind(starter))?.address === own.terminal));
      if (isStarter && recipient.labels?.task !== params.task) {
        await hcText(["label", target, `task=${params.task}`]);
        rebound = ` Rebound ${target} to ${params.task}.`;
      }
    } catch {
      // A recipient that cannot be addressed and labelled locally still receives the message normally.
    }
  }
  if (params.interrupt) {
    let before: string | undefined;
    let beforeError: string | undefined;
    try { before = statusState(await hcJson(["get", target, "--json"], 3_000)); }
    catch (error) { beforeError = error instanceof Error ? error.message : String(error); }

    let observed: InterruptObservation | undefined;
    let interruptError: string | undefined;
    try {
      const raw = await hcText(["interrupt", target, "--json", "--timeout", "3"], undefined, 3_500);
      const parsed = JSON.parse(raw);
      if (typeof parsed?.key !== "string" || typeof parsed?.outcome !== "string") throw new Error("hc interrupt JSON omitted key or outcome");
      observed = { key: parsed.key, outcome: parsed.outcome };
    } catch (error) {
      interruptError = error instanceof Error ? error.message : String(error);
    }

    let after: string | undefined;
    let afterError: string | undefined;
    try { after = statusState(await hcJson(["get", target, "--json"], 3_000)); }
    catch (error) { afterError = error instanceof Error ? error.message : String(error); }

    const detail = shortObservation(observed ? `key=${observed.key}, outcome=${observed.outcome}` : `hc interrupt failed: ${shortObservation(interruptError ?? "invalid JSON observation")}`);
    if (before && before !== "working") {
      interruptOutcome = { state: "idle", detail: shortObservation(`${before} (${detail})`) };
    } else if (before === "working" && after && after !== "working") {
      interruptOutcome = { state: "stopped", detail: shortObservation(`${before} → ${after} (${detail})`) };
    } else {
      const states = `${before ?? `unknown${beforeError ? ` (${shortObservation(beforeError)})` : ""}`} → ${after ?? `unknown${afterError ? ` (${shortObservation(afterError)})` : ""}`}`;
      interruptOutcome = { state: "unconfirmed", detail: shortObservation(`${states} (${detail})`) };
    }
  }
  let file: string;
  try {
    file = await dropHcEnvelope(env, target, true);
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    if (error instanceof DropOutcomeError && error.outcome === "unknown") {
      throw new Error(`Outcome unknown to terminal ${target}; do not resend; inspect inbox ${env.id}: ${reason}`);
    }
    throw new Error(`Message ${env.id} was not enqueued for terminal ${target}: ${reason}`);
  }
  armWake(env, "sender");
  return { env, file, ...(interruptOutcome ? { interruptOutcome } : {}), ...(rebound ? { rebound } : {}) };
}
