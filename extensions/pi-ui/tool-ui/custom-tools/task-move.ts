import type { Theme } from "@earendil-works/pi-coding-agent";
import { createBoxedToolRenderer } from "../core/card";
import { durationLabel, joinTitleParts, section, statusIcon, toolName, truncatePlain } from "../core/text";
import type { BoxedToolRenderInput, ToolUiBoxModel } from "../core/types";

type TaskMoveArgs = Record<string, unknown>;
type TaskMoveDetails = {
  ok?: unknown;
  args?: unknown;
  response?: unknown;
  deliveryError?: unknown;
  recordError?: unknown;
  stderr?: unknown;
};

export function createTaskMoveRenderer() {
  return createBoxedToolRenderer<TaskMoveArgs, TaskMoveDetails>(buildTaskMoveBox);
}

function buildTaskMoveBox({ args, result, options, theme, text, pending, error, context }: BoxedToolRenderInput<TaskMoveArgs, TaskMoveDetails>): ToolUiBoxModel {
  const details = record(result?.details);
  const failed = Boolean(error) || details.ok === false;
  const status = pending ? "running" : failed ? "failed" : "done";
  const action = stringValue(args.action) || "task";
  const decision = stringValue(args.decision);
  const actionLabel = action === "review" && decision ? `review · ${decision.charAt(0).toUpperCase()}${decision.slice(1)}` : action;
  const task = stringValue(args.task);
  const sections = [];
  if (!pending && (failed || options.expanded)) {
    sections.push(section(failed ? "Failure" : "Result", [theme.fg(failed ? "error" : "toolOutput", truncatePlain(text || "Task operation completed.", options.expanded ? 3000 : 600))]));
  }
  if (!pending && details.deliveryError !== undefined) sections.push(section("Delivery error", [theme.fg("error", truncatePlain(JSON.stringify(details.deliveryError), 1000))]));
  if (!pending && details.recordError !== undefined) sections.push(section("Record error", [theme.fg("error", truncatePlain(JSON.stringify(details.recordError), 1000))]));
  const body = pending
    ? [theme.fg("muted", `${actionLabel}${task ? ` · ${task}` : ""}`)]
    : options.expanded
      ? [theme.fg("muted", `${actionLabel}${task ? ` · ${task}` : ""}`), ...commandArgs(details, theme)]
      : [];
  return {
    title: `${statusIcon(theme, failed ? "error" : pending ? "pending" : "success")} ${toolName(theme, "Task Move")}`,
    status: joinTitleParts([status, actionLabel, task || undefined, durationLabel(context.state)]),
    tone: failed ? "error" : pending ? "pending" : "success",
    body,
    sections,
  };
}

function commandArgs(details: TaskMoveDetails, theme: Theme): string[] {
  const args = Array.isArray(details.args) ? details.args.filter((arg): arg is string => typeof arg === "string") : [];
  return args.length ? [theme.fg("dim", `herdra ${args.join(" ")}`)] : [];
}

function record(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function stringValue(value: unknown): string {
  return typeof value === "string" ? value : "";
}
