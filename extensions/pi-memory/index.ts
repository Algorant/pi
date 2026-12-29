import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { parseFrontmatter } from "./okf";
import { relativeToRoot, resolveNotePath, scopeRoot, type NoteScope } from "./paths";
import { editNote, openSession, writeNote } from "./session";

type SearchScope = NoteScope | "all";

const SEARCH_FILE_LIMIT = 50;
const SEARCH_LINE_LIMIT = 80;
const LIST_LIMIT = 80;

const scopeSchema = Type.Union([Type.Literal("project"), Type.Literal("global")], { description: "Memory scope. Defaults to project." });
const projectSchema = Type.Optional(Type.String({ description: "Project ID whose memory to use instead of the current project's (normalized like pi-memory.projectId, for example 'example-project'). Applies to the project scope." }));

/** The `project` parameter, or undefined for the current project. An empty value is an error, not "current". */
function projectParam(params: { project?: unknown }): string | undefined {
	return params.project === undefined || params.project === null ? undefined : String(params.project);
}

function text(value: string, details: Record<string, unknown>) {
	return { content: [{ type: "text" as const, text: value }], details };
}

export default function registerMemory(pi: ExtensionAPI) {
	pi.registerTool({
		name: "memory_search",
		exposure: "codemode",
		label: "Memory Search",
		description: "Search memory notes with Obsidian search syntax (plain words, \"exact phrase\", tag:name, /regex/, path: and property filters). Defaults to project memory. Use memory_read to inspect a matched note before detailed summaries.",
		promptSnippet: "Use memory_search for ordinary retrieval.",
		parameters: Type.Object({
			query: Type.String({ description: "Obsidian search query" }),
			scope: Type.Optional(Type.Union([Type.Literal("project"), Type.Literal("global"), Type.Literal("all")], { description: "Memory scope to search. Defaults to project." })),
			project: projectSchema,
		}),
		async execute(_id, params, signal, _onUpdate, ctx) {
			const query = String(params.query ?? "").trim();
			if (!query) throw new Error("Provide a query to search memory notes.");
			const scope = (params.scope || "project") as SearchScope;
			const s = openSession(pi, ctx.cwd, projectParam(params));
			const roots: Array<{ label: NoteScope; root: string }> = [];
			if (scope === "project" || scope === "all") roots.push({ label: "project", root: s.project });
			if (scope === "global" || scope === "all") roots.push({ label: "global", root: s.global });
			await s.client.verifyVault(signal);
			const sections: string[] = [];
			const files: string[] = [];
			for (const { label, root } of roots) {
				const matches = await s.client.searchContext(query, root, SEARCH_FILE_LIMIT, signal);
				const lines: string[] = [];
				for (const match of matches) {
					const relative = relativeToRoot(root, match.file);
					if (relative === null) continue;
					files.push(`${label}:${relative}`);
					// Property, tag, and path filters match a file without any matching line.
					if (!match.matches.length) lines.push(relative);
					for (const hit of match.matches) lines.push(`${relative}:${hit.line}: ${hit.text}`);
				}
				if (lines.length) sections.push(`## ${label} matches`, ...lines.slice(0, SEARCH_LINE_LIMIT));
			}
			if (!sections.length) return text(`No results found for "${query}".`, { files: [], count: 0, scope, query });
			return text(`Found ${files.length} file(s) matching "${query}":\n\n${sections.join("\n")}\n\nUse memory_read to view full content.`, { files, count: files.length, scope, projectId: s.projectId, query });
		},
	});

	pi.registerTool({
		name: "memory_read",
		exposure: "codemode",
		label: "Memory Read",
		description: "Read one memory note by its path relative to the scope root (for example 'research/topic.md') and return the exact note text. With no path, list the notes in the scope with their paths and titles.",
		parameters: Type.Object({
			path: Type.Optional(Type.String({ description: "Markdown note path relative to the scope root; omit to list notes in the scope" })),
			scope: Type.Optional(scopeSchema),
			project: projectSchema,
		}),
		async execute(_id, params, signal, _onUpdate, ctx) {
			const scope = (params.scope || "project") as NoteScope;
			const s = openSession(pi, ctx.cwd, projectParam(params));
			const relativePath = params.path === undefined || params.path === null ? "" : String(params.path);
			if (!relativePath.trim()) {
				const root = scopeRoot(scope, s.projectId);
				const files = await s.client.listMarkdown(root, true, signal);
				const notes = files.flatMap((file: { path: string; text: string }) => {
					const relative = relativeToRoot(root, file.path);
					if (relative === null) return [];
					const title = parseFrontmatter(file.text).fields.title?.trim() || "(untitled)";
					return [{ path: relative, title }];
				});
				const listed = notes.slice(0, LIST_LIMIT).map((note: { path: string; title: string }) => `  ${note.path} — ${note.title}`);
				if (notes.length > LIST_LIMIT) listed.push(`  ... ${notes.length - LIST_LIMIT} more`);
				const out = notes.length
					? `${scope} notes (${notes.length}):\n${listed.join("\n")}`
					: `No notes in ${scope} memory.`;
				return text(out, { scope, projectId: s.projectId, root, notes, count: notes.length });
			}
			const vaultPath = resolveNotePath(scopeRoot(scope, s.projectId), relativePath);
			const content = await s.client.read(vaultPath, signal);
			return text(content, { scope, projectId: s.projectId, path: relativePath, vaultPath, chars: content.length });
		},
	});

	pi.registerTool({
		name: "memory_write",
		exposure: "codemode",
		label: "Memory Write",
		description: "Create one new memory note. Fails if the note already exists. Content must be an OKF concept document: YAML frontmatter with a non-empty type.",
		parameters: Type.Object({
			path: Type.String({ description: "Markdown note path relative to the scope root, ending in .md" }),
			content: Type.String({ description: "Complete note text, including frontmatter" }),
			scope: Type.Optional(scopeSchema),
			project: projectSchema,
		}, { additionalProperties: false }),
		async execute(_id, params, signal, _onUpdate, ctx) {
			const scope = (params.scope || "project") as NoteScope;
			const content = String(params.content);
			const s = openSession(pi, ctx.cwd, projectParam(params));
			const { vaultPath, okf } = await writeNote(s, scope, String(params.path), content, signal);
			const warning = okf.length ? `\nWarning: not a valid OKF concept (${okf.join(", ")}).` : "";
			return text(`Created ${scope}:${params.path} (${content.length} chars).${warning}`, { scope, projectId: s.projectId, path: String(params.path), vaultPath, chars: content.length, bytes: Buffer.byteLength(content, "utf8"), okf: okf.length ? okf : undefined });
		},
	});

	pi.registerTool({
		name: "memory_edit",
		exposure: "codemode",
		label: "Memory Edit",
		description: "Replace one exact, unique occurrence of oldText with newText in an existing memory note. Fails if oldText is missing or matches more than once. Refresh the frontmatter updated/timestamp fields when the change is substantive.",
		parameters: Type.Object({
			path: Type.String({ description: "Markdown note path relative to the scope root" }),
			oldText: Type.String({ description: "Exact text to replace; must occur exactly once" }),
			newText: Type.String({ description: "Replacement text" }),
			scope: Type.Optional(scopeSchema),
			project: projectSchema,
		}),
		async execute(_id, params, signal, _onUpdate, ctx) {
			const scope = (params.scope || "project") as NoteScope;
			const s = openSession(pi, ctx.cwd, projectParam(params));
			const oldText = String(params.oldText);
			const newText = String(params.newText);
			const vaultPath = await editNote(s, scope, String(params.path), oldText, newText, signal);
			return text(`Edited ${scope}:${params.path} (1 replacement).`, { scope, projectId: s.projectId, path: String(params.path), vaultPath, oldChars: oldText.length, newChars: newText.length });
		},
	});
}
