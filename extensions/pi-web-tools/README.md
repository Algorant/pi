# pi-web-tools

## Purpose
web search, browser use, and other web based tools extension. powered by things like [ketch](https://github.com/1broseidon/ketch) (with its Chromium browser) and [xurl](https://github.com/xdevplatform/xurl)

## Dependencies

- ketch
- xurl
- fnox
- obsidian

## Modules

| Module | Tools | Backend |
|---|---|---|
| `index.ts` + `ketch-support.ts` + `ketch-mcp.ts` | `web_search`, `fetch_content`, `code_search`, `get_search_content` | [Ketch](#ketch-requirement) (ordered search providers, grepapp, Chromium) |
| `x-bookmarks/` | `x_bookmarks` | `xurl` launched through the fnox manifest, Obsidian CLI (shared `../lib/obsidian-cli.ts`) |

`index.ts` is the single entry point: it registers the Ketch tools and calls `registerXBookmarks(pi)` from `x-bookmarks/index.ts`. Add a new module as a subfolder exporting a `register…(pi)` function and call it from `piWebTools`; do not create a separate top-level extension for web or X access.

Researcher Subagents load this entry point but enable only the tools on their `--tools` allowlist, so module tools such as `x_bookmarks` stay unreachable there.

## Ketch tools

- `index.ts` registers `web_search`, `fetch_content`, `code_search`, and `get_search_content`.
- `fetch_content` is the single Ketch-backed scraper. Ketch owns direct HTTP, Chromium rendering, extraction, caching, and fallback behavior.
- Raw Ketch results are stored in memory for the current Pi session and can be retrieved by id. `get_search_content` returns up to 80,000 characters of the stored result's JSON text per call (`maxChars` up to 200,000) and pages with `offset`; each truncated page ends with a notice naming the exact next call, and truncated `web_search`/`fetch_content` displays name the stored id. Offsets count characters of the stored JSON text, not the displayed markdown.
- Ketch warnings from successful commands are preserved in tool output and details.

## Ketch requirement

Ketch-backed tools require the operator-managed stock `ketch` command on `PATH`. The behavior here was verified against Ketch v0.22.0 (`mcp serve` structured search output, `search_order`); that is a verified feature baseline, not a version check, and Pi enforces no version. Check the active installation with:

```sh
command -v ketch
ketch --version
```

Pi never installs, configures or selects anything in Ketch. The operator owns `~/.config/ketch/config.json`, and all three policy keys below are needed:

```sh
ketch config set backend auto            # let Ketch choose, and report which provider answered
ketch config set search_order brave,exa  # try Brave first, then keyless Exa
ketch config set browser chromium        # Chromium for JavaScript pages and eligible 403 retries
```

`search_order` alone is not enough: with an explicit `backend` (for example `brave`), Ketch does not report which provider answered, and `web_search` fails with an instruction to set `backend=auto`. `ketch browser install` provides the Chromium that `browser` names.

## Search providers

`web_search` calls the `search` tool of an internal `ketch mcp serve` process (`ketch-mcp.ts`) with only the query and limit, so Ketch follows the operator's `backend=auto` and `search_order`. Ketch tries the providers in order and returns the first that answers. A provider that answers with zero or few results counts as an answer: Ketch does not fall through to the next provider, only a provider that fails does. Each query in the output and in `details.results[]` reports:

- `backend`: the provider that actually answered (required; a response without it is an error, never guessed from text);
- `errors`: each provider that failed before it, with its (bounded) message.

The tool card shows `via <provider>` (per query, `q1 brave, q2 exa`, when queries were answered by different providers), a "Providers" list for several queries, and a "Provider failures" section. Pi does not retry or choose providers.

`ketch-mcp.ts` is a private client for that one tool: Pi's own MCP support can only register servers whose tools it then exposes to scripts and the system prompt, and Pi ships no client API. It spawns one short-lived `ketch mcp serve` per query, so nothing is registered in `mcp.json`, no extra tool is exposed, and there is no daemon. It requires a successful `initialize` and a structured result with a non-empty `backend` and well-formed results; stdout is decoded as UTF-8 and capped at 10 MiB (the CLI path's buffer); pipe errors, timeouts and cancellation settle the call and stop the child (SIGKILL after 2 s if it ignores SIGTERM). `fetch_content` and `code_search` still use the `ketch scrape` and `ketch code` commands.

## Rendered-page behavior

`fetch_content` is the only page-fetch tool. Ketch owns the fallback sequence:

```text
Ketch direct HTTP
  → Chromium for JavaScript shells, and for eligible HTTP 403 responses, which Ketch retries through the browser
  → clean Markdown extraction and cache handling
```

The operator installs and enables the browser in Ketch (`ketch browser install`, `ketch config set browser chromium`). Pi does not invoke Chromium directly. Chromium does not solve CAPTCHAs, interactive challenges, authentication failures, or IP-based blocks.

## Fetch-path policy

The extension has one page-fetch path:

- `fetch_content` calls `ketch scrape`.
- Ketch owns direct HTTP, Chromium rendering, the 403 browser retry, extraction, caching, and errors.
- The extension does not invoke Chromium, `curl`, a proxy, or another extraction service.
- Ketch remains responsible for behavior enabled in its operator-managed configuration.

If Ketch cannot render a page, Pi receives Ketch's final error.

## Search and fetch are separate

`web_search` returns titles, URLs and descriptions, plus `highlights` when the answering provider supplies an excerpt (Exa does; Brave does not). Highlights are never the page: `fetchResult` (first result) and `includeContent` (every result) always make a separate `ketch scrape` request, even when highlights are present, and put the page in `content` beside the highlights. The card labels the request (`fetch first requested`) apart from its outcome (`1/1 fetched`, failures and the warning are shown).

Use `fetch_content` for a selected URL. Ketch decides whether direct HTTP or Chromium is appropriate.

Ketch can exit successfully while warning that one page could not be fetched. The extension preserves stderr warnings and marks the result `fetchError` so this partial failure is visible instead of silently returning only the search snippet.

## X bookmarks module

`x-bookmarks/` saves Algorant's X bookmarks as notes in `Agentic/bookmarks/` of the configured Obsidian vault and curates them. Usage, note format, and the sync/curate workflow are documented in the `xurl` skill (`agent/skills/xurl/SKILL.md`, "Save and curate bookmarks").

| File | Role |
|---|---|
| `index.ts` | `registerXBookmarks(pi)`: tool schema and action dispatch |
| `xurl.ts` | one `fnox … exec -- node xurl-runner.mjs` launch per sync; its read-only xurl GETs (`whoami`, bookmarks page, conversation search) and error kinds |
| `xurl-runner.mjs` | the process fnox starts: runs each allowlisted read-only xurl argv received on stdin one at a time, answers on stdout, exits at stdin EOF or SIGTERM |
| `sync.ts` | page newest→oldest, skip saved status ids, write each page's post/author notes in one Obsidian batch, create or update `Bookmarks.base` (tool-owned), report each note's saved source text within the per-note/per-report caps plus the curate rules |
| `note.ts` | post/author note rendering, provisional title and summary, Saved text callout |
| `thread.ts` | fold the author's own follow-ups into a thread |
| `cover.ts` | pick a cover from media/quotes/articles/link previews; a text-only post gets `cover: ""` (no generated image) |
| `curate.ts` | plan-then-write title rename, summary, tags, status, related links (one batched write; a failed note is reported, the rest stand) |
| `read.ts` | read one saved post note by title or path (exact text, bounded to Pi's tool-output limit) |
| `paths.ts`, `tags.ts`, `base.ts` | vault layout and titles, tag validation/preference, the Bookmarks Base definition |

Dependencies: `xurl` with an OAuth2 user session, `fnox` with `~/.config/fnox/manifests/xurl.toml` and a signed-in `pass-cli`, and a running Obsidian with its CLI. The module never writes to X.
