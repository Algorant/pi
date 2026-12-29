import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { registerImages } from "../lib/images.ts";

export default function piImages(pi: ExtensionAPI): void {
	registerImages(pi, { shrink: true });
}
