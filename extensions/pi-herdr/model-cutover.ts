import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Box, Text } from "@earendil-works/pi-tui";
import { ackError, messages, modelControlError, operationError, readEvents, type CutoverOperation, type Envelope, type ModelAck, type ModelControl } from "../pi-agency/inbox/envelope.ts";
import { sendAgentMessage } from "../pi-agency/inbox/send.ts";
import { EXPLICIT_PAIR_CONTROL_EVENT, explicitLaunchActive, recordExplicitPair, releaseExplicitPair } from "../pi-agency/launch-model.ts";
import { OPENAI_FAST_SET_EVENT, OPENAI_FAST_STATE_EVENT, type OpenAIFastState } from "../pi-providers/openai/events.ts";
import { hcJson, reason } from "./core.ts";
import { cutoverStatus, settleCutover, summaryCutover } from "./reload-summary.ts";

/**
 * The receiver of the typed model-change protocol: a `pi-model` request, the target's acknowledgement, and the
 * caller's grouped cutover card. The sender is `agent/scripts/live-pis.ts` (`openCutover`, `requestModel`),
 * driven by `agent/scripts/model-switch`; the wire types are in `pi-agency/inbox/envelope.ts`.
 */
const MODEL_REQUEST = "pi-model-request";
const MODEL_OUTCOME = "pi-model-outcome";
/** One cutover operation's card, per-target acks, and its at-most-one alert and completion. */
const CUTOVER = "pi-model-cutover";
const CUTOVER_ACK = "pi-model-ack";
const CUTOVER_ALERT = "pi-model-cutover-alert";
const CUTOVER_COMPLETE = "pi-model-cutover-complete";
const CUTOVER_REJECTED = "pi-model-cutover-rejected";
const CUTOVER_FAILURE = "pi-model-cutover-failure";
const CUTOVER_DONE = "pi-model-cutover-done";
export type Owner = { core: string; terminal: string; label: string };
type ModelRequest = { id: string; owner: Owner; control: ModelControl };

/** What the receiver reads from the reload owner, which keeps this Pi's identity and the shared session plumbing. */
type Shared = {
  own: () => Owner | undefined;
  summarize: (lines: string[], detail?: string[]) => void;
  pending: <T>(ctx: ExtensionContext, request: string, outcome: string) => T[];
  route: (owner: Owner) => Promise<string>;
};

export function registerModelCutover(pi: ExtensionAPI, shared: Shared): {
  /** Consumes a typed model control (null), or leaves the envelope to the reload owner and the ordinary inbox (undefined). */
  deliver: (env: Envelope, ctx: ExtensionContext) => Promise<null | undefined>;
  applyModel: (ctx: ExtensionContext) => void;
  /** Applies every request carried in the session; reload requests still wait for their idle-boundary command. */
  applyCarried: (ctx: ExtensionContext) => void;
  /** Rebuilds the caller's cutover cards from the session entries. */
  readEntries: (ctx: ExtensionContext) => void;
  /** A session starts: drop an in-flight apply. */
  reset: () => void;
  /** Model control is offered only by a Pi in tui mode. */
  start: (ctx: ExtensionContext) => void;
  supported: () => boolean;
} {
  let modelSupported = false;
  // Cutover cards on this caller, rebuilt from its append-only session entries.
  const cutovers = new Map<string, CutoverOperation>();
  const cutoverAcks = new Map<string, ModelAck>();
  const cutoverAlerts = new Set<string>();
  const cutoverCompletions = new Set<string>();
  const readEntries = (ctx: ExtensionContext) => {
    cutovers.clear();
    cutoverAcks.clear();
    cutoverAlerts.clear();
    cutoverCompletions.clear();
    for (const e of ctx.sessionManager.getBranch() as any[]) {
      if (e.type !== "custom") continue;
      if (e.customType === CUTOVER) cutovers.set(e.data.operation.id, e.data.operation);
      else if (e.customType === CUTOVER_ACK) cutoverAcks.set(`${e.data.operation.id}\u0000${e.data.target.terminal}`, e.data);
      else if (e.customType === CUTOVER_ALERT) cutoverAlerts.add(e.data.operation);
      else if (e.customType === CUTOVER_COMPLETE) cutoverCompletions.add(e.data.operation);
    }
  };
  /** One outcome per planned target of one operation; a different operation never shares its rows. */
  const ackKey = (ack: ModelAck) => `${ack.operation.id}\u0000${ack.target.terminal}`;
  const ackRows = (operation: CutoverOperation) => new Map([...cutoverAcks.values()].filter((ack) => ack.operation.id === operation.id).map((ack) => [ack.target.terminal, ack]));
  /** Record an operation once: a notice after its acks, or an echoed operation, never forks the group. */
  const recordCutover = (operation: CutoverOperation) => { if (cutovers.has(operation.id)) return; cutovers.set(operation.id, operation); pi.appendEntry(CUTOVER, { operation }); };
  /** Record one target's outcome once; a validated target acknowledgement supersedes a provisional local send-failure row. */
  const recordCutoverAck = (ack: ModelAck) => {
    const existing = cutoverAcks.get(ackKey(ack));
    if (existing && !(existing.request === null && ack.request !== null)) return false;
    recordCutover(ack.operation);
    cutoverAcks.set(ackKey(ack), ack);
    pi.appendEntry(CUTOVER_ACK, ack);
    return true;
  };
  /** One ordinary message: the first failure's alert, or the requested settled completion. */
  const sendCutover = (ctx: ExtensionContext, customType: string, content: string, operation: CutoverOperation, rows: string[]) =>
    pi.sendMessage({ customType, display: true, details: { operation: operation.id, rows }, content }, ctx.isIdle() ? { triggerTurn: true } : { deliverAs: "steer" });
  /** The first failure of an operation wakes once; every later acknowledgement only updates its card. */
  const alertCutover = (ctx: ExtensionContext, operation: CutoverOperation) => {
    if (cutoverAlerts.has(operation.id)) return;
    cutoverAlerts.add(operation.id);
    pi.appendEntry(CUTOVER_ALERT, { operation: operation.id });
    const card = summaryCutover(operation, ackRows(operation));
    sendCutover(ctx, CUTOVER_FAILURE, `Model cutover ${operation.id}: ${card.compact.map((part) => part.text).join("; ")}`, operation, card.rows);
  };
  /** One settled message, only when the producer asked for it and every planned target is acknowledged. */
  const completeCutover = (ctx: ExtensionContext, operation: CutoverOperation) => {
    if (operation.completion !== "requested" || cutoverCompletions.has(operation.id) || !settleCutover(operation, ackRows(operation)).settled) return;
    cutoverCompletions.add(operation.id);
    pi.appendEntry(CUTOVER_COMPLETE, { operation: operation.id });
    const card = summaryCutover(operation, ackRows(operation));
    sendCutover(ctx, CUTOVER_DONE, `Model cutover ${operation.id} settled: ${card.compact.map((part) => part.text).join("; ")}`, operation, card.rows);
  };
  /** Bind an acknowledgement to its origin, this caller's own outbound request and the planned values. */
  const cutoverAckError = (ack: ModelAck, env: Envelope): string | undefined => {
    const invalid = ackError(ack);
    if (invalid) return invalid;
    const { target } = ack;
    const known = cutovers.get(ack.operation.id);
    if (known && JSON.stringify(known.targets) !== JSON.stringify(ack.operation.targets)) return `operation ${ack.operation.id} differs from the one already recorded`;
    if (ack.request === null) return env.from.core === shared.own()!.core && env.from.terminal === shared.own()!.terminal ? undefined : `a target's failed request must come from this caller, not ${env.from.terminal}`;
    if (env.from.core !== target.core || env.from.terminal !== target.terminal) return `acknowledgement origin ${env.from.terminal} is not planned target ${target.terminal}`;
    if (env.reply_to !== ack.request) return `acknowledgement ${env.id} does not reply to request ${ack.request}`;
    const sent = messages(readEvents()).get(ack.request);
    const control = sent?.control;
    if (!sent || sent.to.core !== target.core || sent.to.terminal !== target.terminal) return `no outbound request ${ack.request} to ${target.terminal}`;
    if (sent.from.core !== shared.own()!.core || sent.from.terminal !== shared.own()!.terminal) return `request ${ack.request} was not sent by this caller (${sent.from.terminal})`;
    if (control?.type !== "pi-model" || JSON.stringify(control.operation) !== JSON.stringify(ack.operation)) return `request ${ack.request} is not this operation`;
    if (control.model !== target.requested.model || control.thinking !== target.requested.thinking || control.fast !== target.requested.fast) return `request ${ack.request} differs from the planned request for ${target.terminal}`;
    return undefined;
  };
  let fast: OpenAIFastState | undefined;
  type Applying = { request: ModelRequest; ctx: ExtensionContext; fast: boolean };
  let applying: Applying | undefined;
  pi.events.on(OPENAI_FAST_STATE_EVENT, (state) => {
    fast = state as OpenAIFastState;
    if (applying?.fast) void finishModel(applying.ctx, applying.request, true);
  });
  /** One outcome per model request: a typed ack for this protocol, or an ordinary failed reply for a protocol rejection. */
  const finishModel = async (ctx: ExtensionContext, request: ModelRequest, applied: boolean | string, typed = true) => {
    if (applying?.request.id === request.id) applying = undefined;
    const { model, thinking, fast: wantFast, operation } = request.control;
    const problems = typeof applied === "string" ? [applied] : [];
    if (applied === true) {
      if (`${ctx.model?.provider}/${ctx.model?.id}` !== model) problems.push("model differs from request");
      if (pi.getThinkingLevel() !== thinking) problems.push(`thinking clamped to ${pi.getThinkingLevel()}`);
      if (wantFast && !fast?.eligible) problems.push("model not Fast-eligible");
    }
    // Observed after the attempt, failed or clamped too; null only where Pi reported no state.
    const actual: NonNullable<ModelAck["actual"]> = {
      model: ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : null,
      thinking: pi.getThinkingLevel(),
      fast: typeof fast?.enabled === "boolean" ? fast.enabled : null,
    };
    const actualText = `${actual.model ?? "no model"} · thinking ${actual.thinking ?? "unknown"} · fast ${actual.fast === null ? "unknown" : actual.fast ? "on" : "off"}`;
    const result = `${problems.length ? `model request FAILED: ${problems.join("; ")}. Actual` : "model applied. Actual"}: ${actualText}`;

    pi.appendEntry(MODEL_OUTCOME, { id: request.id, result });
    const target = operation?.targets.find((planned) => planned.core === shared.own()!.core && planned.terminal === shared.own()!.terminal);
    const ack: ModelAck | undefined = typed && operation && target ? {
      type: "pi-model-ack", request: /^m[0-9a-f]{8}$/.test(request.id) ? request.id : null, operation, target,
      outcome: problems.length ? "failed" : "applied", actual, problems,
    } : undefined;
    // The first line stays inside the 160-character headline limit; the proof continues below it.
    const body = `${shared.own()!.label.slice(0, 80)}: model ${problems.length ? "request FAILED" : "applied"}\n${result}\nRequest ${request.id}. Typed control: no model turn for the request.`;
    try {
      await sendAgentMessage(ctx, { terminal: await shared.route(request.owner), kind: "result", ...(ack ? { control: ack } : {}), ...(/^m[0-9a-f]{8}$/.test(request.id) ? { reply_to: request.id } : {}), body });
    } finally { applyModel(ctx); }
  };
  /** Applies as soon as the typed inbox delivers, including mid-turn; Pi's API affects the next provider request. */
  const applyModel = (ctx: ExtensionContext, request = shared.pending<ModelRequest>(ctx, MODEL_REQUEST, MODEL_OUTCOME)[0]) => {
    const own = shared.own();
    if (!own || !modelSupported || applying || !request) return;
    const invalid = operationError(request.control.operation, own);
    if (invalid) { void finishModel(ctx, request, invalid, false).catch((error) => ctx.ui.notify(`Model request outcome could not be sent: ${reason(error)}`, "warning")); return; }
    if (request.control.authority === "set" && !request.control.release && explicitLaunchActive(pi, ctx)) {
      void finishModel(ctx, request, "this session is pinned to its explicitly launched model pair; set requests cannot replace it").catch((error) => ctx.ui.notify(`Model request outcome could not be sent: ${reason(error)}`, "warning"));
      return;
    }
    if (request.control.authority === "direct") {
      applyAuthorizedModel(ctx, request);
      return;
    }
    applyAuthorizedModel(ctx, request);
  };
  const applyAuthorizedModel = (ctx: ExtensionContext, request: ModelRequest) => {
    const previous = ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : "no model";
    const state: Applying = applying = { request, ctx, fast: false };
    void (async () => {
      try {
        const slash = request.control.model.indexOf("/");
        const target = ctx.modelRegistry.find(request.control.model.slice(0, slash), request.control.model.slice(slash + 1));
        if (!target) throw new Error(`unknown model ${request.control.model}`);
        if (!pi.getCommands().some((c) => c.name === "fast")) throw new Error("no /fast owner loaded (pi-providers)");
        const direct = request.control.authority === "direct";
        if (direct) pi.events.emit(EXPLICIT_PAIR_CONTROL_EVENT, { active: true });
        try {
          // Thinking goes after the model: a model change restores/clamps the level to its own default.
          if (!await pi.setModel(target)) throw new Error(`no authentication for ${request.control.model}`);
          pi.setThinkingLevel(request.control.thinking as ReturnType<typeof pi.getThinkingLevel>);
        } finally { if (direct) pi.events.emit(EXPLICIT_PAIR_CONTROL_EVENT, { active: false }); }
        state.fast = true;
        pi.events.emit(OPENAI_FAST_SET_EVENT, { enabled: request.control.fast });
        if (request.control.release) {
          releaseExplicitPair(pi, { request: request.id, requester: request.owner.label });
          await hcJson(["label", shared.own()!.terminal, "pi.explicit=", "pi.cutover=1"]);
        } else if (request.control.authority === "direct") {
          const pair = { model: request.control.model, thinking: request.control.thinking };
          recordExplicitPair(pi, pair, "switch", { request: request.id, requester: request.owner.label });
          await hcJson(["label", shared.own()!.terminal, `pi.explicit=${pair.model}:${pair.thinking}`, "pi.cutover="]);
        }
        shared.summarize([`switched by ${request.owner.label}: ${previous} → ${request.control.model} (mid-turn: applies from the next request)`]);
      } catch (error) { await finishModel(ctx, request, reason(error)); }
    })();
  };

  pi.registerEntryRenderer<{ operation: CutoverOperation }>(CUTOVER, (entry, options, theme) => ({
    render: (width: number) => {
      const operation = entry.data!.operation;
      const card = summaryCutover(operation, ackRows(operation));
      const box = new Box(1, 1, (text) => theme.bg("customMessageBg", text));
      const body = card.compact.map((part) => part.tone ? theme.fg(part.tone, part.text) : part.text).join(" · ");
      const title = `${theme.fg("accent", theme.bold("Model cutover"))} ${theme.fg("muted", `${operation.id} · ${operation.targets.length} target${operation.targets.length === 1 ? "" : "s"}`)}`;
      box.addChild(new Text(`${title}\n${body}`, 0, 0));
      if (options.expanded && card.detail.length) box.addChild(new Text(theme.fg("muted", card.detail.join("\n")), 0, 0));
      return box.render(width);
    },
    invalidate() {},
  }));

  // The one settled or failure message: one tone line compact, the per-target proof expanded; same box as the card.
  const cutoverMessage = (message: any, options: any, theme: any) => {
    const rows = ((message.details ?? {}) as { rows?: string[] }).rows ?? [];
    const box = new Box(options.outputPad, 1, (text: string) => theme.bg("customMessageBg", text));
    box.addChild(new Text(theme.fg(message.customType === CUTOVER_FAILURE ? "error" : "accent", String(message.content)), 0, 0));
    if (options.expanded && rows.length) box.addChild(new Text(theme.fg("muted", rows.join("\n")), 0, 0));
    return box;
  };
  pi.registerMessageRenderer(CUTOVER_FAILURE, cutoverMessage);
  pi.registerMessageRenderer(CUTOVER_DONE, cutoverMessage);

  const deliver = async (env: Envelope, ctx: ExtensionContext): Promise<null | undefined> => {
    const control = env.control;
    const own = shared.own();
    if (control?.type === "pi-model-operation") {
      // The producer's own self-notice: it opens this caller's card before any acknowledgement. Only this
      // Pi's own terminal may open it; anything else is rejected passively for inspection, never recorded.
      const invalid = !own ? "this Pi has no terminal identity"
        : env.from.core !== own.core || env.from.terminal !== own.terminal ? `notice ${env.id} was not sent by this Pi (${env.from.terminal})`
          : operationError(control.operation);
      if (invalid) pi.appendEntry(CUTOVER_REJECTED, { at: new Date().toISOString(), notice: env.id, why: invalid });
      else if (control.operation) recordCutover(control.operation);
      return null;
    }
    if (control?.type === "pi-model-ack") {
      if (!own) return null;
      const ack = control;
      const why = cutoverAckError(ack, env);
      if (why) {
        pi.appendEntry(CUTOVER_REJECTED, { at: new Date().toISOString(), request: ack.request, target: ack.target?.terminal, why });
        // A misaddressed success must never become a model message; a real failure with no card is delivered as what it is.
        return ack.outcome === "applied" && ack.problems.length === 0 ? null : undefined;
      }
      if (!recordCutoverAck(ack)) return null;
      const operation = cutovers.get(ack.operation.id)!;
      // Every failure updates the visible card immediately (recordCutoverAck appended it); the operation's first one also wakes once.
      if (cutoverStatus(ack).status === "failed") alertCutover(ctx, operation);
      completeCutover(ctx, operation);
      return null;
    }
    if (control?.type === "pi-model") {
      if (!own || !env.from.core || !env.from.terminal) throw new Error("Malformed typed Pi model request; no change scheduled.");
      const request: ModelRequest = { id: env.id, control, owner: { core: env.from.core, terminal: env.from.terminal, label: env.from.label } };
      if (ctx.sessionManager.getBranch().some((e: any) => e.type === "custom" && e.customType === MODEL_REQUEST && e.data?.id === env.id)) return null;
      pi.appendEntry(MODEL_REQUEST, request);
      // Refused before any model change: unsupported endpoint or invalid/missing operation.
      const protocol = !modelSupported ? "unsupported endpoint: model requests require a Pi in tui mode"
        : operationError(control.operation, own);
      if (protocol) { await finishModel(ctx, request, protocol, false); return null; }
      // Field validation applies to every model-control request.
      const fields = modelControlError(control);
      if (fields) { await finishModel(ctx, request, fields, Boolean(control.operation)); return null; }
      if (control.operation) {
        const planned = control.operation.targets.find((target) => target.core === shared.own()!.core && target.terminal === shared.own()!.terminal)!;
        const mismatch = control.model !== planned.requested.model || control.thinking !== planned.requested.thinking || control.fast !== planned.requested.fast ? `request differs from the planned request for ${planned.label}` : undefined;
        if (mismatch) { await finishModel(ctx, request, mismatch); return null; }
      }
      shared.summarize([`Model request for ${own.label} recorded: ${control.model} · thinking ${control.thinking} · fast ${control.fast ? "on" : "off"} · ${control.authority} · cutover ${control.operation.id}.`], ["Control consumed by the existing inbox: pi.setModel and setThinkingLevel take effect from the next provider request without interrupting a streaming request."]);
      applyModel(ctx);
      return null;
    }
    return undefined;
  };

  return {
    deliver, applyModel, readEntries,
    applyCarried: (ctx) => { for (const request of shared.pending<ModelRequest>(ctx, MODEL_REQUEST, MODEL_OUTCOME)) applyModel(ctx, request); },
    reset: () => { applying = undefined; },
    start: (ctx) => { modelSupported = ctx.mode === "tui"; },
    supported: () => modelSupported,
  };
}
