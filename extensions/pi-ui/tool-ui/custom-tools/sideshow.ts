import type { Theme } from "@earendil-works/pi-coding-agent";
import { formatSize } from "@earendil-works/pi-coding-agent";
import { createBoxedToolRenderer } from "../core/card";
import { durationLabel, fieldLine, hiddenHint, joinTitleParts, section, statusIcon, toolName as renderToolName, truncatePlain } from "../core/text";
import type { BoxedToolRenderInput, ToolUiBoxModel, ToolUiTone } from "../core/types";
import { codePointLength, EXPLANATION_FIELD_LIMIT, hasLineBreak, EXPLANATION_FIELDS, EXPLANATION_REFUSAL_PREFIX } from "../../../pi-sideshow/explanation";

/**
 * Narrow helper for the codemode card's nested-call row. pi-sideshow tools are
 * codemode-only, so a script's call to one appears as a row in that card. This
 * recognises the four surface writers and, when their bounded arguments parse
 * and carry an explanation surface, summarises the three field lengths and
 * surfaces the one known refusal diagnostic. Any other call, unparseable
 * argument text or call without an explanation returns undefined, and the
 * caller keeps its existing row.
 */
const SURFACE_WRITERS = new Set(["sideshow_publish_post", "sideshow_update_post", "sideshow_add_surface", "sideshow_edit_surface"]);
const SHOWN_EXPLANATIONS = 3;

type NestedCallLike = { name: string; args?: string; status?: string; error?: string };
export type SideshowExplanationRow = { summary: string; diagnostic: string[] };

function explanationSurfaces(args: unknown): Array<Record<string, unknown>> {
  if (!args || typeof args !== "object") return [];
  const record = args as Record<string, unknown>;
  const candidates = [...(Array.isArray(record.surfaces) ? record.surfaces : []), record.surface];
  return candidates.filter((item): item is Record<string, unknown> => Boolean(item) && typeof item === "object" && (item as { kind?: unknown }).kind === "explanation");
}

function fieldCount(theme: Theme, key: string, value: unknown): string {
  if (value === undefined) return theme.fg("error", `${key} missing`);
  if (typeof value !== "string") return theme.fg("error", `${key} invalid`);
  const length = codePointLength(value.trim());
  if (length === 0) return theme.fg("error", `${key} blank`);
  if (hasLineBreak(value)) return theme.fg("error", `${key} line break`);
  return length > EXPLANATION_FIELD_LIMIT ? theme.fg("error", `${key} ${length}/${EXPLANATION_FIELD_LIMIT}`) : `${key} ${length}`;
}

export function sideshowExplanationRow(theme: Theme, call: NestedCallLike, expanded: boolean): SideshowExplanationRow | undefined {
  if (!SURFACE_WRITERS.has(call.name) || !call.args) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(call.args);
  } catch {
    return undefined;
  }
  const surfaces = explanationSurfaces(parsed);
  if (surfaces.length === 0) return undefined;

  const groups = surfaces.slice(0, SHOWN_EXPLANATIONS).map((surface) => EXPLANATION_FIELDS.map(({ key }) => fieldCount(theme, key, surface[key])).join(" · "));
  const more = surfaces.length > SHOWN_EXPLANATIONS ? ` +${surfaces.length - SHOWN_EXPLANATIONS} more` : "";
  const summary = `${theme.fg("muted", surfaces.length > 1 ? `${surfaces.length} explanations` : "explanation")} ${groups.join(theme.fg("muted", " | "))}${more}`;

  const refusal = call.status === "error" ? /Explanation refused[^\n]*/.exec(call.error ?? "")?.[0] : undefined;
  // Only the known validation diagnostic is shown without expanding; other failures keep the existing presentation.
  const diagnostic = refusal && refusal.startsWith(EXPLANATION_REFUSAL_PREFIX.trimEnd())
    ? [`  ${theme.fg("error", truncatePlain(refusal, expanded ? 700 : 240))}`]
    : [];
  return { summary, diagnostic };
}

export type SideshowReadToolName = "sideshow_find" | "sideshow_get_post" | "sideshow_asset";

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

/**
 * Boxed cards for the Sideshow read tools. Collapsed keeps the query/post/path and
 * the result count or key ids; expanded shows the hit list, surface details or asset
 * path, and failures show the actual refusal/error text.
 */
export function createSideshowReadRenderer(kind: SideshowReadToolName) {
  return createBoxedToolRenderer<Record<string, unknown>, Record<string, unknown>>((input) => buildSideshowReadBox(kind, input));
}

function buildSideshowReadBox(kind: SideshowReadToolName, { args, result, options, theme, text, pending, error, context }: BoxedToolRenderInput<Record<string, unknown>, Record<string, unknown>>): ToolUiBoxModel {
  const details = record(result?.details);
  const tone: ToolUiTone = error ? "error" : pending ? "pending" : "success";
  const title = `${statusIcon(theme, tone)} ${renderToolName(theme, kind)}`;
  if (error) {
    const message = String(details.error ?? text ?? "Sideshow request failed.").trim() || "Sideshow request failed.";
    const lines = message.split("\n").map((line) => line.trim()).filter(Boolean);
    const shown = options.expanded ? lines : [truncatePlain(message, 240)];
    const errorSection = section("Error", shown.map((line) => theme.fg("error", truncatePlain(line, options.expanded ? 1200 : 240))));
    return { title, status: "failed", tone, sections: [{ ...errorSection, wrap: options.expanded }] };
  }
  if (pending) {
    const body = kind === "sideshow_find"
      ? [theme.fg("muted", `query: ${truncatePlain(String(args?.query ?? ""), 120)}`)]
      : kind === "sideshow_get_post"
        ? [theme.fg("muted", `post: ${truncatePlain(String(args?.id ?? ""), 80)}${args?.compact ? " · compact" : " · full"}`)]
        : [theme.fg("toolOutput", String(args?.path ?? ""))];
    return { title, status: "running…", tone, body };
  }
  if (kind === "sideshow_find") return findBox(theme, details, options.expanded, context.state, title, tone);
  if (kind === "sideshow_get_post") return getPostBox(theme, details, options.expanded, context.state, title, tone);
  return assetBox(theme, details, options.expanded, context.state, title, tone);
}

function findBox(theme: Theme, details: Record<string, unknown>, expanded: boolean, state: { startedAt?: number; endedAt?: number }, title: string, tone: ToolUiTone): ToolUiBoxModel {
  const query = String(details.query ?? "").trim();
  const hits = Array.isArray(details.hits) ? details.hits.map(record) : [];
  const status = joinTitleParts([`"${truncatePlain(query, 40)}"`, `${hits.length} hit${hits.length === 1 ? "" : "s"}`, durationLabel(state)]);
  if (!hits.length) return { title, status, tone, body: [theme.fg("muted", "No matching posts")] };
  if (!expanded) {
    const body = hits.slice(0, 3).map((hit) => `${theme.fg("accent", String(hit.id ?? "?"))} ${theme.fg("toolOutput", truncatePlain(String(hit.title ?? "Untitled"), 60))} ${theme.fg("muted", `v${hit.version ?? "?"}`)}`);
    if (hits.length > 3) body.push(hiddenHint(theme, hits.length - 3, "hit", false));
    return { title, status, tone, body };
  }
  const lines = hits.flatMap((hit) => {
    const head = `${theme.fg("accent", String(hit.id ?? "?"))} ${theme.fg("toolOutput", String(hit.title ?? "Untitled"))} ${theme.fg("muted", `v${hit.version ?? "?"} · ${hit.updatedAt ?? ""} · ${hit.sessionId ?? ""}`)}`;
    const snippet = String(hit.snippet ?? "").trim();
    return snippet ? [head, `  ${theme.fg("dim", snippet)}`] : [head];
  });
  return { title, status, tone, body: [fieldLine(theme, "query", query, "toolOutput")], sections: [{ ...section("Hits", lines), wrap: true }] };
}

function getPostBox(theme: Theme, details: Record<string, unknown>, expanded: boolean, state: { startedAt?: number; endedAt?: number }, title: string, tone: ToolUiTone): ToolUiBoxModel {
  const compact = details.compact === true;
  const surfaces = Array.isArray(details.surfaces) ? details.surfaces.map(record) : [];
  const images = Array.isArray(details.images) ? details.images.map(String) : [];
  const postId = String(details.postId ?? details.id ?? "");
  const postTitle = String(details.title ?? "");
  const kinds = surfaces.map((surface) => String(surface.kind ?? "?")).filter(Boolean);
  const status = joinTitleParts([
    compact ? "compact" : "full",
    postTitle ? truncatePlain(postTitle, 48) : postId,
    `v${details.version ?? "?"}`,
    `${surfaces.length} surface${surfaces.length === 1 ? "" : "s"}`,
    images.length ? `${images.length} image${images.length === 1 ? "" : "s"}` : undefined,
    durationLabel(state),
  ]);
  const body = [theme.fg("muted", kinds.length ? `surfaces: ${kinds.join(", ")}` : "no surfaces")];
  if (!expanded) return { title, status, tone, body };
  const postLines = [
    fieldLine(theme, "id", postId),
    fieldLine(theme, "session", details.sessionId),
    fieldLine(theme, "title", postTitle),
    fieldLine(theme, "version", details.version),
    details.updatedAt ? fieldLine(theme, "updated", details.updatedAt, "muted") : undefined,
    fieldLine(theme, "images", images.length ? images.join(", ") : "none", "muted"),
  ].filter((line): line is string => Boolean(line));
  const surfaceLines = surfaces.map((surface, index) => {
    const kind = String(surface.kind ?? "surface");
    const id = surface.id ? ` · ${surface.id}` : "";
    const assetId = kind === "image" && surface.assetId ? ` · ${surface.assetId}` : "";
    return `${theme.fg("accent", `[${index}]`)} ${kind}${theme.fg("muted", `${id}${assetId}`)}`;
  });
  return { title, status, tone, sections: [section("Post", postLines), ...(surfaceLines.length ? [section("Surfaces", surfaceLines)] : [])] };
}

function assetBox(theme: Theme, details: Record<string, unknown>, expanded: boolean, state: { startedAt?: number; endedAt?: number }, title: string, tone: ToolUiTone): ToolUiBoxModel {
  const id = String(details.id ?? "");
  const path = String(details.path ?? "");
  const bytes = Number(details.bytes ?? 0);
  const contentType = String(details.contentType ?? "");
  const status = joinTitleParts([
    id ? truncatePlain(id, 18) : undefined,
    contentType || undefined,
    bytes ? formatSize(bytes) : undefined,
    durationLabel(state),
  ]);
  const body = [theme.fg("toolOutput", path || "(no path)")];
  if (!expanded) return { title, status, tone, body };
  const lines = [
    fieldLine(theme, "id", id),
    fieldLine(theme, "path", path, "toolOutput"),
    fieldLine(theme, "bytes", `${bytes} (${formatSize(bytes)})`, "muted"),
    fieldLine(theme, "content-type", contentType || "unknown", "muted"),
  ];
  return { title, status, tone, sections: [section("Details", lines)] };
}
