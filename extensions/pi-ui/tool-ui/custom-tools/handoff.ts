import { createBoxedToolRenderer } from "../core/card";
import { durationLabel, fieldLine, joinTitleParts, section, statusIcon, toolName, truncatePlain } from "../core/text";
import type { ToolUiBoxModel, BoxedToolRenderInput } from "../core/types";

export type HandoffArgs = { carry?: string };
export type HandoffDetails = { request?: string; at?: string; carry?: number; herdra?: string };

/**
 * `handoff` card: one line while collapsed (`⇢ handoff · recorded · applies at the next idle
 * boundary`), the first line of the carry-over as the body, and the boxed carry text, request id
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
	const first = carry.split("\n").map((line) => line.trim()).find(Boolean) ?? "";
	const sections = options.expanded ? [section("Carry-over", [
		theme.fg("toolOutput", truncatePlain(carry, 3000)),
		details?.request ? fieldLine(theme, "request", details.request, "dim") : undefined,
		details?.carry ? fieldLine(theme, "carry", `${details.carry} characters`, "dim") : undefined,
		details?.at ? fieldLine(theme, "recorded", details.at, "dim") : undefined,
	])] : [];
	return {
		title,
		status: joinTitleParts([status, durationLabel(context.state)]),
		tone,
		body: [theme.fg("muted", truncatePlain(first || "no carry-over text", 160))],
		sections,
	};
}
