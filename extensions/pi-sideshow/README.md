# pi-sideshow

## Purpose
dedicated extension for [sideshow](https://github.com/modem-dev/sideshow)

## Dependencies
- sideshow

## Overview

`pi-sideshow` is a custom Pi extension for publishing visual posts to a Sideshow browser board and receiving browser feedback. Its self-contained operating and design contract lives in `agent/skills/sideshow/SKILL.md`.

Sideshow is an operator-managed global mise npm tool. Bun is the mise npm-backend installer; the upstream `sideshow` command runs under Node >=22.18. Pi does not install Sideshow, rewrite its files, or replace its generated command.

## Local integration

- `index.ts` registers native tools and `/sideshow status|start|reset`.
- `http.ts` handles HTTP requests, authentication, post-link handoff URLs, bounded output, and lazy local startup.
- `schema.ts` provides provider-compatible inline schemas for `html`, `markdown`, `mermaid`, `diff`, `terminal`, `image`, `json`, `code`, `trace`, and `explanation`.
- `validation.ts` performs provider-safe local validation. It also refuses exactly two nameless pictures, before anything is sent: an `html` surface with no `h1`–`h6` that has text, and an `image` surface with no non-empty `caption` (the window takes the picture's name from these). This holds for publish, update, add and edit, including a content-only edit of an `html` surface (`index.ts` reads the post to find the target's kind) and an older unnamed image resent through update. A `mermaid` surface is never refused for lacking a name.
- `explanation.ts` owns the typed `explanation` surface (`issue`, `how`, `solution`: required, one single-line paragraph each, at most 600 characters counted as code points). `validation.ts` refuses a violation before anything is sent, naming the field and its length, and `index.ts` lowers every surface through `lowerExplanation` right after validating (publish, update, add, edit-with-`surface`) so a typed path cannot skip the cap. It posts as plain Markdown (`## Issue`, `## How it happened`, `## Solution`, with block syntax at the start of a field escaped); Sideshow needs no new kind. A content-only `sideshow_edit_surface` and a hand-written `markdown` surface are ordinary Markdown and are not checked, by design. The pi-ui codemode card summarises field lengths and shows the refusal for these calls (`pi-ui/tool-ui/custom-tools/sideshow.ts`).
- `mermaid.ts` renders every `kind:"mermaid"` surface hand-drawn before any post call, through one path: Pele lays it out, the Excalidraw bridge (`~/Projects/excalidraw/bridge/pele2excalidraw.ts`, a `bun` subprocess) turns it into native Excalidraw elements and Excalidraw's exporter draws the PNG (2x, Verdigris). There is no plain-Pele fallback; a machine without the bridge checkout fails the call clearly. Publish, update, add and edit post it as an uploaded `image` surface only; the Mermaid source is not posted (Algorant does not need it visible). An optional `caption` on the mermaid surface is the picture's name and is carried to that image. A Pele failure throws, naming the diagram, and posts nothing.
- `state.ts` reconstructs the remembered session from Pi tool results.
- `trace.ts` synchronizes bounded Pi turn activity to the Sideshow Session Timeline on `turn_end`.
- `read.ts` registers the read/asset tools: `sideshow_find` searches post titles and post text (never comments) by opening `~/.sideshow/sideshow.db` (or `SIDESHOW_DB`/`SIDESHOW_DATA`'s sibling `.db`) read-only with `bun:sqlite` (`readonly: true`, `PRAGMA query_only = ON`), the extension's only database access because Sideshow has no search route; `sideshow_get_post` keeps its full mode and adds `compact: true` over `GET /api/posts/:id` for title, current surfaces, and image asset ids without history or comments; `sideshow_asset` downloads `GET /a/:id` only to an explicit absolute local path outside any Git work tree, without creating directories. All three return structured output for codemode scripts (`hits[0].id`, `post.images[0]`) and have boxed pi-ui read cards. The approved design came from [Sideshow read commands](http://desktop.tail1cefc.ts.net:8228/p/Dzs9aA5YUHQ).

The extension also provides post recovery (including every comment on a post), targeted surface mutation, asset upload, a feedback drain, and concrete post-thread replies.

## Basic use

1. Use a Sideshow tool. With a local origin, it probes and lazily starts the existing CLI (`sideshow serve`) when needed. Explicit remote origins are never started automatically. `/sideshow start` is an explicit alternative.
2. Publish with `sideshow_publish_post`; hand over its returned post link `/p/:postId`, not its session; publish, update, add and edit results all give it. The link uses this machine's MagicDNS name when the configured origin is loopback, while requests still use the local origin. If Tailscale cannot provide the machine name, publishing still succeeds and the result reports that the link is unavailable instead of printing localhost.
3. Revise with `sideshow_update_post` or a targeted surface tool.
4. Use `sideshow_list_posts` and `sideshow_get_post` after restart or context compaction to recover state; `sideshow_find` searches posts by title or text, compact `sideshow_get_post` returns current content and `images`, and `sideshow_asset` saves one asset to an explicit path.
5. Browser comments are a backup channel. Every write result surfaces piggybacked `userFeedback`; `sideshow_wait_for_feedback` drains undelivered comments immediately by default and waits only with an explicit `timeoutSeconds`; `sideshow_get_post` lists every comment on a post from all authors without consuming feedback. The server labels a browser comment `user` only from a same-origin viewer (localhost or HTTPS); from plain-HTTP MagicDNS it is stored under the session agent's name and only `sideshow_get_post` shows it.

The default server URL is `${SIDESHOW_URL:-http://localhost:8228}`. Startup logs are written under `${PI_CODING_AGENT_DIR:-~/.pi/agent}/logs`. The extension uses direct HTTP routes including `/api/posts`, `/api/comments`, and `/api/assets`, and sends `SIDESHOW_TOKEN` as a bearer token. Lazy startup binds a local IPv4 origin (`localhost` or `127.0.0.1`) to `0.0.0.0`, so the server can answer at both localhost and the serving machine's MagicDNS/Tailscale address. `0.0.0.0` listens on **all IPv4 interfaces**, including other machine interfaces; MagicDNS is naming, not access control or TLS. Treat the service as exposed to those interfaces and retain the existing `SIDESHOW_TOKEN` behavior. An explicit IPv6 loopback origin still binds to `::1`. For manual starts, use `sideshow serve --host <addr>` or `SIDESHOW_HOST=<addr>`; unset host configuration keeps Sideshow's all-interface default. A running server is used as-is and is not rebound by the extension.

Sideshow also provides `GET /api/posts/:id/markdown` for a portable Markdown export of a complete post. The extension documents this read-only endpoint instead of adding a separate tool, preserving the focused post-centric tool surface while keeping export available when an agent needs it.

## Scope

The current extension includes canonical post tools, session/list/get recovery, targeted surface edits, session reconstruction, provider-safe validation, authentication and redaction, aborts and truncation, Timeline synchronization, and lean local lazy startup. Other renderer, listener, diagnostics, test-post, and URL behavior remains subject to the explicit follow-up review.

Run the end-to-end check against a live Sideshow server with:

```sh
./validate-canonical.sh
```
