import { execFile as execFileCallback } from "node:child_process";
import { promisify } from "node:util";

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
    return { kind: "complete" };
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    return { kind: "unverified", note: ` Could not verify whether linked Tandem Task ${taskId} has active descendants; no completion move was issued. ${detail}` };
  }
}
