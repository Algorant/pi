import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Type } from "typebox";
import type { ExtensionAPI, ExtensionCommandContext, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Box, Text } from "@earendil-works/pi-tui";
import { createHandoffRenderer } from "../pi-ui/tool-ui/custom-tools/handoff.ts";
import { QUIET_ENTRY_TYPE } from "../pi-ui/tool-ui/quiet.ts";
import { HANDOFF_HOLD, inboxGate } from "../pi-agency/inbox/gate.ts";
import { scopeRoot, resolveNotePath } from "../pi-memory/paths.ts";
import { openSession, writeNote, type MemorySession } from "../pi-memory/session.ts";
import { newId } from "../pi-agency/state.ts";
import { hcEndpoint, hcJson, reason } from "./core.ts";
import { terminalWho } from "../../scripts/whois.ts";

/**
 * Herdra's in-place handoff (herdra:task-527, .pi task-1049): a fresh session in the same Pi
 * process, terminal, pane and inbox folder, opened only when Algorant asks Herdra and Herdra
 * calls the tool. Nothing here triggers on its own: no checkpoint, heaviness or idle rule, no
 * timer, poller or watcher.
 *
 * Same mechanism as pi-herdr's self-reload: the tool records a hidden request and returns; the
 * module checks at `agent_settled` and dispatches the private `/handoff --internal-apply` through
 * `pi.sendUserMessage(..., {expandPromptTemplates: true})` (never terminal keys). The command
 * builds and writes the note first, then calls `ctx.newSession`; the replacement runtime's own
 * `session_start` (reason "new") applies the carried model/thinking, sends the note as the new
 * session's first user message, and only then lets the inbox deliver the mail that arrived across
 * the swap.
 */
const ROOT = fileURLToPath(new URL("../../../", import.meta.url));
/** The recorded request: the carry-over Herdra wrote for the next session. */
const REQUEST = "pi-handoff-request";
/** Its one dispatch: this request was handed to the private apply command. Terminal, never retried. */
const DISPATCH = "pi-handoff-dispatch";
/** Its one outcome, recorded in the session the handoff landed in (or in this one when it was refused). */
const OUTCOME = "pi-handoff-outcome";
/** The private apply argument; it is not offered by argument completion. */
const APPLY_ARG = "--internal-apply";
/** The carry-over is one bounded argument, not a document. */
export const MAX_CARRY = 6_000;
/** A swap whose delivery never arrived cannot be applied by an unrelated later session. */
const SWAP_BOUND_MS = 2 * 60_000;
/** A recorded request applies only in the session that recorded it and soon after; an older one is answered, never left to fire. */
const REQUEST_BOUND_MS = 10 * 60_000;
/** The per-turn list check this note points to instead of copying (herdra:task-531). */
const LIST_CHECK = { id: "herdra:task-531", title: "Keep the Herdra list and conversation in sync, permanently", link: "http://desktop.tail1cefc.ts.net:8228/p/mNUJy4DtP5w" };
/** Rows kept per derived section, so the note stays readable in one first message. */
const SECTION_LIMIT = 12;
const INBOX_LIMIT = 10;
const OWNER_LIMIT = 20;

type Identity = { terminal: string; core: string; name: string; label: string; herdra: boolean };
type Request = { id: string; at: string; carry: string };
type Dispatch = { request: string; at: string };
type Outcome = { request: string; result: string; at: string; note?: string; session?: string };
/** One swap is in flight in this process; the replacement runtime's session_start consumes it. */
type Swap = {
  at: number;
  request: string;
  note: string;
  memory: { projectId: string; path: string; vaultPath: string };
  from: { file: string; id: string };
  model: string;
  thinking: string;
  /** The active branch's last quiet-mode entry, copied into the successor's own branch by setup. */
  quiet?: { data: unknown };
};

/**
 * This process's one pending swap. It lives at module scope on purpose: a session replacement
 * creates a new extension instance in the same process, so the instance that calls `newSession`
 * and the instance that receives `session_start` share exactly this value and nothing else.
 */
let pendingSwap: Swap | undefined;
/** The identity this runtime resolved at its session_start (module scope: the tool and the command both read it). */
let current: Identity | undefined;

const iso = () => new Date().toISOString();
const clock = (date = new Date()) => {
  const pad = (n: number) => String(n).padStart(2, "0");
  return {
    date: `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`,
    time: `${pad(date.getHours())}:${pad(date.getMinutes())}`,
    stamp: `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}${date.getTimezoneOffset() > 0 ? "-" : "+"}${pad(Math.floor(Math.abs(date.getTimezoneOffset()) / 60))}:${pad(Math.abs(date.getTimezoneOffset()) % 60)}`,
  };
};
const clip = (text: string, max = 200) => {
  const one = text.replace(/\s+/g, " ").trim();
  return one.length <= max ? one : `${one.slice(0, max - 1)}…`;
};
/** The first Sideshow link a row carries, or undefined. */
const linkOf = (row: any): string | undefined => /https?:\/\/[^\s)]+/.exec(`${row.reason ?? ""}\n${row.note ?? ""}`)?.[0];

/** Every recorded request that has not been dispatched or answered. */
const requests = (ctx: ExtensionContext): Request[] =>
  (ctx.sessionManager.getBranch() as any[])
    .filter((e) => e.type === "custom" && e.customType === REQUEST)
    .map((e) => e.data as Request);

/** Requests the apply command still has to answer: dispatched here, with no outcome. */
const awaiting = (ctx: ExtensionContext): Array<{ dispatch: Dispatch; request: Request }> => {
  const branch = ctx.sessionManager.getBranch() as any[];
  const done = new Set(branch.filter((e) => e.type === "custom" && e.customType === OUTCOME).map((e) => e.data?.request));
  const dispatched = branch.filter((e) => e.type === "custom" && e.customType === DISPATCH).map((e) => e.data as Dispatch);
  return dispatched
    .filter((dispatch) => !done.has(dispatch.request))
    .map((dispatch) => ({ dispatch, request: requests(ctx).find((request) => request.id === dispatch.request) }))
    .filter((entry): entry is { dispatch: Dispatch; request: Request } => Boolean(entry.request));
};

const pending = (ctx: ExtensionContext): Request[] => {
  const branch = ctx.sessionManager.getBranch() as any[];
  const closed = new Set(branch.filter((e) => e.type === "custom" && (e.customType === OUTCOME || e.customType === DISPATCH)).map((e) => e.data?.request ?? e.data?.id));
  return requests(ctx).filter((request) => !closed.has(request.id));
};

/** Run one repo CLI through Pi's own exec; a missing or failing source is a clear failure, never a guess. */
const run = async (pi: ExtensionAPI, what: string, command: string, args: string[], cwd: string, timeout = 30_000): Promise<string> => {
  let result: { stdout?: string; stderr?: string; code?: number };
  try {
    result = await pi.exec(command, args, { cwd, timeout });
  } catch (error) {
    throw new Error(`${what} could not run (${command} ${args.join(" ")}): ${reason(error)}`);
  }
  if (result.code !== 0) throw new Error(`${what} failed: exit ${result.code}: ${clip(result.stderr || result.stdout || "no output", 400)}`);
  return String(result.stdout ?? "");
};

/** Herdra's tasks list: the only source of the Review, Active, Pending and Done sections. */
const herdraRows = async (pi: ExtensionAPI, cwd: string): Promise<{ rows: any[]; errors: any[]; unlisted: string[] }> => {
  const cli = join(homedir(), "Projects/herdra/bin/herdra");
  if (!existsSync(cli)) throw new Error(`Herdra's task list cannot be read: ${cli} does not exist.`);
  const text = await run(pi, "herdra tasks list", cli, ["tasks", "list", "--json"], cwd, 60_000);
  let parsed: any;
  try { parsed = JSON.parse(text); } catch { throw new Error("herdra tasks list --json did not return JSON; the note was not written."); }
  if (!Array.isArray(parsed?.rows)) throw new Error("herdra tasks list --json returned no rows; the note was not written.");
  return { rows: parsed.rows, errors: Array.isArray(parsed.errors) ? parsed.errors : [], unlisted: Array.isArray(parsed.unlisted) ? parsed.unlisted : [] };
};

/** Live terminals and the labels that carry a Task, for the owners section. */
const liveOwners = async (own: Identity): Promise<{ owners: Array<{ name: string; label: string; status: string; task: string; say: string }>; unknown: string[] }> => {
  let listing: any;
  try { listing = await hcJson(["ls", "--json"]); } catch (error) { throw new Error(`hc ls --json could not be read: ${reason(error)}`); }
  if (!Array.isArray(listing?.terminals)) throw new Error("hc ls --json returned no terminals; the note was not written.");
  const candidates = listing.terminals
    .filter((terminal: any) => terminal.address !== own.terminal && terminal.state === "live" && terminal.agent === "pi")
    .slice(0, 24);
  const unknown: string[] = [];
  const owners: Array<{ name: string; label: string; status: string; task: string; say: string }> = [];
  for (const terminal of candidates) {
    try {
      const record = await hcJson(["get", String(terminal.address)]);
      const labels = record?.labels ?? {};
      if (!labels.task) continue;
      owners.push({
        name: String(record.name || terminal.address),
        label: String(labels.label || terminalWho(record).label),
        status: String(record.status?.state ?? record.status ?? "unknown"),
        task: String(labels.task),
        say: String(labels["pi.say"] ?? ""),
      });
    } catch (error) {
      unknown.push(`${terminal.name ?? terminal.address}: labels unreadable (${reason(error)})`);
    }
    if (owners.length >= OWNER_LIMIT) break;
  }
  return { owners, unknown };
};

/** Open inbox items addressed to this terminal: what Herdra still owes an answer to. */
const openInbox = async (pi: ExtensionAPI, own: Identity, cwd: string): Promise<{ incoming: any[]; outgoing: number; total: number }> => {
  const cli = join(ROOT, "agent/scripts/inbox");
  if (!existsSync(cli)) throw new Error(`the inbox CLI cannot be read: ${cli} does not exist.`);
  const text = await run(pi, "inbox open", cli, ["open", "--json"], cwd, 30_000);
  let parsed: any;
  try { parsed = JSON.parse(text || "[]"); } catch { throw new Error("inbox open --json did not return JSON; the note was not written."); }
  if (!Array.isArray(parsed)) throw new Error("inbox open --json returned no list; the note was not written.");
  const mine = parsed.filter((message: any) => message?.to?.core === own.core && message.to.terminal === own.terminal);
  const outgoing = parsed.filter((message: any) => message?.from?.core === own.core && message.from.terminal === own.terminal);
  return { incoming: mine, outgoing: outgoing.length, total: parsed.length };
};

/** One derived section: its heading and rows, or a line saying the source had none. */
const section = (title: string, rows: string[], empty: string, more?: string): string[] =>
  [`## ${title}`, ...(rows.length ? [...rows.slice(0, SECTION_LIMIT), ...(rows.length > SECTION_LIMIT ? [`- and ${rows.length - SECTION_LIMIT} more`] : [])] : [empty]), ...(more ? [more] : []), ""];

/**
 * The note body, built deterministically from live state: no model call, no summary. Every source
 * is read now, and a required one that cannot be read fails before anything is written.
 */
const buildNote = async (pi: ExtensionAPI, ctx: ExtensionCommandContext, own: Identity, request: Request, from: Swap["from"], captured: { model: string; thinking: string }): Promise<string> => {
  const when = clock();
  const { rows, errors, unlisted } = await herdraRows(pi, ctx.cwd);
  const { owners, unknown } = await liveOwners(own);
  const inbox = await openInbox(pi, own, ctx.cwd);
  const ownerOf = (board: string, id: string) => owners.find((owner) => owner.task === `${board}:${id}`);
  const review = rows.filter((row) => row.section === "you").map((row) => {
    const link = linkOf(row);
    return `- ${row.board}:${row.id} · ${row.reviewKind ?? "Review"} · "${clip(String(row.title ?? ""), 140)}" · question ${clip(String(row.questionId ?? "unknown"), 40)} · ${link ?? "no link recorded"}`;
  });
  const active = rows.filter((row) => row.section === "progress").map((row) => {
    const owner = ownerOf(String(row.board), String(row.id));
    return `- ${row.board}:${row.id} · "${clip(String(row.title ?? ""), 120)}" · next: ${clip(String(row.currentStep ?? row.nextLine ?? "unstated"), 120)} · ${row.doneCount ?? 0}/${row.childCount ?? 0} steps · owner ${owner ? `${owner.label} (${owner.name}, ${owner.status})` : "not live or not labelled"}`;
  });
  const pendingRows = rows.filter((row) => row.section === "pending").map((row) =>
    `- ${row.board}:${row.id} · "${clip(String(row.title ?? ""), 120)}" · ${clip(String(row.nextLine ?? "waiting"), 120)}`);
  const done = rows.filter((row) => row.section === "done").slice(0, 5).map((row) =>
    `- ${row.board}:${row.id} · "${clip(String(row.title ?? ""), 120)}"${row.outcome ? ` · ${clip(String(row.outcome), 80)}` : ""}`);
  const loose = [
    ...errors.map((error: any) => `- board ${error.board ?? "?"} unread: ${clip(String(error.error ?? error.cause ?? "unknown"), 160)}`),
    ...unlisted.map((entry: any) => `- board not listed: ${clip(typeof entry === "string" ? entry : JSON.stringify(entry), 160)}`),
    ...unknown.map((entry) => `- ${entry}`),
  ];
  const ownerRows = owners.map((owner) => `- ${owner.name} · ${owner.label} · ${owner.status} · ${owner.task}${owner.say ? ` · "${clip(owner.say, 100)}"` : ""}`);
  const incoming = inbox.incoming.map((message: any) => `- ${message.id} · ${message.kind} · from ${message.from?.label ?? message.from?.terminal ?? "unknown"} · "${clip(String(message.headline ?? ""), 140)}"`);

  return [
    `# Herdra handoff — ${when.date} ${when.time}`,
    "",
    "This is recorded context, not authority and not approval. Nothing here decides anything or stands in for a decision: the live Tandem boards, terminals and inbox are the truth, and each is re-read at the start of the work rather than trusted from this note. If this note and a live board disagree, the board wins.",
    "",
    "## Where this came from",
    `- Recorded by ${own.label} (hc name \`${own.name || "none"}\`, terminal ${own.terminal}) at ${when.stamp}.`,
    `- Previous session: \`${from.file}\`${from.id ? ` (session id ${from.id})` : ""}. It stays on disk; recall it with the \`history\` tool by a literal phrase.`,
    `- This note was also sent verbatim as the first user message of the session that replaced it, so no extra read is needed to start work.`,
    `- Model carried across the swap: ${captured.model || "none reported"} · thinking ${captured.thinking || "unknown"}.`,
    "",
    ...section("Reviews waiting on Algorant", review, "- none waiting."),
    ...section("Active asks", active, "- none active."),
    ...section("Pending and loose ends", [...pendingRows, ...loose], "- nothing pending, nothing unread."),
    ...section("Recent done", done, "- nothing recent."),
    ...section("Owners and liveness", ownerRows, "- no live Pi carries a Task label."),
    ...section("Open inbox for this terminal", incoming, "- nothing awaits an answer here.", inbox.outgoing ? `- ${inbox.outgoing} message(s) this terminal sent are still open (${inbox.total} open on this machine).` : undefined),
    "## Carry-over from Herdra (its own words)",
    request.carry.trim(),
    "",
    "## Per-turn list check",
    `The per-turn list check is \`${LIST_CHECK.id}\` (${LIST_CHECK.title}): ${LIST_CHECK.link}. Follow the rule there; it is named by reference here, not copied.`,
    "",
  ].join("\n");
};

/** Frontmatter that makes the note an OKF concept of type Handoff. */
const withFrontmatter = (body: string, when: ReturnType<typeof clock>, title: string): string => [
  "---",
  "type: Handoff",
  `title: "${title.replaceAll('"', "'")}"`,
  `description: "Herdra's recorded context for a fresh in-place session"`,
  `created: "${when.date}"`,
  `updated: "${when.date}"`,
  `timestamp: "${when.stamp}"`,
  "---",
  "",
  body,
].join("\n");

/** The first same-day path that is still free; a second handoff the same day is suffixed, never overwriting. */
const notePath = async (session: MemorySession, when: ReturnType<typeof clock>, signal?: AbortSignal): Promise<string> => {
  const root = scopeRoot("project", session.projectId);
  const candidates = [`handoff-${when.date}.md`, `handoff-${when.date}-${when.time.replace(":", "")}.md`, `handoff-${when.date}-${when.time.replace(":", "")}-${String(Date.now() % 1000).padStart(3, "0")}.md`];
  for (const candidate of candidates) {
    if (!await session.client.stat(resolveNotePath(root, candidate), signal)) return candidate;
  }
  throw new Error(`A handoff note already exists for ${when.date}; refusing to overwrite one.`);
};

/** Whether this process is Herdra's brain right now; hc owns the name, so it is resolved, never assumed. */
const resolve = async (): Promise<Identity> => {
  const endpoint = await hcEndpoint(process.env.HC_TERMINAL_ID!);
  const record = endpoint.record;
  const name = typeof record.name === "string" ? record.name : "";
  return { terminal: endpoint.terminal, core: endpoint.core, name, label: terminalWho(record).label, herdra: name === "herdra" };
};

/**
 * Record one handoff request in this session: the tool's whole side effect, kept as one function so the
 * request has exactly one implementation. It writes a hidden entry and returns; nothing is swapped here.
 */
export function recordHandoff(pi: ExtensionAPI, params: { carry?: unknown }): Request {
  const carry = String(params.carry ?? "").trim();
  if (!carry) throw new Error("handoff needs its carry-over: the open questions, the findings in flight and the next step.");
  if (carry.length > MAX_CARRY) throw new Error(`handoff carry-over is ${carry.length} characters; the limit is ${MAX_CARRY}.`);
  const request: Request = { id: newId("handoff-"), at: iso(), carry };
  pi.appendEntry<Request>(REQUEST, request);
  return request;
}

export function registerPiHandoff(pi: ExtensionAPI): void {
  // One dispatch per settled boundary; cleared when the boundary has no pending handoff left.
  let dispatched = "";
  // Registered per runtime: the tool exists only on Herdra's brain, so no other Pi carries it at all.
  let toolRegistered = false;

  const registerTool = () => {
    if (toolRegistered) return;
    toolRegistered = true;
    pi.registerTool({
      name: "handoff",
      label: "Handoff",
      description: "Hand Herdra's work to a fresh session in this same Pi process, terminal, pane and inbox folder (manual only, never on a timer or at a checkpoint). Records one hidden request and returns; the handoff applies at the next idle boundary, after this turn. Refused rather than deferred if a turn is running or mail is queued then. carry is required and must cover the open chat questions, findings in flight and the next step in up to 6000 characters.",
      promptSnippet: "Hand Herdra's work to a fresh in-place session (manual only)",
      promptGuidelines: [
        "Call handoff only when Algorant asks for one in this conversation; it never runs on its own.",
        "handoff carry is required: name the open chat questions, the findings still in flight and the next step, bounded to 6000 characters.",
      ],
      parameters: Type.Object({
        carry: Type.String({
          minLength: 1,
          maxLength: MAX_CARRY,
          description: "Herdra's carry-over for the next session: the open questions in this chat, the findings still in flight and the next step. Recorded verbatim in the note; the live boards stay the truth.",
        }),
      }),
      ...createHandoffRenderer(),
      async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
        const own = await resolve();
        if (!own.herdra) throw new Error(`handoff belongs to Herdra's brain; hc reports this terminal as "${own.name || own.terminal}", so nothing was recorded.`);
        const request = recordHandoff(pi, params);
        return {
          content: [{
            type: "text" as const,
            text: `Handoff ${request.id} recorded. It applies at this Pi's next idle boundary, after this turn; if a turn is running or mail is queued then it is refused and nothing changes.`,
          }],
          details: { request: request.id, at: request.at, carry: request.carry.length, herdra: own.label },
        };
      },
    });
  };

  /** Record one outcome in this session, visibly and on the card. */
  const record = (outcome: Outcome) => pi.appendEntry<Outcome>(OUTCOME, outcome);
  const refuse = (ctx: ExtensionContext, requestId: string, why: string, note?: string) => {
    record({ request: requestId, result: `not applied: ${why}`, at: iso(), ...(note ? { note } : {}) });
    ctx.ui.notify(`Handoff not applied: ${why}`, "warning");
  };

  /**
   * The one trigger: a settled boundary, where this Pi is idle and nothing is queued. A request
   * that cannot apply here is refused (recorded, nothing changed) instead of waiting for a later
   * boundary, so a stale handoff can never fire later.
   */
  pi.on("agent_settled", (_event, ctx) => {
    if (!current?.herdra || !ctx.isIdle()) return;
    const waiting = pending(ctx);
    if (!waiting.length) { dispatched = ""; return; }
    // A request from an earlier session (a restart, a resume) is answered here instead of swapping a
    // session Herdra chose deliberately: the tool is cheap to call again.
    const stale = waiting.filter((request) => Date.now() - Date.parse(request.at) >= REQUEST_BOUND_MS);
    for (const request of stale) refuse(ctx, request.id, "it was recorded more than 10 minutes ago, so it may describe a session that has since changed; call handoff again");
    const fresh = waiting.filter((request) => !stale.includes(request));
    if (!fresh.length) { dispatched = ""; return; }
    if (ctx.hasPendingMessages()) {
      for (const request of fresh) refuse(ctx, request.id, "a message is queued for this Pi, so the handoff waits for no boundary; run it again when the queue is empty");
      dispatched = "";
      return;
    }
    const ids = fresh.map((request) => request.id).join(",");
    if (dispatched === ids) return;
    dispatched = ids;
    for (const request of fresh) pi.appendEntry<Dispatch>(DISPATCH, { request: request.id, at: iso() });
    try {
      pi.sendUserMessage(`/handoff ${APPLY_ARG}`, { expandPromptTemplates: true });
    } catch (error) {
      for (const request of fresh) refuse(ctx, request.id, `dispatching the apply command failed: ${reason(error)}`);
      dispatched = "";
    }
  });

  /** Applied model/thinking, observed after the attempt; a carry that cannot be applied is reported, never silent. */
  const carryModel = async (ctx: ExtensionContext, swap: Swap): Promise<string> => {
    if (!swap.model) return "no model was recorded before the swap";
    const [provider, ...rest] = swap.model.split("/");
    const id = rest.join("/");
    const problems: string[] = [];
    const target = ctx.modelRegistry.find(provider!, id);
    if (!target) problems.push(`unknown model ${swap.model}`);
    else if (!await pi.setModel(target)) problems.push(`no authentication for ${swap.model}`);
    if (swap.thinking) pi.setThinkingLevel(swap.thinking as ReturnType<typeof pi.getThinkingLevel>);
    const actual = `${ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : "no model"} · thinking ${pi.getThinkingLevel() ?? "unknown"}`;
    return problems.length ? `carried ${swap.model}:${swap.thinking} FAILED (${problems.join("; ")}); running ${actual}` : `carried ${actual}`;
  };

  pi.on("session_start", async (event, ctx) => {
    const own = await resolve();
    current = own;
    if (own.herdra && ctx.mode === "tui") registerTool();
    const swap = pendingSwap;
    if (event.reason !== "new" || !swap) return;
    // One consumption only; a swap this runtime did not start is never applied.
    pendingSwap = undefined;
    if (Date.now() - swap.at > SWAP_BOUND_MS) {
      inboxGate.release(HANDOFF_HOLD);
      ctx.ui.notify("Handoff not applied: its replacement session started too late; nothing was carried and delivery resumed.", "warning");
      return;
    }
    let carried = "not attempted";
    try { carried = await carryModel(ctx, swap); }
    catch (error) { carried = `model carry failed: ${reason(error)}`; }
    record({
      request: swap.request,
      at: iso(),
      result: `applied: fresh session ${ctx.sessionManager.getSessionFile() ?? ""} in the same terminal${swap.from.file ? `; previous session ${swap.from.file} kept` : ""}; ${carried}; note ${swap.memory.path}`,
      note: swap.memory.path,
      session: ctx.sessionManager.getSessionFile() ?? "",
    });
    ctx.ui.notify(`Handoff applied: fresh session in this terminal; ${carried}.`, "info");
    // The note is this session's first user message, and only then is held mail let go: the new
    // runtime delivers it, after the note's turn, never into the swap.
    try { pi.sendUserMessage(swap.note); }
    finally { inboxGate.release(HANDOFF_HOLD); }
  });

  pi.on("session_shutdown", () => {
    // A replacement session fires this for the runtime it ends, so a pending swap is exactly the case
    // that must survive it: the replacement runtime consumes it. Nothing is released here either, or
    // held mail could be delivered before the note. A swap that never lands expires above; a process
    // that ends takes both with it.
    current = undefined;
  });

  pi.registerEntryRenderer<Outcome>(OUTCOME, (entry, options, theme) => ({
    render: (width: number) => {
      const data = entry.data!;
      const applied = data.result.startsWith("applied:");
      const box = new Box(1, 1, (text) => theme.bg("customMessageBg", text));
      const title = `${theme.fg(applied ? "accent" : "warning", theme.bold("Handoff"))} ${theme.fg("muted", data.request)}`;
      box.addChild(new Text(`${title}\n${applied ? data.result : theme.fg("warning", data.result)}`, 0, 0));
      if (options.expanded) {
        const detail = [data.note ? `note: ${data.note}` : "", data.session ? `session: ${data.session}` : "", `at: ${data.at}`].filter(Boolean);
        if (detail.length) box.addChild(new Text(theme.fg("muted", detail.join("\n")), 0, 0));
      }
      return box.render(width);
    },
    invalidate() {},
  }));

  /** The private apply command: command context, so it alone can replace the session. */
  const applyPending = async (ctx: ExtensionCommandContext) => {
    dispatched = "";
    const own = current ?? await resolve();
    if (!own.herdra) { ctx.ui.notify(`Handoff belongs to Herdra's brain; hc reports this terminal as "${own.name || own.terminal}".`, "warning"); return; }
    if (ctx.mode !== "tui") { ctx.ui.notify("Handoff needs the interactive terminal this Pi runs in.", "warning"); return; }
    const waiting = awaiting(ctx);
    if (!waiting.length) { ctx.ui.notify("No dispatched handoff to apply.", "info"); return; }
    const { dispatch, request } = waiting[waiting.length - 1]!;
    // A turn that started, or mail that is queued, could be torn down mid-swap: refuse, change nothing.
    if (!ctx.isIdle()) { refuse(ctx, dispatch.request, "a turn is running, so nothing was swapped and the request is closed; call handoff again when the Pi is idle"); return; }
    if (ctx.hasPendingMessages()) { refuse(ctx, dispatch.request, "mail is queued for this Pi, so nothing was swapped and the request is closed; call handoff again when the queue is empty"); return; }
    const file = ctx.sessionManager.getSessionFile();
    if (!file) { refuse(ctx, dispatch.request, "this session has no file, so a replacement session cannot record its parent"); return; }
    const from = { file, id: ctx.sessionManager.getSessionId() ?? "" };
    const captured = { model: ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : "", thinking: String(pi.getThinkingLevel() ?? "") };
    const quietEntry = (ctx.sessionManager.getBranch() as any[])
      .filter((entry) => entry?.type === "custom" && entry.customType === QUIET_ENTRY_TYPE)
      .at(-1);
    const quiet = quietEntry ? { data: quietEntry.data } : undefined;
    inboxGate.hold(HANDOFF_HOLD);
    let swap: Swap;
    try {
      const body = await buildNote(pi, ctx, own, request, from, captured);
      const session = openSession(pi, ctx.cwd);
      const when = clock();
      const path = await notePath(session, when);
      const { vaultPath } = await writeNote(session, "project", path, withFrontmatter(body, when, `Herdra handoff ${when.date} ${when.time}`), "create");
      swap = { at: Date.now(), request: dispatch.request, note: body, memory: { projectId: session.projectId, path, vaultPath }, from, model: captured.model, thinking: captured.thinking, ...(quiet ? { quiet } : {}) };
    } catch (error) {
      inboxGate.release(HANDOFF_HOLD);
      refuse(ctx, dispatch.request, reason(error));
      return;
    }
    pendingSwap = swap;
    let result: { cancelled?: boolean } | undefined;
    try {
      result = await ctx.newSession({
        parentSession: from.file,
        setup: async (sm) => {
          if (swap.quiet) sm.appendCustomEntry(QUIET_ENTRY_TYPE, swap.quiet.data);
        },
      });
    } catch (error) {
      pendingSwap = undefined;
      inboxGate.release(HANDOFF_HOLD);
      refuse(ctx, dispatch.request, reason(error), `${swap.memory.projectId}:${swap.memory.path}`);
      return;
    }
    if (result?.cancelled) {
      pendingSwap = undefined;
      inboxGate.release(HANDOFF_HOLD);
      refuse(ctx, dispatch.request, "the replacement session was cancelled by an extension; the note is on disk and nothing was swapped", `${swap.memory.projectId}:${swap.memory.path}`);
    }
    // A landed replacement has already run this handler's runtime out; nothing here may touch pi or ctx again.
  };

  pi.registerCommand("handoff", {
    description: "Hand this Pi's work to a fresh in-place session (Herdra only; manual, no arguments).",
    getArgumentCompletions: () => null,
    handler: async (args, ctx) => {
      if (args.trim() === APPLY_ARG) { await applyPending(ctx); return; }
      if (args.trim()) { ctx.ui.notify("Usage: /handoff (no arguments; the handoff tool records the request)", "error"); return; }
      ctx.ui.notify("Herdra records a handoff with its handoff tool, not by typing the command.", "info");
    },
  });
}
