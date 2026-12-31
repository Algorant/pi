---
name: memory
description: Use for durable memory search, read, write or edit in the operator's Obsidian vault.
---
# memory

Store curated durable knowledge, not transcripts or secrets. Search before writing. Never store secrets, tokens, private keys, cookies, `.env` content, logs, caches, or unfiltered transcripts.
Requires the [memory MCP server](../../memory/server.ts).

Memory is Markdown in the operator's Obsidian vault under `Agentic/memory/global/` and `Agentic/memory/projects/<project-id>/`, served by the local stdio `memory` MCP server (`bun run memory/server.ts`). For ordinary searches, reads, new notes, and targeted edits, use only the four memory tools from codemode: `tools.mcp__memory__memory_search`, `tools.mcp__memory__memory_read`, `tools.mcp__memory__memory_write`, and `tools.mcp__memory__memory_edit` (MCP names `mcp__memory__memory_*`). For deletes, moves, and whole-note rewrites, use the Obsidian CLI instead.

- `tools.mcp__memory__memory_search({ query, scope, project })` searches with Obsidian syntax over `project` (default), `global`, or `all`.
- `tools.mcp__memory__memory_read({ path, scope, project })` returns a note's exact text; with no `path`, it lists the notes in the scope with their paths and titles.
- `tools.mcp__memory__memory_write({ path, content, scope, project })` creates a new note only and refuses an existing path.
- `tools.mcp__memory__memory_edit({ path, oldText, newText, scope, project })` replaces one exact, unique occurrence; refresh `updated` and `timestamp` for substantive changes.

Notes need YAML frontmatter with `type`; prefer `title`, `description`, `created`, `updated`, and `timestamp`. Memory notes carry no `tags` field. Paths are relative to the scope root, end in `.md`, and stay inside the scope. Use `project` to work on another project's notes without changing settings.

When the operator asks what their notes say, search `all` first. Say where you looked if nothing turns up.

References: [setup](docs/setup.md), [search](docs/search.md), [writing](docs/write.md), [layout and metadata](docs/okf-adoption-spec.md), [import](docs/import.md), and [digest](docs/digest.md).
