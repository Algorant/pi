import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { registerClearScreen } from "../lib/clear-screen.ts";
import { registerCodemodeTempCleanup } from "./codemode-temp.ts";
import { copperEdge } from "../lib/colors.ts";
import { decorateDecisionBoxes } from "../lib/decision-box.ts";
import { displayAttachedImages, registerImages } from "./images.ts";
import { registerPowerbar } from "./powerbar.ts";

/** What any terminal can use: Ctrl+L, codemode temp clean-up, the footer, the Decision box. */
export default function piUi(pi: ExtensionAPI) {
	registerCodemodeTempCleanup(pi);
	registerClearScreen(pi);
	registerPowerbar(pi);
	registerImages(pi, { shrink: true });
	let current: ExtensionContext | undefined;
	pi.on("session_start", async (_event, ctx) => { current = ctx; });
	pi.on("session_tree", async (_event, ctx) => { current = ctx; });
	pi.on("session_shutdown", async () => { current = undefined; });
	pi.registerMarkdownTransformer((markdown, context) => {
		if (context.messageType === "user") return displayAttachedImages(markdown);
		if (context.messageType !== "assistant" || !current?.hasUI) return markdown;
		const theme = current.ui.theme;
		return decorateDecisionBoxes(markdown, theme, context.availableWidth, context.isStreaming, copperEdge(theme), (text) => text);
	}, { messageTypes: ["user", "assistant"] });
}
