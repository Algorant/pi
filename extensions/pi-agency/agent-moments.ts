import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

/**
 * The one typed announcement an agent's lifecycle makes after each of its steps is saved (task-887).
 * pi-herdr's Worker and manus tools announce; whoever owns the task list listens (pi-tandem's
 * agent-moments module). The announcer never names that listener, so the dependency runs one way.
 * Only Task-backed Workers and manus announce: Task-free and helper launches stay silent.
 */
export const AGENT_MOMENT_EVENT = "pi-agency:agent-moment";

export type AgentMomentKind = "started" | "handed-back" | "paused" | "resumed" | "finished" | "discarded";
/** What a handed-back step saved: a typed report status, a question, or a turn that ended without either. */
export type AgentHandback = "ready" | "plan" | "needs-input" | "question" | "crashed";
/** What a discard means for the task: try again, it landed elsewhere, or it is dropped. */
export type DiscardOutcome = "retry" | "landed" | "dropped";

export type AgentMoment = {
  moment: AgentMomentKind;
  /** The project checkout (repo root) whose task list holds the task. */
  board: string;
  taskId: string;
  /** The agent's durable hc name. */
  agent: string;
  role: "worker" | "manus";
  /** handed-back only. */
  handback?: AgentHandback;
  /** Why: the block reason, pause note, discard note or finish summary. */
  reason?: string;
  /** finished only: the receipt's merge range, target tip and exact revert command. */
  merge?: { range: string; targetTip?: string; revert: string };
  /** discarded only. */
  outcome?: DiscardOutcome;
};

/** The event payload: the moment plus `wait`, which a listener hands its write to so the announcer awaits it. */
export type AgentMomentEvent = AgentMoment & { wait(work: Promise<string | undefined>): void };

/**
 * Announce one saved step and await every listener's write. Returns the listeners' one-line
 * outcomes (for example "task not moved: …") for the caller to append to its result; never throws.
 */
export async function announceAgentMoment(pi: ExtensionAPI, moment: AgentMoment): Promise<string[]> {
  const pending: Promise<string | undefined>[] = [];
  // pi.events delivers synchronously up to each listener's first await, so every wait() lands before emit returns.
  pi.events.emit(AGENT_MOMENT_EVENT, { ...moment, wait: (work) => { pending.push(work); } } satisfies AgentMomentEvent);
  const lines = await Promise.all(pending.map((work) => work.catch((error) => `task not moved: ${error instanceof Error ? error.message : String(error)}`)));
  return lines.filter((line): line is string => Boolean(line));
}
