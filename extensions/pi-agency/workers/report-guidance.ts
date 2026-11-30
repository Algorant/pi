/** The one Worker report form: four fields; the runtime fills the rest. Worker-facing template, not evidence. */
export function workerReportGuidance(): string {
  const example = {
    status: "ready",
    summary: "REPLACE with one sentence: what changed.",
    files: ["REPLACE with a changed repo-relative path"],
    evidence: [{ criterion: "REPLACE with what you checked", observation: "REPLACE with one line: what you saw" }],
  };
  return [
    "When done or blocked, call worker_report alone with {status, summary, files, evidence} (add blockers for needs-input; put a plan in summary for status=plan); for a question, call worker_ask alone. Either one reaches your owner and ends this invocation; plain final text is not a report.",
    "Commit before a ready report; the ready report runs the checks itself. A worker_report that returns an error was NOT delivered: fix the cause and resubmit in the same turn.",
    "Ready input SHAPE EXAMPLE ONLY:",
    "```json\n" + JSON.stringify(example) + "\n```",
  ].join("\n");
}
