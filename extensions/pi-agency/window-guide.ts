import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

/**
 * The Herdra window guide every agent is given; the only copy of its text in this repo.
 * Source of truth: ~/Projects/herdra/docs/window-guide.md ("What every agent is given");
 * change both together.
 */
export const WINDOW_GUIDE = `IMPORTANT: Algorant reviews your work in the Herdra window, not in your pane. A post he can't read there is unfinished work.
- Report tab: your Sideshow post in full. Answer first, plain words, headings from ##. Hand over its direct /p/<id> link.
- Visualize tab: every html, mermaid and image surface of that post, one at a time. A planning, design or Decide report has at least one; if none would help, the card says "No visual:" and why.
- Canvas: 900 x 560 px (16:10), dark, theme colours, text 15 px or larger, normal flow, no 100vh. Drawn images 1800 x 1120, or an untouched capture cropped to its subject. Never stretch one.
- Name each picture in 2 to 5 words: the first <h2> of an html surface, the caption of an image.
- Before and after: same content, crop and scale. Real content only, never test pictures.
- Open every picture at full size before you ask for a Review.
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
