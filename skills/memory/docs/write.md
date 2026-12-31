# Memory write

1. Use pathless `tools.mcp__memory__memory_read` to confirm the target scope and existing paths.
2. Search for an overlapping note with `tools.mcp__memory__memory_search`; read it with `tools.mcp__memory__memory_read`.
3. Choose a path relative to the scope: directly in the scope or in an optional topic folder such as `research/`, `runbooks/`, or `references/`. Use `scope: "global"` only for knowledge that is not project-specific.
4. New note: `tools.mcp__memory__memory_write({ path, content })`. It fails if the note exists. For a targeted change, use `tools.mcp__memory__memory_edit` with an `oldText` that occurs exactly once. For a whole-note rewrite, use the Obsidian CLI.
5. Content is an OKF concept: frontmatter with `type`, and preferably `title`, `description`, `created`, `updated`, and ISO-8601 `timestamp`. Memory notes carry no topical tags, so write no `tags` field. Preserve unknown frontmatter fields. When changing an existing note substantively, refresh `updated` and `timestamp` in the same write or edit.
6. Verify the final note with `tools.mcp__memory__memory_read`; correct metadata with `tools.mcp__memory__memory_edit`.

The memory tools are served by the local `memory` MCP server and called from codemode. Paths end in `.md` and may not contain `..`, backslashes, or segments starting with `.`; the tools reject them. A single call carries about 90 KB of text at most. Do not create empty placeholders. `index.md` and `log.md` are reserved OKF names. Paths do not determine OKF metadata. Obsidian Sync propagates the change; there is nothing to push.
