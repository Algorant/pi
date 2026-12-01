import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { AGENT_MOMENT_EVENT, type AgentMoment, type AgentMomentEvent } from "../pi-agency/agent-moments.ts";
import { tandemJson } from "./index";

/**
 * Tasks move with their agents (task-887): each saved Worker or manus step announced by pi-herdr
 * becomes one tandem command on the agent's own task (a subtask Worker moves only its subtask).
 * A failed write is one line the announcing tool appends to its result; it never fails that tool.
 */
const ONE_LINE = 600;
const line = (text: string) => text.replace(/\s+/g, " ").trim().slice(0, ONE_LINE);

/** The tandem command for one moment, and what Algorant sees afterwards; nothing when the task stays as it is. */
export function momentCommand(m: AgentMoment): { args: string[]; shows: string } | undefined {
	const note = (fallback: string) => line(m.reason || fallback);
	switch (m.moment) {
		case "started":
			return { args: ["accord", "claim", m.taskId, "--assignee", `pi:${m.agent}`], shows: `in progress (pi:${m.agent})` };
		case "handed-back":
			if (m.handback === "needs-input") return { args: ["accord", "block", m.taskId, "--note", note(`${m.agent} reported blocked`)], shows: "blocked" };
			if (m.handback === "crashed") return { args: ["accord", "block", m.taskId, "--note", note(`${m.agent} stopped without a report`)], shows: "blocked" };
			return undefined; // ready, plan or a question: still in progress
		case "paused":
			return { args: ["accord", "block", m.taskId, "--note", note(`${m.agent} paused by its owner`)], shows: "blocked" };
		case "resumed":
			return { args: ["accord", "resume", m.taskId], shows: "in progress" };
		case "finished": {
			const merged = m.merge ? `; merged ${m.merge.range}; revert: ${m.merge.revert}` : "";
			return { args: ["complete", m.taskId, "--note", `${line(m.reason || `${m.agent} finished`)}${merged}`], shows: "done" };
		}
		case "discarded":
			if (m.outcome === "retry") return { args: ["accord", "release", m.taskId, "--disposition", "discarded", "--note", note(`${m.agent} discarded`)], shows: "up next" };
			if (m.outcome === "landed") return { args: ["complete", m.taskId, "--note", note(`${m.agent} discarded; the work landed elsewhere`)], shows: "done" };
			if (m.outcome === "dropped") return { args: ["cancel", m.taskId, "--note", note(`${m.agent} discarded; dropped`)], shows: "canceled" };
			throw new Error(`discard of ${m.taskId} carries no outcome`);
	}
}

/**
 * Runs the moment's command on the agent's board: a one-line outcome either way. A finish or discard
 * whose task is already closed (in Logs, for example completed by Algorant first) has nothing to do: no line.
 */
export async function moveTask(m: AgentMoment): Promise<string | undefined> {
	let command: ReturnType<typeof momentCommand>;
	try { command = momentCommand(m); }
	catch (error) { return `task not moved: ${line(error instanceof Error ? error.message : String(error))}`; }
	if (!command) return undefined;
	try {
		if (m.moment === "finished" || m.moment === "discarded") {
			const task = (await tandemJson(["show", m.taskId, "--json"], m.board)) as { location?: string; state?: string };
			if (task.location === "logs") return undefined;
			// A task in Review waits on Algorant's answer: an agent's finish or discard never answers it for him.
			if (task.state === "validation") return `${m.taskId} stays in Review: it waits on Algorant, so the ${m.moment === "finished" ? "finish" : "discard"} did not move it.`;
		}
		await tandemJson([...command.args, "--json"], m.board);
		return `${m.taskId} → ${command.shows}.`;
	} catch (error) {
		return `task not moved: ${m.taskId} (${command.args.slice(0, command.args[0] === "accord" ? 2 : 1).join(" ")}): ${line(error instanceof Error ? error.message : String(error))}`;
	}
}

export function registerAgentMoments(pi: ExtensionAPI): void {
	pi.events.on(AGENT_MOMENT_EVENT, (value) => {
		const event = value as AgentMomentEvent;
		event.wait(moveTask(event));
	});
}
