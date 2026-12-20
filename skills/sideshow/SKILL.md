---
name: sideshow
description: Use sideshow's native pi tools to publish visual work, revise artifacts, recover sessions, and handle browser feedback.
---

# Sideshow

**Before making any Sideshow post, read [Studio: Reports](../studio/SKILL.md#reports).**

Sideshow is a visual workspace for showing work and receiving browser feedback. Use it as a two-way loop: publish a useful visual artifact, let the user inspect and comment, then revise the artifact or publish the next meaningful step. Use native `sideshow_*` tools. This skill is the normal, self-contained operating contract.

## Installation, runtime, and startup

Sideshow is an operator-managed global mise npm tool. Mise uses Bun to install the npm-registry package, while the upstream `sideshow` command runs under Node >=22.18. Pi does not install Sideshow, rewrite its files, or replace its generated command.

Any Sideshow tool starts the configured server on demand when a local origin is stopped. The extension probes `${SIDESHOW_URL:-http://localhost:8228}` and, for localhost/127.0.0.1/`::1` only, launches the ordinary `sideshow serve` command and waits briefly for readiness. Lazy local IPv4 startup explicitly passes `--host 0.0.0.0` so localhost and the serving machine's MagicDNS/Tailscale address can reach it; an explicit IPv6 loopback origin still passes `--host ::1`. **`0.0.0.0` also exposes the server on every other IPv4 interface on that machine, not only the tailnet. MagicDNS provides naming, not access control or TLS.** Keep the existing bearer-token behavior and assess exposure before sharing sensitive content. An already-running server is not restarted or rebound. For manually started servers, `sideshow serve --host <addr>` and `SIDESHOW_HOST=<addr>` select the listener; leaving both unset preserves the server's all-interface default. It never starts a remote origin automatically. Remote origins must be started separately; a non-tailnet remote origin should use HTTPS, while plain-HTTP MagicDNS stays the accepted path between Algorant's own machines. `/sideshow status`, `/sideshow start`, and `/sideshow reset` are available.

A session is one workstream containing its Stream, posts, comments, assets, and Timeline. On the first publish, pass `sessionTitle` as the user's task name. Reuse the remembered session for that workstream. Use `newSession=true` only for an explicitly separate workstream, privacy boundary, or user request. Do not publish credentials or other secrets.

Establish a new session with one completed `sideshow_publish_post` or `sideshow_upload_asset` call before issuing other session-scoped calls. Never run calls in parallel when more than one could create or infer the remembered session; they can race into separate sessions. Use `newSession=true` on **exactly one** call: repeating it on a title-only publish and then on uploads creates several empty sessions with the same title, and there is no delete command for them (cleanup needs the API's DELETE). After the first result, pass that explicit `sessionId` to every later upload or publish. After the first result returns, pass its explicit `sessionId` to subsequent uploads or publishes when doing so removes ambiguity.

## Posts, Stream, and revisions

A post is a card in the session's chronological Stream. It has ordered surfaces, a stable id, a current version, and bounded retained prior versions. Retained versions are revision history, not additional Stream entries.

Decide whether the result is exploration or revision:

- A proposal asking Algorant to choose is a decision post; use the decision card described under **Visual-first posts**, after its visual evidence. A proposal for inspection or feedback without a decision keeps its alternatives together in one post.
- A new topic, milestone, or later round of the same decision publishes a **new post in the same session**, even if related or similarly titled. This preserves visible chronology.
- Corrections, polish, and refinement of the same artifact update that post. Use `sideshow_update_post` for a full replacement or to remove/reorder surfaces by sending the complete ordered surface list; use `sideshow_add_surface` or `sideshow_edit_surface` for a surgical change. Uncertainty defaults to a new post.

Do not use a targeted add merely to represent a new step. A concrete post id is required for revisions and replies.

## Visual-first posts

Lead with the answer and its evidence. [Choose a primitive](#choose-a-primitive) before writing the post. Every change review shows Before and After evidence, even when Algorant did not explicitly ask for before/after; every review visual has four parts: problem, why it is bad with a number (count, time, size or Big-O), fix, and Before → After. Use real captures for visible changes, a styled card for findings, and a diagram only when flow itself is the evidence. A raw table or uncaptioned default flowchart is never the visual. Keep the first visual dark; if it is HTML, use `<style>` or a kit. The owner opens their own render and lists its PNG path. Name every requested deliverable, then end with one clear ask. Put the decision card after visual evidence, not instead of it. Follow the [Studio Reports brief and examples](../studio/SKILL.md#reports) for answer-first reporting, proof, and choices-last ordering.

Here is a copyable HTML card for findings; replace the bracketed content and keep the four parts. Its variables let Sideshow's dark theme style the card; use real Before and After evidence. The `<style>`/kit requirement applies to HTML visuals, not PNGs or other image evidence. For more on choosing visual evidence, see global memory `reviews/visualize-properly.md` and `reviews/design-review-scope.md`.

```html
<style>
.review-card{background:var(--color-background-secondary,#282828);color:var(--color-text-primary,#ebdbb2);border:1px solid var(--color-border-secondary,#504945);border-radius:var(--border-radius-lg,10px);padding:1rem;font:400 1rem/1.5 var(--font-sans,system-ui,sans-serif)}
.review-card h2{font-size:1.2rem;font-weight:500;margin:0 0 .75rem}
.review-card h3{font-size:.8rem;font-weight:500;margin:0 0 .4rem;color:var(--color-text-secondary,#a89984)}
.review-grid{display:grid;grid-template-columns:1fr 1fr;gap:.75rem}
.review-part,.review-pane{border:1px solid var(--color-border-secondary,#504945);border-radius:var(--border-radius-md,8px);padding:.75rem}
.review-grid>.review-part:nth-of-type(3){grid-column:1/-1}
.review-before-after{grid-column:1/-1;display:grid;grid-template-columns:1fr 1fr;gap:.75rem}
@media(max-width:520px){.review-grid,.review-before-after{grid-template-columns:1fr}.review-before-after{grid-column:1}}
</style>
<article class="review-card">
  <h2>[Answer: one-line result]</h2>
  <div class="review-grid">
    <section class="review-part"><h3>1 · Problem</h3>[What is wrong]</section>
    <section class="review-part"><h3>2 · Why it is bad</h3>[Count, time, size or Big-O; explain its impact]</section>
    <section class="review-part"><h3>3 · Fix</h3>[What changed or is proposed]</section>
    <div class="review-before-after">
      <section class="review-pane"><h3>Before</h3>[Captioned picture or evidence]</section>
      <section class="review-pane"><h3>After</h3>[Matching captioned picture or evidence]</section>
    </div>
  </div>
  <p>[One clear ask]</p>
</article>
```

### Primitives

- Diagram: Use the family that shows the question, not a flowchart by default. For a usage store, a C4 view can show which totals stay separate; a sequence can show who approves the live switch.
- Before/after mockup: Show the same surface, crop and scale; label the original and proposed change. Example: the current usage plan’s dense table beside the shorter mockup in the same Herdra window.
- Plain heading and one-line summary: Name the subject, then explain it in one short sentence. Example: “Problem” followed by “Usage counts are spread across machines.”
- Bullet list: Put one short fact, action or reason in each bullet. Example: “Lead with desktop model and token usage.”
- Do/don’t pair: Pair an instruction with the mistake it prevents. Example: “Do show model and token usage in the popup. Don’t put sync warnings in the popup; keep them in the logs.”
- Decision card: State the ask, approval scope, choices and recommendation; let the post show the evidence. Example: “Approve the usage-store build plan?” does not approve the later bar switch.

Follow [Studio: Reports](../studio/SKILL.md#reports) for report format, including the post Do/Don’t guidance and paired examples. Keep operational warnings at the sync stage and in logs; show results on user-facing displays.

### Other post rules

- **Proof before publishing.** Inspect every image and verify each before/after pair shows the same crop of the actual change, from real data with one example carried through both. Never use captures with unrelated content, and never take a capture by opening anything over Algorant's screen. Say whether the post is ready for review or needs Algorant's decision.
- **An explanation is the typed `explanation` surface.** A post that explains a diagnosis, incident or what happened is one `{kind:"explanation", issue, how, solution}` surface: the issue, how it happened, the solution, in that order. By default that surface is the whole post: add no evidence tables, caveat lists, file paths or extra surfaces unless Algorant asks; he asks for detail when he wants it. Each field is one short plain paragraph on a single line, at most 600 characters, and all three are required. The tool refuses a missing, blank, over-length field or any line break (including a leading or trailing one), names the field and its length, and posts nothing, so shorten and resend. It is posted as ordinary Markdown (`## Issue`, `## How it happened`, `## Solution`), so no `markdown` surface is needed. Passing validation proves only the shape: before sending, check that the issue paragraph says what is wrong, the how paragraph says how it came about, and the solution paragraph says the fix, each in its own field. This applies only to explanations: research, decision and visual posts keep the visual-first format above. To change an explanation, send a typed replacement (`sideshow_update_post`, or `sideshow_edit_surface` with a `surface` of kind `explanation`); a content-only edit is plain Markdown and bypasses the limits, so do not use it on an explanation. (Format example, not typed tool usage: [the short Hokum explanation](http://desktop.tail1cefc.ts.net:8228/p/YDkcpIFYeCs) shows the three-paragraph shape.)
- **Prose meant for him carries no code identifiers, paths or flags.** Those belong in the detail sections, a quotation, or a `code` surface; the prose says what happens, not what is called.
- **Show flow only when flow is evidence.** When a flow, lifecycle or architecture relationship is what the reader must judge, use the fitting diagram rather than a paragraph of arrows; otherwise choose another primitive.
- **No `#` heading inside a body.** The post title is the title; start at `##`, one concept per post.
- **The Herdr window** is Herdra's native Sideshow mod — a floating overlay in the Herdr app that draws one session's posts as cards, not the browser page (`herdr` skill).
- `> [!NOTE]` and `> [!WARNING]` callouts are supported by the Herdr window.

## Choose a primitive

Start with what Algorant needs to see. This map chooses the artifact and how it
reaches Sideshow; [Studio](../studio/SKILL.md) owns how to make it.

| What to show | Primitive and Sideshow path | Where to start |
| --- | --- | --- |
| A system boundary or how pieces fit | C4 or architecture → native `mermaid` | [Studio: Pele](../studio/SKILL.md#pele); [C4](https://pele.run/examples/c4) or [architecture](https://pele.run/examples/architecture) |
| A change review | Four-part visual: real matched captures for visible changes, a styled card for findings; choose a diagram only when flow itself is evidence | [Matched captures](../studio/SKILL.md#mockups-and-proof); [Studio: Reports](../studio/SKILL.md#reports) |
| A branch, handoff or approval | Flowchart, sequence or state → native `mermaid`, only if the path matters | [Studio: Pele family examples](../studio/SKILL.md#family-examples) |
| Milestones or a schedule the reader must judge | Timeline for observed milestones; Gantt for an evidenced schedule → native `mermaid` | [Timeline](https://pele.run/examples/timeline) or [Gantt](https://pele.run/examples/gantt) |
| Measured values that change a choice | XY chart with units and scope → native `mermaid` | [XY chart examples](https://pele.run/examples/xychart) |
| Events over time, or who reported when | Event timeline: Mermaid `timeline`, or `html` lanes when actors matter | [Timeline](https://pele.run/examples/timeline) |
| A rule with conditions, or a count reconciliation | Markdown table: truth table, or start ± steps = end; no diagram | [Other post rules](#other-post-rules) |
| A drawing Algorant will edit | Excalidraw → reference the editable vault note in `markdown`; `image` only for optional visual evidence | [Studio: Excalidraw](../studio/SKILL.md#excalidraw) |
| A report or handout to read end to end | Words → put the document link in `markdown`; use a short post for review, not a full HTML document in a surface | [Studio: Words](../studio/SKILL.md#words) |
| Motion or a demo | fframes → put the finished clip link in `markdown`; add a representative `image` only when useful | [Studio: fframes](../studio/SKILL.md#fframes) |
| A browser interaction | `html` body fragment; `issues` or `slides` when the kit fits | [Authored surfaces and kits](#authored-surfaces) |
| A short diagnosis or incident explanation | Typed `explanation` → issue, how, solution; not an obligatory diagram | [Other post rules](#other-post-rules) |

Before drawing, read [Studio: Reports](../studio/SKILL.md#reports) for the brief and evidence order, then pick the fitting family from [Studio: Look-book](../studio/SKILL.md#look-book) (before → after, comparison, share, priority, overlap, hierarchy, how pieces fit, who talks to whom, lifecycle, decision path, timeline, schedule); a flowchart only when the path branches.

For a Pele diagram, get syntax from the [official examples](https://pele.run/examples)
or the [local showcase](../../../plan/pele-showcase/README.md). Use that syntax
with the real content, not stock example data. Send the Mermaid source to
Sideshow; it makes the image and keeps the editable source next to it. Inspect
the picture using Studio's proof rules; a local Pele render can be checked in
scratch, but is not the upload. For recorded execution steps use `trace`, not
a Pele milestone chart. The Sideshow session Timeline is separate from both.

For a finished file, use an existing link Algorant can open, or upload the
original as a file under [Assets, auth, and Timeline](#assets-auth-and-timeline)
if it meets the asset cap. Do not link a machine-local file path or create new
exposure to make a link. Name the vault and note for an editable drawing so
its original can be opened in Obsidian. Before delivery, check the picture,
confirm the link opens or the vault note exists, and state what Algorant is
being asked to judge.

## Other post formats

| job | surface | why |
| --- | --- | --- |
| a decision for him | the visual evidence, then a decision card | the evidence is judged first and the card states the ask and approval scope; see **Visual-first posts** above |
| a comparison | short `markdown` bullets or a small table with brief cells | supplemental and scannable; never a substitute for the styled four-part visual in a review |
| a README or doc | `markdown` exactly as its audience sees it | review the reader's view, not the source |
| command output | `terminal` | keeps ANSI where colour carries meaning |
| research | a Pele diagram or a few plain-heading sections with one-line summaries and short bullets, sources last | visual or short answer first; evidence follows |
| a run history | `trace` | ordered steps read as a timeline |

One session per topic (see above). [Studio](../studio/SKILL.md) owns colours, fonts and making the artifact.

## Authored surfaces

A post has one or more of these ten surface kinds. Each field belongs to specific kinds; sending a field to another kind is rejected (for example, `mermaid` accepts only its source, not `title`; surface `title` exists only on `terminal`, `code`, and `trace`):

- `html`: a rich body fragment for a UI sketch or interactive visual. It is not a document: omit `<!doctype>`, `<html>`, `<head>`, and `<body>`. `<style>` and `<script>` are allowed; scripts are confined to the sandbox iframe and cannot access the host page. Keep content in normal document flow; the card column is approximately 720–800px wide and height follows content. Never use `position: fixed`, and avoid absolute overlays in fixed-height boxes. To overlap content, use grid stacking (`display: grid` with children on `grid-area: 1 / 1`); the `slides` kit uses this pattern.
- `markdown`: prose, headings, lists, tables, links, and fenced code. Raw HTML in markdown is escaped; use `html` for live markup. Uploaded images can be embedded as `![caption](/a/<id>)`.
- `mermaid`: Mermaid source for the diagram or chart selected in [Choose a primitive](#choose-a-primitive). Write `kind:"mermaid"`; the tool renders it in the one house style for every Sideshow diagram, hand-drawn: Pele lays it out and Excalidraw draws it (Excalifont, Verdigris, rough strokes; chart series keep distinct colours), then posts it as an image surface only, on publish, update, add and edit alike; the Mermaid source is not shown in the post (Algorant does not need it). Do not render or upload it yourself and do not hard-code colors. A render failure fails the call and names the diagram; fix the source and retry (nothing was posted). Keep labels short and choose direction and grouping for the question. Optionally give nodes role colours with one Mermaid comment, `%% roles: A=aqua T=ochre W=fern` (aqua patina fern teal ochre copper oxblood; ids are the Mermaid ids); nodes default to patina, notes to ochre. To change a rendered diagram, edit its surface or replace it with `sideshow_update_post`.
- `diff`: a unified `patch` is preferred because it is compact; use `files` with filename/before/after only when no patch exists. Choose `layout` `unified` or `split`.
- `terminal`: raw command output in `text`, optionally with `cols` and `title`; ANSI SGR color/bold/italic/underline is supported, but cursor-addressing TUIs are not resolved.
- `image`: an uploaded asset reference by `assetId`, with optional `alt` and `caption`.
- `json`: any JSON-serializable value in `data` (including `null`).
- `code`: source in `code`, optionally `language`, `title`, and one-based `lineStart`.
- `explanation`: `issue`, `how` and `solution`, all required (see **Other post rules**). The tool validates it, then posts it as one Markdown surface; it accepts no other field and takes the place of a `markdown` surface for explanations.
- `trace`: ordered `steps` (`label`, optional `kind`, `detail`, ISO `ts`) rendered as a timeline, or an uploaded trace `assetId`; optional `title`. Use it for a run history such as a Worker's steps.

Pick the form by the material, not by habit: a Markdown table for a rule, cases or a reconciliation; matched captures for a visible change; a diff for edits; `mermaid` for a diagram or chart whose family matches the material; Markdown and `mermaid` both have useful native Sideshow-widget presentations. Reserve `html` for genuinely interactive or visual mockups that benefit from browser rendering; the widget shows only a short preview and opens it in the browser.

For the authoring path and Verdigris style, follow the Studio section linked from [Choose a primitive](#choose-a-primitive).

HTML is sandboxed presentation. Allowed external resources are limited to `cdnjs.cloudflare.com`, `esm.sh`, `cdn.jsdelivr.net`, `unpkg.com`, `fonts.googleapis.com`, and `fonts.gstatic.com`; images may also use any HTTPS URL, `data:` URI, or uploaded `/a/<id>` asset. Use semantic HTML and accessible labels. The injected `sendPrompt(text)` posts a surface message to the post thread for the user to relay deliberately; it does not enter the feedback loop or impersonate the user. `openLink(url)` asks for confirmation before opening an external link, and ordinary links are routed through it. Theme every color with the core variables `--color-background-primary|secondary|tertiary` (and semantic `-info|-danger|-success|-warning`), `--color-text-primary|secondary|tertiary` (and semantic variants), and `--color-border-tertiary|secondary|primary` (and semantic variants). Use `--font-sans|serif|mono` and `--border-radius-md|lg|xl`; never hard-code colors, so dark mode remains legible.

Every html surface also gets a built-in kit: bare `button`, `input`, `select`, and `textarea` are pre-styled (don't restyle them); SVG classes `t`/`ts`/`th` (text: body, small muted, heading), `box` (neutral rounded rect), `arr` (connector), `leader` (dashed guide), `node` (clickable shape), and color ramps `c-blue`, `c-teal`, `c-amber`, `c-coral`, `c-green`, `c-red`, `c-gray` (fill+stroke on shapes or a `<g>`, readable text in both themes); and an injected `<marker id="arrow">` for `marker-end="url(#arrow)"`. For diagrams use `<svg width="100%" viewBox="0 0 680 H">` with those classes. Tabler icons are available via `https://cdn.jsdelivr.net/npm/@tabler/icons-webfont@3/dist/tabler-icons.min.css` (`<i class="ti ti-check"></i>`). Style: flat (no gradients, shadows, or decorative effects), sentence case, no emoji, font weights 400 and 500 only, one concept per post (a decision's alternatives together are one concept).

The `html` surface's optional `kits` names supported bundles. Use `issues` for issue/PR/CI trees or status boards and `slides` for a `.deck` of `.slide` elements with navigation. Use only known kits; list them with `GET /api/kits` (or `sideshow kits`).

## Publish and revise operations

- New artifact or meaningful exploration: `sideshow_publish_post` with `title` and non-empty `surfaces`. The first call may set `sessionTitle`; use `session` to select a known session, or `newSession=true` to create a boundary. Do not combine `session` and `newSession`.
- Whole-card correction/refinement, including removing or reordering surfaces: `sideshow_update_post` with the post id and title and/or the complete ordered `surfaces` (use `sideshow_get_post` first for the current list).
- One-surface correction/refinement: `sideshow_add_surface` or `sideshow_edit_surface`. Targets are stable surface ids or non-negative zero-based indexes. Use `sideshow_get_post` first if ids, ordering, or content are uncertain.
- After publishing or revising, give the returned session workspace URL `/session/:sessionId` as the default user-facing handoff: it opens the full workspace with the session's posts, Stream/Timeline controls, and sidebar. When the post is something Algorant must look at or decide on (a review, a final look, a Needs-you item), hand the direct post URL `/p/<id>` instead; use the documented `/p/:postId` route. Also use the direct post URL when Algorant explicitly asks to share or isolate a single artifact. The configured origin is prepended by the tool. Unless Algorant is confirmed to be working locally, derive the serving machine's name with `tailscale status --json` → `Self.DNSName`, replace only the hostname in the handoff URL (session or direct post), and make one bounded HTTP request to that exact MagicDNS URL (e.g. `curl --noproxy '*' --max-time 3 --fail --silent --show-error --output /dev/null --write-out '%{http_code}' '<handoff-url>'`). Supply both localhost and MagicDNS handoff URLs only if localhost publication succeeded and the remote URL responds successfully; otherwise supply the reachable URL and report the remote status/error or missing DNS name explicitly, without presenting an unreachable URL as usable. Do not claim remote reachability from the local probe or DNS resolution alone. For a configured explicit remote origin, never auto-start it or substitute a machine-local MagicDNS host for that remote service.
- To export a complete post as portable Markdown, fetch `GET /api/posts/:id/markdown` with the post id. This remains documented rather than exposed as another tool because export is a simple read-only HTTP subresource and the extension's tool surface stays focused on post authoring, revision, recovery, and feedback.

## Verification budget

A successful Sideshow authoring tool result is sufficient to establish an ordinary publish or revision at its configured origin; the bounded MagicDNS HTTP check above is still required before claiming remote reachability. Return only verified reachable handoff URLs (the session workspace or direct post URL) and let the user inspect the artifact. Do not open Obscura, take screenshots, call `sideshow_get_post`, inspect the session page in a browser, drain feedback, or check network/console output merely to prove that Sideshow accepted the content.

Use browser verification only when the user explicitly requests it or when a concrete risk makes it necessary, such as interactive JavaScript, a reported rendering defect, uncertain external asset loading, or a release-critical visual gate. State the risk being checked first, then use the smallest targeted check:

1. Open the direct URL for the one surface at risk rather than the session page. The session page embeds surfaces in iframes, and a blank iframe in a browser harness is not evidence that the surface failed.
2. Take at most one screenshot for that surface. Add console or network inspection only when the risk specifically involves script execution or resource loading.
3. Stop when that question is answered. Do not inspect every surface, theme, viewport, or post unless the request requires that scope.
4. If a defect is found, revise only the affected surface and perform one focused recheck of that defect.

For static HTML mockups, prefer normal-flow layouts that fit the documented card width. Reason from the authored markup first; do not turn routine publication into an exploratory browser-testing loop.

## Recovery and feedback

After restart, session switch, or context compaction, recover instead of creating a duplicate: call `sideshow_list_posts` for the remembered/known session (or `all=true` if unknown), select the post, then call `sideshow_get_post`. Inspect current surfaces, stable ids, indexes, version, and retained history before continuing. If the intended result is meaningfully new, publish a new same-session post.

Browser comments are a backup channel: Algorant normally reviews posts and replies inline in the conversation. Never wait for browser comments unless he explicitly asks you to. Comments reach you three ways:

- Piggyback: every Sideshow write result (publish, update, surface add/edit/remove/reorder, reply) may include `userFeedback`, delivered once. Treat each as user instruction.
- Drain: `sideshow_wait_for_feedback` returns undelivered comments immediately by default. Call it when relevant, for example before revising a post Algorant was reviewing. Pass a positive `timeoutSeconds` only when he asked you to wait.
- Recovery: `sideshow_get_post` lists every comment on that post from all authors without consuming feedback. Use it when Algorant says he commented but nothing arrived. The server labels a browser comment `user` only when the viewer is same-origin (localhost or HTTPS); from a plain-HTTP MagicDNS page it is stored under the session agent's name, so drains miss it and only this recovery path shows it.

Use `sideshow_reply_to_user` for a short acknowledgement and always provide its concrete `postId`. Make substantive feedback changes with the exploration-versus-revision rule above.

## Assets, auth, and Timeline

Use `sideshow_upload_asset` for local images/files before referencing an `assetId`; it accepts a path or base64 data, not both, and rejects files over 5 MiB. Asset ids are content-addressed SHA-256 hashes, so identical bytes deduplicate and remain available while referenced; use the returned id/URL (or `/a/<id>` in markdown/HTML). The extension sends `SIDESHOW_TOKEN` as `Authorization: Bearer ...`, redacts that token from errors, and uses the configured `SIDESHOW_URL`; do not expose tokens in posts or replies.

On every `turn_end`, when a session exists, the extension resets a bounded session trace reconstructed and scoped from Pi activity. It synchronizes that trace to the session Timeline. This is broader than only the latest turn summary, separate from authored post surfaces, and observational sync must not interrupt a turn.

## Tool selection

Use `sideshow_publish_post` for new work; `sideshow_update_post` or the targeted surface tools for same-artifact corrections; `sideshow_list_posts`/`sideshow_get_post` for recovery; `sideshow_upload_asset` for files; `sideshow_wait_for_feedback` to drain undelivered comments (never wait unless asked); `sideshow_get_post` also to recover every comment on a post; and `sideshow_reply_to_user` for concrete post-thread acknowledgements. The extension's automatic local startup and `turn_end` Timeline sync need no extra tool call.
