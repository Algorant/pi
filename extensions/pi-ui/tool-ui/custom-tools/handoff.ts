import { createBoxedToolRenderer } from "../core/card";
import { durationLabel, fieldLine, joinTitleParts, section, statusIcon, toolName, truncatePlain } from "../core/text";
import type { ToolUiBoxModel, BoxedToolRenderInput } from "../core/types";

export type HandoffArgs = { carry?: string };
export type HandoffDetails = { request?: string; at?: string; carry?: number; herdra?: string };

/**
 * `handoff` card: one line while collapsed (`⇢ handoff · recorded · applies at the next idle
 * boundary`), the first line of the carry-over as the body, and the full carry text, request id
 * and refusal reason only when expanded. This is a manual owner action, never a routine step.
 */
export function createHandoffRenderer() {
	return createBoxedToolRenderer<HandoffArgs, HandoffDetails | undefined>(buildHandoffBox);
}

function buildHandoffBox({ args, result, options, theme, text, pending, error, context }: BoxedToolRenderInput<HandoffArgs, HandoffDetails | undefined>): ToolUiBoxModel {
	const details = result?.details;
	const carry = String(args.carry ?? "");
	const tone = error ? "error" : pending ? "pending" : "success";
	const title = `${statusIcon(theme, tone)} ${toolName(theme, "handoff")}`;
	if (error) {
		const message = (text || "Handoff failed.").trim();
		return {
			title,
			status: "refused",
			tone,
			sections: [section("Error", [theme.fg("error", truncatePlain(message, options.expanded ? 1200 : 240))])],
		};
	}
	const status = pending ? "recording…" : "recorded · applies at the next idle boundary";
	const titleLine = joinTitleParts([status, durationLabel(context.state)]);
	if (!options.expanded) {
		return {
			title,
			status: titleLine,
			tone,
			body: [theme.fg("muted", truncatePlain(carrySummary(carry) || "no carry-over text", 160))],
		};
	}
	// Expanded shows the carry as it was recorded, line by line and wrapped, so nothing is clipped;
	// the collapsed body's first line would only repeat it, so it is left out here.
	const carryLines = carry.replace(/\r/g, "").split("\n").map((line) => theme.fg("toolOutput", line.length ? line : " "));
	return {
		title,
		status: titleLine,
		tone,
		sections: [
			{ title: "Carry-over", lines: carryLines, wrap: true },
			section(undefined, [
				details?.request ? fieldLine(theme, "request", details.request, "dim") : undefined,
				details?.carry ? fieldLine(theme, "carry", `${details.carry} characters`, "dim") : undefined,
				details?.at ? fieldLine(theme, "recorded", details.at, "dim") : undefined,
			]),
		],
	};
}

/** The carry's first line as a one-line summary; Markdown heading and list markers are structure, not content. */
function carrySummary(carry: string): string {
	const first = carry.replace(/\r/g, "").split("\n").map((line) => line.trim()).find(Boolean) ?? "";
	return first.replace(/^#{1,6}\s+/, "").replace(/^(?:[-*+>]|\d+[.)])\s+/, "").trim();
}
