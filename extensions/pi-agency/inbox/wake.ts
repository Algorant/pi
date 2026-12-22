import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { hcJson } from "../../pi-herdr/core.ts";
import { HERDRA_TASKS } from "../task-move.ts";
import { newId } from "../state.ts";
import type { Envelope } from "./envelope.ts";

const TASK_KEY = /^[^:\s]+:task-[0-9]+$/;
// Other hosts may load the shared extension without a Herdra checkout. Skip there instead of
// emitting a failed command for every settled turn or attempting a remote shell fallback.
const hasHerdraCli = existsSync(HERDRA_TASKS);

type WakeAction = "stop" | "arm";

function runWake(action: WakeAction, args: string[]): void {
  execFile(HERDRA_TASKS, ["wake", action, ...args], { timeout: 10_000, maxBuffer: 1024 * 1024 }, (error, _stdout, stderr) => {
    if (error) {
      const diagnostic = stderr.trim() || error.message;
      console.error(`[pi-agency-wake] herdra wake ${action} failed: ${diagnostic}`);
    }
  });
}

/** Dispatch after confirmed queue/delivery without changing its outcome or holding the caller's turn. */
export function armWake(env: Envelope, side: "sender" | "receiver"): void {
  if (!hasHerdraCli) return;
  if (side === "sender" && env.from.core !== env.to.core) return;
  if (side === "receiver" && env.from.core === env.to.core) return;
  if (env.state !== "pending" || env.stateVerified !== true || !env.checkAt || !env.task || !TASK_KEY.test(env.task)) return;
  runWake("arm", [env.task, env.id]);
}

export function registerWakeHook(pi: ExtensionAPI): void {
  if (!hasHerdraCli) return;
  pi.on("agent_settled", (event) => {
    const terminal = process.env.HC_TERMINAL_ID;
    if (!terminal) return;
    const outcome = event.aborted ? "aborted" : "settled";
    void (async () => {
      try {
        const self = await hcJson(["get", terminal]);
        if (self.name === "herdra") return;
        runWake("stop", [terminal, outcome, newId("run-")]);
      } catch (error) {
        console.error(`[pi-agency-wake] stop failed for ${terminal}: ${error instanceof Error ? error.message : String(error)}`);
      }
    })();
  });
}
