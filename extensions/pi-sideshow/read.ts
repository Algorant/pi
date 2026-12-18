import { Database } from "bun:sqlite";
import { existsSync } from "node:fs";
import { lstat, realpath, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, parse, resolve } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { SideshowState } from "./state";
import { rememberSession } from "./state";
import {
	authHeaders,
	baseUrl,
	clampLimit,
	ensureSideshowAvailable,
	postUrl,
	redact,
	requestJson,
	sessionUrl,
	truncateText,
} from "./http";
import {
	AssetOutputSchema,
	AssetSchema,
	FindPostsOutputSchema,
	FindPostsSchema,
	GetPostOutputSchema,
	GetPostSchema,
	type AssetInput,
	type FindPostsInput,
	type GetPostInput,
} from "./schema";
import { createSideshowReadRenderer } from "../pi-ui/tool-ui/custom-tools/sideshow";

type TextResult = { content: Array<{ type: "text"; text: string }>; details: Record<string, unknown>; structuredContent: unknown };
type PostSurface = Record<string, unknown>;

function asRecord(value: unknown): Record<string, unknown> {
	return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function asArray(value: unknown): PostSurface[] {
	return Array.isArray(value) ? value.map(asRecord) : [];
}

function stringValue(value: unknown): string | undefined {
	return typeof value === "string" && value.trim() ? value : undefined;
}

function requireString(record: Record<string, unknown>, key: string, label: string): string {
	const value = stringValue(record[key]);
	if (!value) throw new Error(`Sideshow response was missing ${label}.`);
	return value;
}

function jsonText(value: unknown): string {
	return JSON.stringify(value, null, 2);
}

function textResult(text: string, details: Record<string, unknown>, structuredContent: unknown): TextResult {
	return { content: [{ type: "text", text: truncateText(text) }], details, structuredContent };
}

/** Match the running Sideshow server's SQLite path selection. */
function sideshowDbPath(): string {
	const jsonPath = process.env.SIDESHOW_DATA ?? join(homedir(), ".sideshow", "sideshow.json");
	return process.env.SIDESHOW_DB ?? `${jsonPath.replace(/\.json$/, "")}.db`;
}

function escapeLike(value: string): string {
	return value.replace(/[\\%_]/g, "\\$&");
}

function collapseWhitespace(value: string): string {
	return value.replace(/\s+/g, " ").trim();
}

function surfaceText(surface: PostSurface): string {
	const kind = stringValue(surface.kind) ?? "";
	switch (kind) {
		case "html":
			return typeof surface.html === "string" ? surface.html.replace(/<[^>]*>/g, " ") : "";
		case "markdown":
			return typeof surface.markdown === "string" ? surface.markdown : "";
		case "mermaid":
			return typeof surface.mermaid === "string" ? surface.mermaid : "";
		case "code":
			return [surface.title, surface.language, surface.code].filter((value): value is string => typeof value === "string").join(" ");
		case "terminal":
			return [surface.title, surface.text].filter((value): value is string => typeof value === "string").join(" ");
		case "diff": {
			const parts = [surface.patch];
			for (const file of asArray(surface.files)) {
				parts.push(file.filename, file.before, file.after);
			}
			return parts.filter((value): value is string => typeof value === "string").join(" ");
		}
		case "json":
			return surface.data === undefined ? "" : JSON.stringify(surface.data);
		case "trace": {
			const parts = [surface.title];
			for (const step of asArray(surface.steps)) {
				parts.push(step.label, step.kind, step.detail);
			}
			return parts.filter((value): value is string => typeof value === "string").join(" ");
		}
		case "image":
			return [surface.alt, surface.caption].filter((value): value is string => typeof value === "string").join(" ");
		case "explanation":
			return [surface.issue, surface.how, surface.solution].filter((value): value is string => typeof value === "string").join(" ");
		default:
			return "";
	}
}

function parseSurfaces(value: unknown): PostSurface[] {
	if (typeof value === "string") {
		try {
			return asArray(JSON.parse(value));
		} catch {
			return [];
		}
	}
	return asArray(value);
}

function postText(surfaces: unknown): string {
	return parseSurfaces(surfaces)
		.map(surfaceText)
		.filter((text) => text.trim().length > 0)
		.join(" ");
}

function snippetFor(text: string, terms: string[]): string | undefined {
	const normalized = collapseWhitespace(text);
	if (!normalized) return undefined;
	const lower = normalized.toLowerCase();
	let index = -1;
	for (const term of terms) {
		const found = lower.indexOf(term);
		if (found !== -1 && (index === -1 || found < index)) index = found;
	}
	if (index === -1) return undefined;
	const start = Math.max(0, index - 60);
	const end = Math.min(normalized.length, start + 180);
	const body = normalized.slice(start, end);
	return `${start > 0 ? "…" : ""}${body}${end < normalized.length ? "…" : ""}`;
}

function readFindHits(input: FindPostsInput): Array<Record<string, unknown>> {
	const query = String(input?.query ?? "").trim();
	if (!query) throw new Error("sideshow_find requires a non-empty query.");
	const terms = [...new Set(query.toLowerCase().split(/\s+/).filter(Boolean))];
	const limit = Math.min(100, clampLimit(input?.limit, 20));
	const dbPath = sideshowDbPath();
	if (!existsSync(dbPath)) throw new Error(`Sideshow database not found at ${dbPath}. Start Sideshow or set SIDESHOW_DB.`);

	// SQLite is opened read-only (SQLITE_OPEN_READONLY) and additionally guarded
	// with query_only, so search can never write to the live Sideshow database.
	const db = new Database(dbPath, { readonly: true, create: false });
	try {
		db.exec("PRAGMA query_only = ON");
		const where = terms.map(() => "(lower(title) LIKE ? ESCAPE '\\' OR lower(surfaces) LIKE ? ESCAPE '\\')").join(" AND ");
		const statement = db.prepare(`SELECT id, sessionId, title, surfaces, createdAt, updatedAt, version FROM posts WHERE ${where} ORDER BY updatedAt DESC, createdAt DESC`);
		const params = terms.flatMap((term) => {
			const pattern = `%${escapeLike(term)}%`;
			return [pattern, pattern];
		});
		const rows = statement.all(...params) as Array<Record<string, unknown>>;
		const hits: Array<Record<string, unknown>> = [];
		for (const row of rows) {
			const title = String(row.title ?? "");
			const text = postText(row.surfaces);
			const haystack = `${title}\n${text}`.toLowerCase();
			if (!terms.every((term) => haystack.includes(term))) continue;
			const snippet = snippetFor(text, terms);
			hits.push({
				id: String(row.id ?? ""),
				sessionId: String(row.sessionId ?? ""),
				title,
				version: Number(row.version ?? 0),
				createdAt: String(row.createdAt ?? ""),
				updatedAt: String(row.updatedAt ?? ""),
				...(snippet ? { snippet } : {}),
			});
			if (hits.length >= limit) break;
		}
		return hits;
	} finally {
		db.close();
	}
}

function formatFindText(query: string, hits: Array<Record<string, unknown>>): string {
	if (!hits.length) return `No Sideshow posts match "${query}".`;
	const lines = [`${hits.length} Sideshow post(s) matching "${query}" (newest first):`];
	for (const hit of hits) {
		const snippet = stringValue(hit.snippet);
		lines.push(`${hit.id} ${hit.title} v${hit.version} ${hit.updatedAt}${snippet ? `\n  ${snippet}` : ""}`);
	}
	return lines.join("\n");
}

function imagesOf(surfaces: PostSurface[]): string[] {
	const images: string[] = [];
	for (const surface of surfaces) {
		if (stringValue(surface.kind) !== "image") continue;
		const assetId = stringValue(surface.assetId);
		if (assetId && !images.includes(assetId)) images.push(assetId);
	}
	return images;
}

function surfaceBody(surface: PostSurface): string {
	const kind = stringValue(surface.kind) ?? "";
	switch (kind) {
		case "markdown":
			return String(surface.markdown ?? "");
		case "html":
			return String(surface.html ?? "");
		case "mermaid":
			return String(surface.mermaid ?? "");
		case "code": {
			const header = [stringValue(surface.title), stringValue(surface.language)].filter(Boolean).join(" · ");
			return `${header ? `${header}\n` : ""}${String(surface.code ?? "")}`;
		}
		case "terminal":
			return String(surface.text ?? "");
		case "diff": {
			if (stringValue(surface.patch)) return String(surface.patch);
			const files = asArray(surface.files);
			if (!files.length) return "";
			return files.map((file) => `${String(file.filename ?? "")}\n--- before\n${String(file.before ?? "")}\n+++ after\n${String(file.after ?? "")}`).join("\n\n");
		}
		case "json":
			return surface.data === undefined ? "undefined" : jsonText(surface.data);
		case "trace": {
			const title = stringValue(surface.title);
			const steps = asArray(surface.steps).map((step, index) => {
				const label = String(step.label ?? "");
				const kindPart = stringValue(step.kind) ? ` [${step.kind}]` : "";
				const detail = stringValue(step.detail) ? ` — ${step.detail}` : "";
				return `${index + 1}. ${label}${kindPart}${detail}`;
			});
			return [title, ...steps].filter(Boolean).join("\n");
		}
		case "image": {
			const lines = [`assetId: ${String(surface.assetId ?? "")}`];
			if (stringValue(surface.alt)) lines.push(`alt: ${surface.alt}`);
			if (stringValue(surface.caption)) lines.push(`caption: ${surface.caption}`);
			return lines.join("\n");
		}
		case "explanation":
			return [`issue: ${String(surface.issue ?? "")}`, `how: ${String(surface.how ?? "")}`, `solution: ${String(surface.solution ?? "")}`].join("\n");
		default:
			return jsonText(surface);
	}
}

function formatCompactPost(post: Record<string, unknown>, surfaces: PostSurface[], images: string[]): string {
	const lines = [
		`Post ${post.id}: ${post.title}`,
		`session: ${post.sessionId}`,
		`version: ${post.version} · updated: ${post.updatedAt ?? "unknown"}`,
		`images: ${images.length ? images.join(", ") : "none"}`,
	];
	surfaces.forEach((surface, index) => {
		const header = `[${index}] ${stringValue(surface.kind) ?? "surface"}${stringValue(surface.id) ? ` (${surface.id})` : ""}`;
		const body = surfaceBody(surface);
		lines.push("", header, body);
	});
	return lines.join("\n");
}

/**
 * Every comment on one post, any author, read without moving the server's
 * delivery cursor (only author=user reads advance it). Recovers comments the
 * server attributed to the session agent, e.g. browser comments sent from a
 * non-same-origin viewer.
 */
async function readPostComments(sessionId: string, postId: string, signal?: AbortSignal): Promise<Array<Record<string, unknown>>> {
	const query = new URLSearchParams({ session: sessionId, surface: postId, after: "0" });
	const result = asRecord(await requestJson(`/api/comments?${query}`, {}, signal));
	return asArray(result.comments);
}

function isInsideGitWorkTree(start: string): string | undefined {
	const path = resolve(start);
	let cursor = parse(path).root;
	const segments = path.slice(cursor.length).split(/[\\/]+/).filter(Boolean);
	for (const segment of segments) {
		cursor = join(cursor, segment);
		if (existsSync(join(cursor, ".git"))) return cursor;
	}
	return undefined;
}

async function validateAssetTarget(pathValue: string): Promise<string> {
	const raw = pathValue.trim();
	if (!raw) throw new Error("sideshow_asset requires a non-empty path.");
	if (!isAbsolute(raw)) throw new Error(`sideshow_asset requires an absolute local path; got "${raw}".`);
	const target = resolve(raw);
	const parent = dirname(target);
	let parentStat;
	try {
		parentStat = await stat(parent);
	} catch {
		throw new Error(`sideshow_asset parent directory does not exist: ${parent}.`);
	}
	if (!parentStat.isDirectory()) throw new Error(`sideshow_asset parent is not a directory: ${parent}.`);

	let realParent: string;
	try {
		realParent = await realpath(parent);
	} catch (error) {
		throw new Error(`sideshow_asset could not resolve parent directory ${parent}: ${redact(error)}`);
	}
	for (const candidate of new Set([parent, realParent])) {
		const repoRoot = isInsideGitWorkTree(candidate);
		if (repoRoot) throw new Error(`sideshow_asset refuses to write inside a Git work tree (${repoRoot}): ${target}. Name a path outside any repository, such as /tmp/.`);
	}

	try {
		const existing = await lstat(target);
		if (existing.isDirectory()) throw new Error(`sideshow_asset target is a directory: ${target}.`);
		if (existing.isSymbolicLink()) throw new Error(`sideshow_asset refuses to write through a symbolic link: ${target}.`);
	} catch (error) {
		if ((error as { code?: string })?.code !== "ENOENT") throw error;
	}
	return target;
}

async function downloadAsset(input: AssetInput, signal?: AbortSignal): Promise<TextResult> {
	const assetId = String(input?.id ?? "").trim();
	if (!assetId) throw new Error("sideshow_asset requires a non-empty asset id.");
	const target = await validateAssetTarget(String(input?.path ?? ""));
	await ensureSideshowAvailable();
	let response: Response;
	try {
		response = await fetch(`${baseUrl()}/a/${encodeURIComponent(assetId)}`, { headers: authHeaders(), signal });
	} catch (error) {
		throw new Error(redact(`sideshow server not reachable at ${baseUrl()} — start it with: sideshow serve (${redact(error)})`));
	}
	if (!response.ok) {
		const detail = truncateText((await response.text().catch(() => "")).trim(), 300);
		throw new Error(redact(`sideshow asset ${assetId} failed: ${response.status} ${response.statusText}${detail ? ` — ${detail}` : ""}`));
	}
	const bytes = new Uint8Array(await response.arrayBuffer());
	const contentType = response.headers.get("content-type")?.split(";")[0]?.trim() || "application/octet-stream";
	await writeFile(target, bytes);
	return textResult(
		`Saved Sideshow asset ${assetId} to ${target} (${bytes.byteLength} bytes, ${contentType})`,
		{ id: assetId, path: target, bytes: bytes.byteLength, contentType, baseUrl: baseUrl() },
		{ id: assetId, path: target, bytes: bytes.byteLength, contentType },
	);
}

export function registerReadTools(pi: ExtensionAPI, state: SideshowState): void {
	pi.registerTool({
		name: "sideshow_find",
		exposure: "codemode",
		label: "Sideshow Find",
		description: "Search Sideshow posts by words in the title or post text (never comments). Reads ~/.sideshow/sideshow.db read-only; Sideshow has no search route. Returns matching posts newest first with id, sessionId, title, version, timestamps, and a text snippet.",
		promptSnippet: "Find Sideshow posts by words in their title or text.",
		promptGuidelines: [
			"Use sideshow_find to locate a Sideshow post by words before reading it; pass compact:true to sideshow_get_post when you only need its current content or image asset ids.",
		],
		parameters: FindPostsSchema,
		outputSchema: FindPostsOutputSchema,
		...createSideshowReadRenderer("sideshow_find"),
		async execute(_toolCallId, params: FindPostsInput) {
			const hits = readFindHits(params);
			const query = String(params?.query ?? "").trim();
			return textResult(formatFindText(query, hits), { query, count: hits.length, hits }, hits);
		},
	});

	pi.registerTool({
		name: "sideshow_get_post",
		exposure: "codemode",
		label: "Sideshow Get Post",
		description: "Get one Sideshow post through GET /api/posts/:id. Full mode returns the post fields (including current surfaces with stable ids and zero-based indexes, current version, and full bounded retained history) plus every comment on the post under postComments (all authors, read without consuming feedback). Pass compact=true for only title, current version, current surfaces, and image asset ids, without history or comments.",
		promptSnippet: "Inspect one Sideshow post; pass compact:true for title, current surfaces, and image asset ids without history or comments.",
		promptGuidelines: [
			"Use sideshow_get_post before a targeted surface edit when ids or current content are uncertain, and after sideshow_list_posts during restart or compaction recovery.",
			"Use compact:true when you only need the current post content or its image asset ids (post.images) for sideshow_asset.",
		],
		parameters: GetPostSchema,
		outputSchema: GetPostOutputSchema,
		...createSideshowReadRenderer("sideshow_get_post"),
		async execute(_toolCallId, params: GetPostInput, signal) {
			const post = asRecord(await requestJson(`/api/posts/${encodeURIComponent(params.id)}`, {}, signal));
			const postId = requireString(post, "id", "post id");
			const sessionId = requireString(post, "sessionId", "session id");
			rememberSession(state, sessionId);
			const surfaces = asArray(post.surfaces);
			const images = imagesOf(surfaces);
			const url = sessionUrl(sessionId);
			const artifactUrl = postUrl(postId);
			const base = {
				id: postId,
				sessionId,
				title: String(post.title ?? ""),
				version: Number(post.version ?? 0),
				...(stringValue(post.createdAt) ? { createdAt: post.createdAt as string } : {}),
				...(stringValue(post.updatedAt) ? { updatedAt: post.updatedAt as string } : {}),
				surfaces,
				images,
			};
			if (params.compact) {
				return textResult(
					formatCompactPost(base, surfaces, images),
					{ ...base, compact: true, postId, url: url ?? null, sessionUrl: url ?? null, postUrl: artifactUrl ?? null, baseUrl: baseUrl() },
					base,
				);
			}
			const comments = await readPostComments(sessionId, postId, signal);
			const structured = {
				...base,
				history: Array.isArray(post.history) ? post.history : [],
				postComments: comments,
			};
			return textResult(
				jsonText({ ...post, postComments: comments }),
				{ ...post, post, postId, sessionId, comments, images, compact: false, url: url ?? null, sessionUrl: url ?? null, postUrl: artifactUrl ?? null, baseUrl: baseUrl() },
				structured,
			);
		},
	});

	pi.registerTool({
		name: "sideshow_asset",
		exposure: "codemode",
		label: "Sideshow Asset",
		description: "Download one Sideshow asset (GET /a/:id) to an explicit absolute local file path, and only that path. The path must be outside any Git work tree; no directories are created implicitly.",
		promptSnippet: "Save a Sideshow image or asset to an explicit local path outside any repository.",
		promptGuidelines: [
			"Use sideshow_asset with post.images[0] from compact sideshow_get_post to save an image to an explicit path such as /tmp/p1.png.",
		],
		parameters: AssetSchema,
		outputSchema: AssetOutputSchema,
		...createSideshowReadRenderer("sideshow_asset"),
		async execute(_toolCallId, params: AssetInput, signal) {
			return downloadAsset(params, signal);
		},
	});
}
