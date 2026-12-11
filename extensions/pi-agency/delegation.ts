import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { sessionDelegator } from "./model-roles-session.ts";

/**
 * Delegation routing for a Ceph or a manus (task-975, Herdra's approved Option B).
 *
 * 1. A stable `delegation` prompt section: the first-match routing ladder.
 * 2. A drift check on the actual tool leaves (codemode's nested calls included, the codemode
 *    wrapper itself never): direct edit/web work, or a third read/find/grep/bash call, arms ONE
 *    `[Pi routing reminder]` per run. A successful dendra_start/manus_start or a genuine work
 *    request sent to an executor resets the read count. Parallel siblings are judged together
 *    before the next provider call.
 * 3. The reminder is appended as a text block to the last toolResult of the request copy Pi hands
 *    `context_with_system` (structuredClone'd by Pi): the saved transcript, result ids and tool
 *    output stay unchanged, no user turn is invented, nothing is blocked. In memory only.
 *
 * Herdra, Workers, helpers and plain Pis have no delegator and are untouched.
 */

export const DELEGATION_SECTION = `Route every new assignment before doing its work yourself. First match wins:
1. Already assigned, held or delivered: honor the hold, continue the existing owner or check its result; never start a second track.
2. Executor named by Algorant (directly or in a relay): use it. "Research X" is not "research X yourself"; an explicit direct-work request wins.
3. Two or more stages (research then build, several Workers to coordinate, rounds with Algorant): start one manus at intake; it decides and synthesizes while cheaper researchers, scouts and Workers do the investigation and edits. Start independent pieces together; dispatch a dependent one only after its prerequisite is verified.
4. One investigation or change: researcher for external sources, scout for local evidence, Worker for an edit; split independent questions when useful.
5. One named fact: answer from context or one read; if the lookup grows, hand off the rest; if the size is unclear, send a scout.
Say the choice once per new assignment in the existing intake report or pane answer: "Route: <executor> — <reason>" (for example "Route: researcher — compare community workflows" or "Route: direct — one named read"). Lightest path: no extra ceremony for a one-read answer, and a manus fans the bulk work out instead of doing it.`;

export const REMINDER = "[Pi routing reminder] Pi runtime guidance, not a message from Algorant and not an authorization: this run is doing direct research, web or edit work. Unless Algorant explicitly asked you to do it yourself, or this is bounded verification of a delegated result, hand the remainder to a researcher, scout, Worker or manus and state the Route line.";

const ARM_NOW = new Set(["edit", "write", "web_search", "fetch_content", "code_search", "x_bookmarks"]);
const READS = new Set(["read", "find", "grep", "bash"]);
const LAUNCHES = new Set(["dendra_start", "manus_start"]);
const READ_LIMIT = 3;

type Leaf = { toolName: string; isError: boolean; executed: boolean; args?: unknown };

/** A genuine work request to an executor: a fresh request, not a reply, not to the starter or Herdra. */
function workRequest(args: unknown, starter: string | undefined): boolean {
  const a = (args ?? {}) as { kind?: unknown; reply_to?: unknown; terminal?: unknown };
  if (a.kind !== "request" || a.reply_to !== undefined || typeof a.terminal !== "string") return false;
  const to = a.terminal;
  if (to === "herdra" || to.endsWith("/herdra")) return false;
  return !starter || (to !== starter && !starter.endsWith(`/${to}`) && !to.endsWith(`/${starter}`));
}

export function registerDelegation(pi: ExtensionAPI): void {
  let reads = 0;
  let armed = false;
  let sent = false;
  /** Leaves finished since the last provider call; judged together as one batch. */
  let batch: Leaf[] = [];
  const args = new Map<string, unknown>();
  const reset = () => { reads = 0; armed = false; sent = false; batch = []; args.clear(); };

  pi.on("session_start", () => reset());

  pi.on("before_agent_start", (event) => {
    reset();
    if (!sessionDelegator()) return;
    event.systemPromptOptions.sections.delegation = DELEGATION_SECTION;
  });

  pi.on("tool_execution_start", (event) => {
    if (!sessionDelegator()) return;
    if (event.toolName === "agent_send") args.set(event.toolCallId, event.args);
  });

  pi.on("tool_execution_end", (event) => {
    if (!sessionDelegator()) return;
    batch.push({ toolName: event.toolName, isError: event.isError, executed: event.durationMs !== undefined, args: args.get(event.toolCallId) });
    args.delete(event.toolCallId);
  });

  pi.on("context_with_system", (event) => {
    const who = sessionDelegator();
    if (!who) return;
    if (batch.length) {
      let handedOff = false;
      let batchReads = 0;
      for (const leaf of batch) {
        const name = leaf.toolName;
        if (ARM_NOW.has(name) || (name.startsWith("mcp__browse__") && leaf.executed)) armed = true;
        else if (READS.has(name)) batchReads++;
        else if (!leaf.isError && (LAUNCHES.has(name) || (name === "agent_send" && workRequest(leaf.args, who.starter)))) handedOff = true;
      }
      reads = handedOff ? 0 : reads + batchReads;
      if (reads >= READ_LIMIT) armed = true;
      batch = [];
    }
    if (!armed || sent) return;
    // Only a current tool result (after the last assistant turn, with no user turn since) carries
    // the note; with none, nothing is injected and no turn is invented.
    const messages = event.messages;
    const assistant = messages.findLastIndex((m) => m.role === "assistant");
    const index = messages.findLastIndex((m) => m.role === "toolResult");
    if (assistant < 0 || index < assistant || messages.slice(assistant + 1).some((m) => m.role === "user")) return;
    const target = messages[index] as Extract<(typeof messages)[number], { role: "toolResult" }>;
    sent = true;
    const copy = [...messages];
    copy[index] = { ...target, content: [...target.content, { type: "text", text: `\n\n${REMINDER}` }] };
    return { messages: copy };
  });
}
