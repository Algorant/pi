import { createBoxedToolRenderer } from "../core/card";
import { durationLabel, joinTitleParts, section, statusIcon, toolName, truncatePlain } from "../core/text";
import type { BoxedToolRenderInput, ToolUiBoxModel, ToolUiTone } from "../core/types";

type HistoryArgs = { phrase?: unknown; otherMachine?: unknown };
type HistoryDetails = { source?: unknown; messages?: unknown; excerpts?: unknown; skipped?: unknown };
type Excerpt = { text: string; host: string; project: string; time: string; file: string };

export function createNstarHistoryRenderer() {
  return createBoxedToolRenderer<HistoryArgs, HistoryDetails>(buildHistoryBox);
}

function buildHistoryBox({ args, result, options, theme, text, pending, error, context }: BoxedToolRenderInput<HistoryArgs, HistoryDetails>): ToolUiBoxModel {
  const details = record(result?.details);
  const tone: ToolUiTone = error ? "error" : pending ? "pending" : "success";
  const status = error ? "failed" : pending ? "searching" : `${number(details.messages)} message${number(details.messages) === 1 ? "" : "s"}`;
  const sections = [];
  if (error) {
    sections.push(section("Error", [theme.fg("error", truncatePlain(text || "Conversation history search failed", 500))]));
  } else if (!pending && text) {
    const excerpts = Array.isArray(details.excerpts) ? details.excerpts.map(excerptOf).filter((excerpt): excerpt is Excerpt => excerpt !== undefined) : [];
    if (!excerpts.length) sections.push(section("User-message excerpts", [theme.fg("muted", truncatePlain(text, 300))]));
    const shown = options.expanded ? excerpts : excerpts.slice(0, 1);
    for (const [index, excerpt] of shown.entries()) {
      const origin = `${theme.fg("accent", excerpt.host)} ${theme.fg("dim", "·")} ${theme.fg("accent", excerpt.project)} ${theme.fg("dim", "·")} ${theme.fg("muted", timeLabel(excerpt.time))}`;
      const lines = [index > 0 ? "" : undefined, origin, options.expanded ? theme.fg("dim", `file: ${excerpt.file}`) : undefined, theme.fg("toolOutput", truncatePlain(excerpt.text, options.expanded ? 1200 : 180))];
      sections.push({ ...section(undefined, lines), wrap: options.expanded });
    }
    if (!options.expanded && excerpts.length > shown.length) sections.push(section("More", [theme.fg("dim", `${excerpts.length - shown.length} additional matching message(s); expand to view`)]));
    const skipped = number(details.skipped);
    if (skipped) sections.push(section("Skipped", [theme.fg("warning", `${skipped} session file${skipped === 1 ? "" : "s"} over 32 MiB not searched`)]));
  }
  return {
    title: `${statusIcon(theme, tone)} ${toolName(theme, "Conversation History")}`,
    status: joinTitleParts([status, pending || error ? args.otherMachine === true ? "homelab-server synced store" : "local sessions" : details.source === "homelab-server" ? "homelab-server synced store" : "local sessions", durationLabel(context.state)]),
    tone: tone === "success" && number(details.skipped) ? "warning" : tone,
    body: [theme.fg("muted", `literal phrase: ${truncatePlain(stringValue(args.phrase), 120)}`)],
    sections,
  };
}

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function number(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

function stringValue(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function excerptOf(value: unknown): Excerpt | undefined {
  const entry = record(value);
  const { text, host, project, time, file } = entry;
  return [text, host, project, time, file].every((field) => typeof field === "string") ? entry as Excerpt : undefined;
}

function timeLabel(iso: string): string {
  return iso.replace("T", " ").replace(/:\d{2}Z$/, "Z");
}
