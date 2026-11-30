const SHARED_GUIDANCE = [
	"- Use the tandem CLI or the tandem_* tools; never edit `.tandem/`.",
	"- Tandem syncs the board itself: `pending` means saved locally, not failure. Surface sync conflicts to Algorant.",
] as const;
export function tandemPromptGuidance(workspaceRoot?: string, workspaceDetected = Boolean(workspaceRoot)): string {
	const workspace = workspaceRoot
		? `A Tandem workspace is present at ${workspaceRoot}.`
		: workspaceDetected
			? "A Tandem workspace is present without a Git repository root."
			: "No Tandem workspace is currently detected from the working directory.";
	return `\n\n## Tandem coordination guidance\n\n${workspace}\n\n${SHARED_GUIDANCE.join("\n")}\n`;
}
export function promptMentionsDurableCoordination(prompt: string): boolean {
	return /\b(tandem|durable coordination|task board|accord|work agreement|validation|review queue|project rules|workflow friction|papercut)\b/i.test(
		prompt,
	);
}
