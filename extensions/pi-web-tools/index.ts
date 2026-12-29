import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { registerXBookmarks } from "./x-bookmarks/index.ts";

export default function registerWebTools(pi: ExtensionAPI): void {
	registerXBookmarks(pi);
}
