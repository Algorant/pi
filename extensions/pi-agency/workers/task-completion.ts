import { execFile as execFileCallback } from "node:child_process";
import { promisify } from "node:util";
import { HERDRA_TASKS } from "../task-move.ts";

const execFile = promisify(execFileCallback);

async function tandemJson(args: string[], cwd: string): Promise<any> {
  let stdout: string;
  try {
    ({ stdout } = await execFile("tandem", args, { cwd, encoding: "utf8", timeout: 120_000, maxBuffer: 1024 * 1024 }));
  } catch (error) {
    const failure = error as { message?: string; stderr?: string; stdout?: string };
    throw new Error([failure.stderr, failure.stdout, failure.message].filter(Boolean).join("\n").trim() || "Tandem command failed.");
  }
  try { return JSON.parse(stdout); }
  catch { throw new Error(`Tandem ${args.join(" ")} returned invalid JSON.`); }
}

export type LinkedTaskCompletionDecision =
  | { kind: "skip" }
  | { kind: "complete" }
  | { kind: "deliver" }
  | { kind: "active-descendants"; note: string }
  | { kind: "unverified"; note: string };

/** Resolve the linked task move on the same primary board identity used by task_move. */
export async function linkedTaskCompletionDecision(taskId: string | undefined, boardRoot: string, finishedEarlier: boolean): Promise<LinkedTaskCompletionDecision> {
  if (finishedEarlier || !taskId) return { kind: "skip" };
  try {
    const shown = await tandemJson(["show", "--json", taskId], boardRoot);
    if (shown?.ok !== true || !shown.data || typeof shown.data !== "object") {
      throw new Error(`Tandem show ${taskId} returned an invalid response.`);
    }
    if (shown.data.location === "logs") return { kind: "skip" };
    if (shown.data.location !== "board") throw new Error(`Tandem Task ${taskId} has unknown location ${String(shown.data.location)}.`);

    const listed = await tandemJson(["list", "--json", "--scope", "active", "--parent", taskId, "--limit", "1"], boardRoot);
    if (listed?.ok !== true || !Array.isArray(listed.data)) {
      throw new Error(`Tandem list --scope active --parent ${taskId} returned an invalid response.`);
    }
    if (listed.data.length) {
      const child = listed.data[0];
      if (!child || child.parentId !== taskId || typeof child.id !== "string" || child.location !== "board") {
        throw new Error(`Tandem returned an invalid active descendant for Task ${taskId}.`);
      }
      return { kind: "active-descendants", note: ` Linked Tandem Task ${taskId} was left open because it has active descendants: ${child.id}.` };
    }
    // An ask-tagged root is never completed by its owner: it is delivered and closes on Algorant's answer.
    return { kind: Array.isArray(shown.data.tags) && shown.data.tags.includes("ask") ? "deliver" : "complete" };
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    return { kind: "unverified", note: ` Could not verify whether linked Tandem Task ${taskId} has active descendants; no completion move was issued. ${detail}` };
  }
}

/** Whether a linked Task is an ask-tagged root and its Tandem location; worker_discard refuses landed/dropped for a still-open ask, and accepts landed once the ask is already closed in Logs. */
export async function linkedAskTaskState(taskId: string, boardRoot: string): Promise<{ isAsk: boolean; location: string }> {
  const shown = await tandemJson(["show", "--json", taskId], boardRoot);
  if (shown?.ok !== true || !shown.data || typeof shown.data !== "object") throw new Error(`Tandem show ${taskId} returned an invalid response.`);
  return { isAsk: Array.isArray(shown.data.tags) && shown.data.tags.includes("ask"), location: typeof shown.data.location === "string" ? shown.data.location : "" };
}

/** One non-throwing result line for a linked-task move: `<task> → <shows>.` or `task not moved: …`. */
async function moveLine(taskId: string, shows: string, move: () => Promise<void>): Promise<string[]> {
  try { await move(); return [`${taskId} → ${shows}.`]; }
  catch (error) { return [`task not moved (not retried; inspect task state): ${taskId}: ${error instanceof Error ? error.message : String(error)}`]; }
}

/** Deliver an ask-tagged root with the merge receipt as summary and evidence; never completes it. */
export function deliverLinkedTask(taskId: string, boardRoot: string, receipt: string): Promise<string[]> {
  return moveLine(taskId, "delivered", async () => {
    const delivered = await tandemJson(["accord", "deliver", taskId, "--summary", receipt, "--evidence", receipt, "--json"], boardRoot);
    if (delivered?.ok !== true) throw new Error(`Tandem accord deliver ${taskId} returned an invalid response.`);
  });
}

/** Complete an untagged linked Task through Herdra's `tasks complete` (same call worker_finish always made). */
export function completeLinkedTask(taskId: string, board: string, receipt: string): Promise<string[]> {
  return moveLine(taskId, "done", async () => {
    let stdout: string;
    try { ({ stdout } = await execFile(HERDRA_TASKS, ["--json", "tasks", "complete", board, taskId, receipt], { encoding: "utf8", maxBuffer: 1024 * 1024 })); }
    catch (error) {
      const failure = error as { message?: string; stderr?: string; stdout?: string };
      throw new Error([failure.stderr, failure.stdout, failure.message].filter(Boolean).join("\n").trim().slice(0, 4000) || "herdra tasks complete failed.");
    }
    let response: any;
    try { response = JSON.parse(stdout); } catch { throw new Error(`herdra tasks complete printed invalid JSON: ${stdout.trim().slice(0, 500)}`); }
    const rows = [response, response?.data, response?.row, response?.data?.row];
    const failed = rows.find((row) => row && (row.deliveryError !== undefined || row.recordError !== undefined));
    if (failed) throw new Error(JSON.stringify(failed.recordError ?? failed.deliveryError).slice(0, 1000));
  });
}
