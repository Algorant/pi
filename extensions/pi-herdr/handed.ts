import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { NSTAR_INBOX } from "../pi-agency/nstar-note.ts";
import type { Envelope } from "../pi-agency/inbox/envelope.ts";
import { KIND_KEY } from "../../scripts/whois.ts";
import { hcFind, hcJson, hcText } from "./core.ts";
import { HANDED_KEY } from "./workers.ts";

/**
 * A manus's `handed=1` (task-887): it has no typed delivery, so a turn in which it sent its starter
 * an `agent_send` result hands its work back; the next turn the inbox starts sends it back to work.
 * Read from its own hc labels (kind=manus, starter=); every other Pi is left alone. A Worker sets
 * its own label when its report or question is saved (workers.ts).
 */
export function registerManusHanded(pi: ExtensionAPI): void {
  let starter: string | undefined;
  let resulted = false;
  let inboxStarted = false;

  const label = async (value: string) => {
    try { await hcText(["label", process.env.HC_TERMINAL_ID!, `${HANDED_KEY}=${value}`]); }
    catch (error) { console.error(`[pi-herdr] ${HANDED_KEY} label not ${value ? "set" : "removed"}: ${(error as Error).message}`); }
  };

  /** The message went to this manus's starter: its route (name or address, or machine/terminal) or the terminal it names now. */
  async function toStarter(env: Envelope): Promise<boolean> {
    if (!starter) return false;
    if (starter.includes("/")) return starter === `${env.to.machine}/${env.to.terminal}`;
    return env.to.terminal === starter || env.to.terminal === (await hcFind(starter))?.address;
  }

  pi.on("session_start", async () => {
    const self = await hcJson(["get", process.env.HC_TERMINAL_ID!]);
    starter = self.labels?.[KIND_KEY] === "manus" && typeof self.labels?.starter === "string" ? self.labels.starter : undefined;
  });
  pi.events.on(NSTAR_INBOX, () => { inboxStarted = true; });
  pi.on("input", (event) => { if (event.text.startsWith("<hc from=")) inboxStarted = true; });
  pi.on("agent_start", async () => {
    resulted = false;
    const back = inboxStarted;
    inboxStarted = false;
    if (starter && back) await label("");
  });
  pi.on("tool_result", async (event) => {
    if (!starter || event.toolName !== "agent_send" || event.isError) return;
    const env = (event.details as { envelope?: Envelope } | undefined)?.envelope;
    if (env?.kind === "result" && await toStarter(env)) resulted = true;
  });
  pi.on("agent_end", async () => {
    if (starter && resulted) await label("1");
    resulted = false;
  });
}
