import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

/**
 * The Herdra window guide every agent is given; the only copy of its text in this repo.
 * Source of truth: ~/Projects/herdra/docs/window-guide.md ("What every agent is given");
 * change both together.
 */
export const WINDOW_GUIDE = `IMPORTANT: Algorant reviews your work in the Herdra window, not in your pane. A post he can't read there is unfinished work.
- Report tab: your Sideshow post in full. Answer first, plain words, headings from ##. Hand over its direct /p/<id> link.
- Visualize tab: its pictures (html, mermaid, image), one at a time. They carry the detail. Before you send:
  1. Every part he named is shown in full, a set with every item. One picture only for a one-part ask.
  2. The pictures alone answer him, text hidden.
  3. Pick each form by what it shows: real capture, chart, diagram, full grid. Few words.
- Examples by kind of report, page frame, capture command: studio skill, Reports.
- 900 px wide, 560 or taller, dark, text 15 px or larger. Name each in 2 to 5 words (html <h2>, image caption).
- Card: Look and Action headlines are statements without a question mark; Approve, Planning and Decide ask one question. Buttons: Looks right, close it (closes), Approve, Approve the plan, Send answer (open question), Send finding (finding), Done. Put \`Open question.\` or \`Finding.\` on its own line to select the last two forms.
- Open every picture at full size before you send.
Full guide: ~/Projects/herdra/docs/window-guide.md`;

/** For a replacement system prompt, which carries no sections. */
export const WINDOW_GUIDE_BLOCK = `<herdra_window>\n${WINDOW_GUIDE}\n</herdra_window>`;

/** The one line each start message carries. */
export const WINDOW_GUIDE_POINTER = "Work Algorant will look at follows <herdra_window> in your standing instructions.";

/** Every session gets the block as its own system prompt section. */
export function registerWindowGuide(pi: ExtensionAPI): void {
  pi.on("before_agent_start", (event) => {
    event.systemPromptOptions.sections.herdra_window = WINDOW_GUIDE;
  });
}
