import { McpServer } from "@modelcontextprotocol/server";
import * as z from "zod/v4";
import { parseFrontmatter } from "./okf.ts";
import { relativeToRoot, resolveNotePath, scopeRoot, type NoteScope } from "./paths.ts";
import { editNote, openSession, writeNote } from "./session.ts";

const SEARCH_FILE_LIMIT = 50;
const SEARCH_LINE_LIMIT = 80;
const LIST_LIMIT = 80;

const scopeSchema = z.enum(["project", "global"]).describe("Memory scope. Defaults to project.");
const searchScopeSchema = z.enum(["project", "global", "all"]).describe("Memory scope to search. Defaults to project.");
const projectSchema = z.string().optional().describe("Project ID whose memory to use instead of the current project's (normalized like pi-memory.projectId, for example 'example-project'). Applies to the project scope.");

const searchOutputSchema = z.object({
	files: z.array(z.string()),
	count: z.number(),
	scope: z.enum(["project", "global", "all"]),
	query: z.string(),
	projectId: z.string(),
});

const readOutputSchema = z.object({
	scope: z.enum(["project", "global"]),
	projectId: z.string(),
	path: z.string().optional(),
	vaultPath: z.string().optional(),
	chars: z.number().optional(),
	root: z.string().optional(),
	notes: z.array(z.object({ path: z.string(), title: z.string() })).optional(),
	count: z.number().optional(),
});

const writeOutputSchema = z.object({
	scope: z.enum(["project", "global"]),
	path: z.string(),
	chars: z.number(),
	projectId: z.string(),
	vaultPath: z.string(),
	bytes: z.number(),
	okf: z.array(z.string()).optional(),
});

const editOutputSchema = z.object({
	scope: z.enum(["project", "global"]),
	projectId: z.string(),
	path: z.string(),
	vaultPath: z.string(),
	oldChars: z.number(),
	newChars: z.number(),
});

function message(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

function text<T extends Record<string, unknown>>(value: string, details: T) {
	return { content: [{ type: "text" as const, text: value }], structuredContent: details };
}

function errorResult(value: string) {
	return { content: [{ type: "text" as const, text: value }], isError: true as const };
}

export function registerMemoryTools(server: McpServer): void {
	server.registerTool(
		"memory_search",
		{
			title: "Memory Search",
			description: "Search memory notes with Obsidian search syntax (plain words, \"exact phrase\", tag:name, /regex/, path: and property filters). Defaults to project memory. Use memory_read to inspect a matched note before detailed summaries.",
			inputSchema: z.object({
				query: z.string().describe("Obsidian search query"),
				scope: searchScopeSchema.optional(),
				project: projectSchema,
			}),
			outputSchema: searchOutputSchema,
			annotations: { readOnlyHint: true, openWorldHint: false },
		},
		async (params, ctx) => {
			const query = params.query.trim();
			const scope = params.scope ?? "project";
			try {
				if (!query) throw new Error("Provide a query to search memory notes.");
				const s = openSession(process.cwd(), params.project);
				const roots: Array<{ label: NoteScope; root: string }> = [];
				if (scope === "project" || scope === "all") roots.push({ label: "project", root: s.project });
				if (scope === "global" || scope === "all") roots.push({ label: "global", root: s.global });
				await s.client.verifyVault(ctx.mcpReq.signal);
				const sections: string[] = [];
				const files: string[] = [];
				for (const { label, root } of roots) {
					const matches = await s.client.searchContext(query, root, SEARCH_FILE_LIMIT, ctx.mcpReq.signal);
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
				if (!sections.length) return text(`No results found for "${query}".`, { files: [], count: 0, scope, query, projectId: s.projectId });
				return text(`Found ${files.length} file(s) matching "${query}":\n\n${sections.join("\n")}\n\nUse memory_read to view full content.`, { files, count: files.length, scope, query, projectId: s.projectId });
			} catch (error) {
				return errorResult(`Cannot search ${scope} memory: ${message(error)}`);
			}
		},
	);

	server.registerTool(
		"memory_read",
		{
			title: "Memory Read",
			description: "Read one memory note by its path relative to the scope root (for example 'research/topic.md') and return the exact note text. With no path, list the notes in the scope with their paths and titles.",
			inputSchema: z.object({
				path: z.string().optional().describe("Markdown note path relative to the scope root; omit to list notes in the scope"),
				scope: scopeSchema.optional(),
				project: projectSchema,
			}),
			outputSchema: readOutputSchema,
			annotations: { readOnlyHint: true, openWorldHint: false },
		},
		async (params, ctx) => {
			const scope = params.scope ?? "project";
			const relativePath = params.path ?? "";
			try {
				const s = openSession(process.cwd(), params.project);
				if (!relativePath.trim()) {
					const root = scopeRoot(scope, s.projectId);
					const files = await s.client.listMarkdown(root, true, ctx.mcpReq.signal);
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
				const content = await s.client.read(vaultPath, ctx.mcpReq.signal);
				return text(content, { scope, projectId: s.projectId, path: relativePath, vaultPath, chars: content.length });
			} catch (error) {
				return errorResult(`Cannot read ${scope}:${relativePath || "(list)"}: ${message(error)}`);
			}
		},
	);

	server.registerTool(
		"memory_write",
		{
			title: "Memory Write",
			description: "Create one new memory note. Fails if the note already exists. Content must be an OKF concept document: YAML frontmatter with a non-empty type.",
			inputSchema: z.strictObject({
				path: z.string().describe("Markdown note path relative to the scope root, ending in .md"),
				content: z.string().describe("Complete note text, including frontmatter"),
				scope: scopeSchema.optional(),
				project: projectSchema,
			}),
			outputSchema: writeOutputSchema,
			annotations: { destructiveHint: false, idempotentHint: false, openWorldHint: false },
		},
		async (params, ctx) => {
			const scope = params.scope ?? "project";
			const relativePath = params.path;
			const content = params.content;
			try {
				const s = openSession(process.cwd(), params.project);
				const { vaultPath, okf } = await writeNote(s, scope, relativePath, content, ctx.mcpReq.signal);
				const warning = okf.length ? `\nWarning: not a valid OKF concept (${okf.join(", ")}).` : "";
				return text(`Created ${scope}:${relativePath} (${content.length} chars).${warning}`, {
					scope,
					path: relativePath,
					chars: content.length,
					projectId: s.projectId,
					vaultPath,
					bytes: Buffer.byteLength(content, "utf8"),
					...(okf.length ? { okf } : {}),
				});
			} catch (error) {
				const failure = message(error);
				const detail = /File already exists|already exists|EEXIST/i.test(failure) ? "exists" : failure;
				return errorResult(`Cannot create ${scope}:${relativePath}: ${detail}`);
			}
		},
	);

	server.registerTool(
		"memory_edit",
		{
			title: "Memory Edit",
			description: "Replace one exact, unique occurrence of oldText with newText in an existing memory note. Fails if oldText is missing or matches more than once. Refresh the frontmatter updated/timestamp fields when the change is substantive.",
			inputSchema: z.object({
				path: z.string().describe("Markdown note path relative to the scope root"),
				oldText: z.string().describe("Exact text to replace; must occur exactly once"),
				newText: z.string().describe("Replacement text"),
				scope: scopeSchema.optional(),
				project: projectSchema,
			}),
			outputSchema: editOutputSchema,
			annotations: { destructiveHint: true, idempotentHint: false, openWorldHint: false },
		},
		async (params, ctx) => {
			const scope = params.scope ?? "project";
			const relativePath = params.path;
			const oldText = params.oldText;
			const newText = params.newText;
			try {
				const s = openSession(process.cwd(), params.project);
				const vaultPath = await editNote(s, scope, relativePath, oldText, newText, ctx.mcpReq.signal);
				return text(`Edited ${scope}:${relativePath} (1 replacement).`, { scope, projectId: s.projectId, path: relativePath, vaultPath, oldChars: oldText.length, newChars: newText.length });
			} catch (error) {
				return errorResult(`Cannot edit ${scope}:${relativePath}: ${message(error)}`);
			}
		},
	);
}
