---
name: studio
description: "House style for things made for a person to see: which tool fits which job, the shared Verdigris look and taste rules, and one section each for Pele (Mermaid text to Verdigris SVG/PNG diagrams and charts), Words (Markdown to a self-contained Verdigris HTML document or a terminal view), Excalidraw (editable drawings in Algorant's Obsidian vault) and fframes (videos in code). Use when creating or shipping a diagram, chart, drawing, document, handout, video, screenshot, README or site image, demo clip or other visual artifact, or choosing which tool to make it with; Sideshow renders its own mermaid surfaces hand-drawn with Pele + Excalidraw."
metadata:
  short-description: Which creation tool for which job, and the shared house style
---

# Studio

House style for things made for a person to see. Pick the tool by the job
(table below), apply the shared style, then follow that tool's section. Each
kind of creation has its own section in the same shape (when to use, how, the
rules that matter); a new kind gets a new section and a row in the table.

Requirements: Bun, the local studio install at `~/.local/share/pi-studio`
(`pele`, `@resvg/resvg-js` and `@pierre/words`, all `latest`), and Liberation
Sans/Mono for PNG output. One-time setup, and the command both renderers print
when the install is missing:

    mkdir -p ~/.local/share/pi-studio
    cp ~/.pi/agent/skills/studio/package.json ~/.local/share/pi-studio/
    cd ~/.local/share/pi-studio && bun install

Refresh that install with `bun update` in the same directory.

## Which tool for which job

| Job | Tool | Result |
| --- | --- | --- |
| A diagram or chart from text (flow, sequence, state, architecture, timeline, xychart, …) for notes, READMEs, plans, research artifacts, image views or presentations | [Pele](#pele) | Verdigris SVG and PNG files |
| A diagram in Pi chat | Pi's built-in Mermaid renderer ([Mermaid in Pi chat](#mermaid-in-pi-chat)) | Unicode diagram in the transcript when supported and narrow enough; otherwise source |
| A diagram in a Sideshow post | [Sideshow: choose a primitive](../sideshow/SKILL.md#choose-a-primitive), then `kind:"mermaid"` | Sideshow renders it hand-drawn (Pele layout, Excalidraw drawing); do not render or upload files yourself |
| A document someone reads end to end: a report, spec, research write-up or handout, especially one with math, tables or diagrams | [Words](#words) | a self-contained Verdigris HTML page, or a terminal view |
| A short report for Sideshow review | [Reports](#reports) | Answer first, one decisive visual, choices last; link supporting detail |
| A drawing Algorant opens and edits by hand: a sketch, a whiteboard, a layout he will move around | [Excalidraw](#excalidraw) | an `.excalidraw.md` drawing in his vault |
| A video, animation, motion graphic, teaser, title card or poster | [fframes](#fframes) | a rendered video (draft first) |

Reach for Pele first for a diagram or chart deliverable; use a fenced Mermaid
block for a compact diagram being discussed in Pi chat, and Sideshow's Mermaid
surface for a diagram in a Sideshow post. Choose Words for a whole document,
Excalidraw only when Algorant will work on the drawing himself, and fframes
only for motion or a rendered video. Use the [Sideshow primitive map](../sideshow/SKILL.md#choose-a-primitive)
to put any of these artifacts in a post.

## Shared style

### Verdigris palette

Everything uses Algorant's Verdigris palette (`~/Projects/verdigris`;
canonical data in `palette/verdigris.json`). Verdigris is a dark theme:
design dark first, and offer light only as an optional convenience (for
example `prefers-color-scheme`), never as a default, a first option or a
recommended pick. Never show Algorant a light-mode render, screenshot or
mockup unless he asks for one (AGENTS.md *Dark mode only*): capture apps and
pages in their dark mode.

| Core | Hex | Role |
| --- | --- | --- |
| ashbronze | `#665c54` | background / weathered metal |
| vellum | `#ebdbb2` | foreground / warm text |
| fern | `#8ec07c` | bright green accent |
| patina | `#689d6a` | primary green |
| aqua | `#83a598` | cool aqua accent |
| ochre | `#e6bf86` | warm brass accent |

Additional colours for roles outside the core: moss `#70764a`
(additions/success), teal `#458588` (secondary blue-teal), oxblood `#74363d`
(removals/errors; a fill, too dark for text: red text uses `#c66f70`),
goldenrod `#b8863b` (warnings/search), deep copper `#b9805f`
(changes/caution), ink-violet `#8989b0` (rare accent).

Each tool carries its own tuned Verdigris: Pele's
[`pele/verdigris.json`](pele/verdigris.json), the Excalidraw skill's `V`
table of stored colours, and fframes' `verdigris-dark` preset plus its
`verdigris-paper` light convenience (never the default). Use those rather
than pasting raw hex.

### Taste rules

- **Smallest thing that works.** Use the smallest suitable diagram; about 12
  nodes at most, otherwise split it. In video, several short scenes beat one
  long one.
- **Short labels.** One idea per node in a few words; detail goes in the
  reply or the text around it, not the picture.
- **Colour shows role.** Give the same kind of thing the same colour, and use
  only a few roles per piece.
- **Real content.** Label illustrative data as illustrative; never invent
  values shown as real. Copy and calls to action that are not in the source
  are Algorant's to give.
- **Look before showing.** View the rendered PNG or an extracted frame yourself with the `read` tool before reporting it, and fix crowding, overlaps, crossed arrows and low contrast (small muted text on dark is the least readable) before Algorant sees it.
- Taste, brand and visible results are Algorant's call (global AGENTS.md,
  *Only Algorant decides*): deliver visible work for his look.

### Media fidelity

Highest quality wins (Algorant: "highest quality wins always unless some other important mitigating factor involved").

- **Stills** (screenshots, README, site and gallery images): ship the original lossless file, byte for byte. Set the display size in markup (`width="…"`); never make derived thumbnails or re-encode to JPEG or lossy WebP.
- **Video and animation:** keep source resolution and frame rate and encode for quality, not to a size (H.264 CRF 18 or lower, as in Verdigris's showcase-clips recipe). Where only an image format plays inline (a looping README demo), use lossless animated WebP at native size.
- **Caps come last.** Check a host or tool cap (GitHub 10 MB per video attachment, Sideshow 5 MiB per asset) only after the best version exists. If a cap forces a smaller copy, keep the master, label the copy a preview wherever it appears, and never ship the preview as the deliverable.
- **Mitigating factors are concrete:** a hard host cap, a source that is itself lossy, privacy redaction, or Algorant's explicit choice. A smaller repo or page weight is not one.
- **Say what was lost.** A delivery names every lossy, downscaled or sped-up step and its reason. A number Algorant gave ("about 10 seconds", "q90") is quoted as his words, never turned into a cap or target.
- **Context views are not output.** The 1024 px image limit in global AGENTS.md governs what you load into context; judge detail on crops of the original, never on a downscaled copy.

### Mockups and proof

A mockup of something Algorant will see in Obsidian, a Pi pane or the Herdr app is made by the real generator or renderer, in that real target, at 1:1, with representative real data. An HTML or hand-painted sketch is allowed only labelled 'direction, not for approval'. As-built proof is a capture from the same target, shown beside the approved image at 1:1 (crop, never shrink). Re-painting with the mockup's own painter proves nothing.

## Reports

Use this look-book when writing a Sideshow report or another result that needs a person to judge it. Keep the main brief short (about 250 words is a soft limit): answer first, put one visual beside the claim it proves, leave choices until last, and put supporting detail behind links. Every review visual has four parts: the problem, why it is bad with a number (count, time, size or Big-O), the fix, and Before → After. Choose evidence by material: matched captures for a visible change, a styled card for findings, and a diagram only when flow itself is evidence. Keep an exact diff or short real trace beside the styled four-part visual when it proves the claim; neither replaces it. A comparison table is supplemental only. Keep caveats that could change the choice in the brief.

### Paired examples

#### Short report
- **YES:** [Readable reports: lead with the decision](http://desktop.tail1cefc.ts.net:8228/p/zZ8Q9EOYPLY) opens with the recommendation, places evidence beside it, and puts alternatives last; supporting notes are linked.
- **NO:** [herdra-web, first draft (version 1)](http://desktop.tail1cefc.ts.net:8228/p/T5CMEqbEtNQ) is the earlier version retained in post history: an extended scope explanation, several mockups and long detail precede its decision. Compare version 1, not the current revision.

#### Evidence in reading order
- **YES:** Start with the behavior that needs judgment; put its one-line claim beside the exact diff, capture or test that proves it; link supporting hunks in that same order. [Research source trail](http://desktop.tail1cefc.ts.net:8228/p/3SAyNYT5Uyo)
- **NO:** Repository order, or proof gathered in a separate appendix. [Plannotator: Guided Review](https://plannotator.ai/code-review#guided-review)

#### Unambiguous feedback
- **YES:** Quote the exact sentence, or name the post, section or visible label and the requested change. On a revision, say what changed and show that spot again. [Lavish issue #499](https://github.com/kunchenguid/lavish-axi/issues/499)
- **NO:** Ask for thoughts, or leave someone to reconstruct which version “move that” referred to. [Lavish issue #499](https://github.com/kunchenguid/lavish-axi/issues/499)

#### Behavior over time
- **YES:** Name the input and observed outcome in order—for example, “Sent feedback, then the row returned to Working, then the owner received the same note”—with a short real trace or clip at that step; link the rest of the run. [ProofShot](https://github.com/AmElmo/proofshot)
- **NO:** An end-state screenshot or “E2E passed” presented as proof of delivery. [ProofShot](https://github.com/AmElmo/proofshot)

#### Inspect before choosing (interactive comparisons only)
- **YES:** Let Algorant open either view, then ask the choice separately; say what it authorizes, and bring the final look back. [Lavish issue #412](https://github.com/kunchenguid/lavish-axi/issues/412)
- **NO:** One click both opens the preview and submits a choice, or a prototype button is treated as approval. [Lavish issue #412](https://github.com/kunchenguid/lavish-axi/issues/412)

All four guidance pairs and their source notes: [research source trail](http://desktop.tail1cefc.ts.net:8228/p/3SAyNYT5Uyo).

For a Sideshow post, start with its one-line answer and the visual evidence that proves it; use short plain headings and bullets, then alternatives/decision and linked details. Do not use large tables or prose-heavy cells, phrase headers such as “What you get”, bold questions instead of headings, or process narration, hashes and paths as the lead. Say what approval covers and what returns for review. Show proposals as proposals, never as live results; keep missing/offline/stale markers off results displays. Browser feedback stays scoped to its post thread; it does not replace Herdra Review.

Sideshow authors: follow this section before publishing; see [Sideshow’s visual-first post rules](../sideshow/SKILL.md#visual-first-posts) and [primitive map](../sideshow/SKILL.md#choose-a-primitive) for the post shape and evidence type.

## Mermaid in Pi chat

Use a top-level fenced `mermaid` block for a small diagram you want to read in
Pi's transcript. Pi renders supported diagrams as Unicode in the TUI; rendering
can fall back to the original source when syntax is unsupported or the drawing
is wider than the available message width. That width depends on the terminal
and message layout, so a wide diagram is better as a Pele image or a Sideshow
Mermaid surface.

In Pi 1.6.0 this compact flowchart renders inline and demonstrates decisions,
labeled edges, `<br/>` label breaks and multi-node edges:

```mermaid
flowchart TD
    A[Inbox: open requests<br/>and replies] --> B{Needs attention?}
    B -->|yes| C[Ask the owner]
    B -->|no| D[Nothing to do]
    C & D --> E[Herdra replies]
```

If a diagram falls back to source, shorten labels or split it rather than
relying on a fixed column cutoff. Keep inline Mermaid for a compact diagram in
the ongoing conversation. Use a Sideshow Mermaid surface when it belongs in a
Sideshow post, or Pele when you need SVG/PNG files for a README, note, plan or
presentation. Those image-based outputs are more suitable when a diagram is
wide or needs a shareable visual.

## Pele

### When to use
Use Pele for the smallest diagram or chart that answers the question. Show a
change as before/after first; use a flowchart only when the path or branch
itself is the evidence. Keep labels readable and label illustrative data.
For Sideshow, go back to [Choose a primitive](../sideshow/SKILL.md#choose-a-primitive)
and send one `kind:"mermaid"` source per diagram. The local command below is for
files outside Sideshow, not a second publishing path.

### Render
Resolve the bundled script relative to this skill directory. From the input's working directory:

    bun ~/.pi/agent/skills/studio/pele/render.ts diagram.mmd out/

This writes `out/diagram.verdigris.svg` (literal colours) and `out/diagram.verdigris.png` (2x), and prints their paths, dimensions and timings. Use `-` instead of the input file for stdin. Verdigris is the default; the optional last argument `pele-default` uses Pele's own colours.

### Colours
Edit this skill's `pele/verdigris.json`: direct `--pele-*` keys and hex values, initially copied from the accepted showcase palette. The next render reads it. This does not change Herdr's theme.

### Family examples
Choose the family by the question in the [Sideshow map](../sideshow/SKILL.md#choose-a-primitive).
Use the [official Pele examples](https://pele.run/examples) to find syntax for
that family, then use the [local showcase](../../../plan/pele-showcase/README.md)
for examples already rendered by Studio. Its [source files](../../../plan/pele-showcase/src/)
include agent roles, Tandem state, and an illustrative XY chart. Put the real
facts of the post into the chosen form; do not present example data as evidence.

### Look-book
First decide whether the material needs a diagram at all. Time → timeline; a rule or sum → table; a visible change → captures; edits → diff. Use these Mermaid recipes only when a relationship is the evidence. Repeating one family for every finding is a warning sign.
Twelve recipes, one per common need, checked through the hand-drawn Sideshow
renderer. Pick the family that matches what the reader must judge, and replace
the content with the post's real facts.

A flowchart is only for a path that branches. A plain sequence of steps with
no branches is a numbered list, not a diagram; when its dates matter use the
schedule (`gantt`) recipe, and when its status matters use a `kanban` board.

`block-beta` is only for aligned structures (layers, a grid of parts), not for before → after; `%% heads: id …` makes its layer titles solid:

```mermaid
block-beta
  columns 3
  h1["Sideshow"]:3
  s1["Posts"] s2["Assets"] s3["Comments"]
  h2["Excalidraw bridge"]:3
  b1["Pele layout"] b2["Excalidraw scene"] b3["resvg PNG"]
  h3["Pi agent"]:3
  p1["kind: mermaid"] p2["sideshow tools"] p3["studio skill"]
  %% heads: h1 h2 h3
  %% roles: h1=aqua s1=aqua s2=aqua s3=aqua h2=patina b1=patina b2=patina b3=patina h3=ochre p1=ochre p2=ochre p3=ochre
```

The bridge also draws `kanban` (columns tinted by `%% roles: done=fern …`),
`sankey-beta` (where a total flows and splits), `mindmap` and `journey`.
`%% roles: id=colour` (aqua, patina, fern, teal, ochre, copper, oxblood) tints
nodes, clusters and quadrants in the hand-drawn render; `%% heads: id …` makes
header nodes solid; `%% change:` colours a before → after pair. Pele ignores all three.

**Before → after.** A change. This is a pairing, not a diagram type; pick the pair by what changed:

- *Something visible* (a screen, a window, a render): real captures side by side, same crop and scale, each captioned Before or After. Never redraw it as boxes.
- *Flow itself is the evidence*: only then use the same diagram type twice with a matching layout (same nodes and edges in the same order, so only the changed parts move) and the change colouring `%% change: id=removed id=new`. Removed parts are faded oxblood, dashed and struck through; new parts are fern and heavier; everything else is muted grey. Edge ids (`P e1@--> B`) mark changed edges; an edge touching a changed node takes its colour. Put the two renders side by side in one image: render each with the bridge (`bun ~/Projects/excalidraw/bridge/pele2excalidraw.ts before.mmd out/`), join them with `magick before.png after.png +append pair.png`, and post that as an image surface. This is an evidence-specific choice, not the default for a change review.
- *A list of textual swaps*: a plain Markdown table with Before and After columns, not a drawing. The table is supplemental only: a review still needs its styled four-part visual, and when Algorant asks for before/after, it also needs a matching image pair (global AGENTS.md *"Before/after" means pictures*).

Example (structure or flow, from task-887): how a task moves, drawn twice.

```mermaid
flowchart TD
  U["Up next"] --> C["Owner runs tandem claim"]
  C --> P["In progress"]
  P e1@-->|owner blocks by hand| B["Blocked"]
  B e2@-->|owner resumes by hand| P
  P --> D["Worker runs accord deliver"]
  D --> K["Owner runs tandem complete"]
  K --> F["Done"]
  P e3@-->|owner releases by hand| U
  %% change: C=removed D=removed K=removed e1=removed e2=removed e3=removed
```

```mermaid
flowchart TD
  U["Up next"] --> C["dendra_start claims it"]
  C --> P["In progress"]
  P e1@-->|needs input or paused| B["Blocked"]
  B e2@-->|resumed| P
  P --> D["Worker reports ready"]
  D --> K["worker_finish completes it"]
  K --> F["Done"]
  P e3@-->|discard: retry| U
  %% change: C=new K=new e1=new e2=new e3=new
```

Reads well because the two layouts match box for box, so the eye goes straight to the struck-out owner steps on the left and the green agent steps on the right.

Example (textual swaps):

| Before | After |
|---|---|
| Ceph reads screen dumps | Ceph reads the durable inbox |
| Worker polls with sleep | Worker ends its turn; the inbox wakes it |
| Report is free-form text | Report is a typed `worker_report` |

**A measured comparison.** A few items on one measure, where the numbers change a choice. Family: `xychart-beta` bar.

```mermaid
xychart-beta
  title "ILLUSTRATIVE cold Pi start, median of 5 runs (s)"
  x-axis ["desktop", "laptop", "homelab-server"]
  y-axis 0 --> 6
  bar [1.8, 3.4, 4.9]
```

Reads well because the unit is in the title, the axis starts at zero, and one series keeps it uncluttered; mark example data ILLUSTRATIVE.

**Share of a whole.** How one total splits into a handful of parts. Family: `pie`.

```mermaid
pie title ILLUSTRATIVE where a Worker's time goes
  "Reading code" : 45
  "Editing" : 25
  "Checks" : 20
  "Reporting" : 10
```

Reads well because four to six slices with a legend; beyond that, use the bar chart.

**Prioritise on two axes.** Placing options by two judgements (value and effort, urgent and important). Family: `quadrantChart`; `%% roles: 1=… 4=…` tints the quadrants.

```mermaid
quadrantChart
  title ILLUSTRATIVE next fixes
  x-axis Low effort --> High effort
  y-axis Low value --> High value
  quadrant-1 Plan it
  quadrant-2 Do now
  quadrant-3 Batch later
  quadrant-4 Drop
  Timeline text: [0.3, 0.85]
  Venn labels: [0.25, 0.6]
  Bound arrows: [0.8, 0.7]
  Icon support: [0.75, 0.2]
  Font hinting: [0.2, 0.15]
  %% roles: 1=aqua 2=fern 3=teal 4=copper
```

Reads well because each quadrant names its action, and points are short labels; coordinates are 0 to 1.

**What overlaps.** Where two or three groups share traits, and what sits in the middle. Family: `venn-beta`; give sets short ids with a display label: `set Fit["Fitting family"]`.

```mermaid
venn-beta
  title What a good diagram needs
  set Fit["Fitting family"]
  set Read["Readable"]
  set Real["Real facts"]
  union Fit,Read["Stock demo"]
  union Read,Real["Plain flowchart"]
  union Fit,Real["Crowded"]
  union Fit,Read,Real["Ship it"]
```

Reads well because two or three sets, one short phrase per region; set names must be ids, so multi-word names go in brackets.

**A hierarchy.** Files, an org, or any parent-child structure the reader scans. Family: `treeView-beta`; `## note` adds a right-hand comment.

```mermaid
treeView-beta
  agent/
    extensions/
      pi-sideshow/ ## posts and assets
      pi-herdr/ ## hc runtime
    skills/
      studio/ ## this look-book
      sideshow/
    model-roles.json ## dispatch defaults
```

Reads well because indentation is the structure and notes line up in one column; keep it to what the post discusses.

**How pieces fit.** Which parts exist, where they run, and who talks to whom. Family: `C4Container`.

```mermaid
C4Container
  System_Ext(alg, "Algorant", "Browser or Herdr window")
  System_Boundary(desk, "desktop") {
    Container(pi, "Pi agent", "pi-sideshow", "Sends Mermaid source")
    Container(br, "Excalidraw bridge", "Bun", "Pele layout, rough strokes")
    Container(ss, "Sideshow server", "Node", "Stores posts and assets")
  }
  Rel(pi, br, "renders via")
  Rel(pi, ss, "publishes PNG")
  Rel(alg, ss, "views post")
  %% roles: alg=ochre
```

Reads well because one boundary groups what runs together, and each box carries name, technology and a one-line job.

**Who talks to whom, in order.** Messages between a few actors over time: a handoff, a request and its reply. Family: `sequenceDiagram`.

```mermaid
sequenceDiagram
  participant H as Herdra
  participant C as Ceph
  participant W as Worker
  H->>C: hand over the ask
  C->>W: start with a brief
  W-->>C: ready report
  C->>C: check and merge
  C-->>H: done, with evidence
```

Reads well because time runs down, each arrow is one message, and dashed arrows are replies.

**A thing's lifecycle.** The states something moves through and what moves it. Family: `stateDiagram-v2`; `state "Long name" as Id` for spaced names.

```mermaid
stateDiagram-v2
  state "In progress" as InProgress
  [*] --> Open
  Open --> InProgress: claim
  InProgress --> Delivered: deliver
  Delivered --> InProgress: rework
  Delivered --> Done: complete
  InProgress --> Blocked: block
  Blocked --> InProgress: resume
  Done --> [*]
  %% roles: Blocked=oxblood Delivered=ochre Done=fern
```

Reads well because each arrow is labelled with the action, loops (rework, resume) are visible, and colour marks the states that need attention.

**A decision path.** A process that branches: checks, yes/no outcomes, loops back. Family: `flowchart TD` with `{decision}` nodes.

```mermaid
flowchart TD
  A["Worker reports ready"] --> B{"Checks pass?"}
  B -->|no| C["Send rework note"]
  C --> A
  B -->|yes| D{"Visible to Algorant?"}
  D -->|no| E["Merge and close"]
  D -->|yes| F["Post for review"]
  F --> E
  %% roles: C=oxblood E=fern F=ochre
```

Reads well because every diamond splits the path, so the diagram shows something a list cannot.

**A timeline.** Dated events in order, grouped into eras. Family: `timeline` with `section`s; several `: event` lines stack under one date.

```mermaid
timeline
  title Hand-drawn Sideshow diagrams
  section Bridge
    Nov 24 : Pele to Excalidraw bridge
    Nov 27 : Every post hand-drawn
  section Look-book
    Nov 29 : Five recipes
    Nov 30 : Twelve recipes
           : Timeline and Venn drawn
```

Reads well because dates sit on one axis, events hang beneath them, and each section has its own colour.

**A schedule.** Work over dates: durations, overlap, what is done and what is next. Family: `gantt` with `done`, `active` and `milestone`; `todayMarker off` for a fixed picture.

```mermaid
gantt
  title ILLUSTRATIVE look-book v2 schedule
  dateFormat YYYY-MM-DD
  axisFormat %b %d
  todayMarker off
  section Bridge
    Fix timeline, Venn :done, s1, 2026-11-30, 2d
  section Recipes
    Draft twelve :active, s2, 2026-11-30, 4d
    Publish gallery :s3, after s2, 2d
  section Sign-off
    Review :milestone, after s3, 0d
```

Reads well because bars show length and overlap; done is green, active ochre, planned aqua, and the milestone marks the review.

### Use the files
Use SVG or PNG in a README, plan/research artifact or image view. Render outside the vault and deliver the file; do not write it into vault notes.

### Limits
Pele outputs SVG; the script inlines CSS functions before PNG rasterisation. Widths are Arial-table estimates, so dense diagrams and non-Latin labels can still crowd. Inspect the result; shorten or split it when needed. External Mermaid plugins are unsupported. No browser or widget change is required.

## Words

### When to use
A document someone reads end to end: a report, spec, research write-up or
handout, especially one with math, tables or diagrams. Also a quick, readable
look at a `.md` file in a terminal. For a diagram alone use Pele. If Algorant
is reviewing the whole document, make it with Words and link it from the short
[Sideshow review post](../sideshow/SKILL.md#choose-a-primitive). If the short post
itself is the entire artifact, write its Markdown in Sideshow instead.

### Render
Resolve the bundled script relative to this skill directory. From the input's
working directory:

    bun ~/.pi/agent/skills/studio/words/render.ts doc.md out/

This writes `out/doc.html` (named for the input's stem), one self-contained page
with Words' own styles, the Verdigris layer, TeX math as SVG, `mermaid` fences
as Pele SVG, GFM tables and task lists. It prints one JSON line with the path,
bytes, rendered diagram count and timing. Raw HTML is removed; pass `--trusted`
for input you wrote or otherwise trust.

For a terminal view:

    bun ~/.pi/agent/skills/studio/words/render.ts doc.md --terminal 80

This prints Words' ANSI at that width (default 80) with its 256-colour accents
remapped to Verdigris truecolour. A terminal cannot draw images, so math stays
TeX and diagrams stay Mermaid source.

### Colours
`words/verdigris.css` is the document layer over Words' installed `styles.css` at `~/.local/share/pi-studio/node_modules/@pierre/words/dist/styles.css`, and it
reads the same `pele/verdigris.json` tokens the diagrams use, so a document and
the diagrams inside it match. Edit the palette there for both.

### Use the files
Open the HTML in a browser or deliver it as a file: it needs no network and
refers to no external file. Diagrams for anywhere else come from Pele. Do not
write into the vault.

### Limits
Words' math SVGs name STIX Two Math, Cambria Math and Latin Modern Math, so a
machine with none of them falls back through its generic math and serif fonts.
A renderer that rasterises SVG text without font fallback (Obscura) shows those
glyphs as boxes, so check math in a browser or a resvg raster instead. Code
fences keep their own line length: a long line wraps in the terminal and scrolls
inside its block in the page. Look at the result before sending it.

## Excalidraw

### When to use
A drawing Algorant will open and edit himself in Obsidian, or a request to
draw, sketch or diagram something in Excalidraw, or to check what changed in
a drawing.

### How
The Excalidraw project (`~/Projects/excalidraw`) owns the working skill:
`~/Projects/excalidraw/.pi/skills/excalidraw/SKILL.md`.
Pi sessions in that repository load it; from anywhere else, read that file in
full before drawing. It holds the drawing template, the stored-colour `V`
table and the read-back and look scripts.

### Rules that matter
- Drawings go only in `Agentic/excalidraw/` in the `MasterVault` vault,
  through the Obsidian CLI and the plugin's ExcalidrawAutomate API; never
  hand-write `.excalidraw.md` files or touch Algorant's own drawings or the
  plugin's settings.
- Dark mode transforms stored colours: use the skill's `V` table (or its
  `shownAs` helper), never a Verdigris hex directly.
- The PNG view is for the agent to check its own work; Algorant opens
  drawings in Obsidian.

## Demo clips from screen recordings

### When to use
Use this workflow for short demo clips cut from a screen recording. Judge the cut by whether a first-time viewer can follow it, not by file size, format or duration: a 2–3 MB animated WebP and a clip under 10 seconds were both rejected.

### How
Start with a clean, full-resolution recording made for the demo. Edit at 1× speed and trim waits rather than speeding up the footage. Give each function its own short section: show the starting window, trigger the shortcut, show the visible result, then hold on where it lands. Each section runs until its result is visible and has landed, however long that takes; there is no per-function or total length target. Do not turn the demo into a montage. Draw real keycaps on a solid panel, readable at 800 px README width, and add one line saying what to watch. If two functions look alike, separate them with a full-width title. Deliver per *Media fidelity*: H.264 MP4 at source resolution and frame rate, host cap last (GitHub Free: 10 MB per video attachment).

### Rules that matter
**Section ledger before any handoff.** Write a "what this teaches" table, one row per labelled section (each caption, keycap or title): *claim* (the label text); *ground truth* (the feature's own config, docs or source, or Algorant's words; never your own description); *span* (source timestamps); *frames show* (what frames from that span visibly show, written from the frames before reading the label); *match* (yes/no); *ends when* (the visible event the section holds until). A row without ground truth, or with match "no", is a draft: fix the cut or the label, or ask; a draft label never reaches Algorant. The reviewer checks every row against frames extracted from that section and notes the result in the row. The ledger travels with the handoff (Task note, or a Sideshow surface below the clip). If a ledger-checked clip is still caught mislabelled, the next review adds a blind describer: a read-only helper given each section's frames with no labels or brief.

Before handoff, inspect frames scaled to README width and watch the full cut. For a repository-hosted preview, reference it with a path relative to the README (for example, `./assets/demo.mp4`) and verify that path resolves on the branch; this is not a GitHub attachment-player embed. For a GitHub video attachment, put the bare uploaded URL on its own line or in a table cell so GitHub renders the player. Do not hand-write a video tag: it can leave only a redirect link. Preview the README on a branch before merge and confirm the GitHub attachment player's source is `private-user-images`. An HTTP 200 response or an encode-spec check is not visual review.

Use Verdigris's [showcase-clips recipe](https://github.com/Algorant/verdigris/blob/main/docs/showcase-clips.md) for the exact commands; do not copy them here.

## fframes

### When to use
A video, animation, motion graphic, teaser, changelog clip, title card or
poster rendered in code.

### How
Work in the fframes project (`~/Projects/fframes`), which owns the setup and
guidance; read its `AGENTS.md` first.

- Craft: the upstream `fframes-video` skill, vendored unmodified at
  `.agents/skills/fframes-video/SKILL.md` with `references/api.md`,
  `design.md` and `audio.md`. Pi loads it in that repository; do not install
  it globally.
- House style for video: `style/README.md` (fonts, the Verdigris dark
  preset, the paper light convenience, components).
- **Work to tap into:** the project's `project-video` skill
  (`.agents/skills/project-video/SKILL.md`) holds the workflow for videos
  about a software project (resolving scope, scaffolding, presets, music
  beds, checks, delivery, gotchas), and `videos/LOG.md` records what each
  video covered. (That skill calls its repository "the studio"; it means the
  fframes repo, not this skill.)

### Rules that matter
- No tests of any kind for videos; the checks are the fframes CLI outputs
  (`timeline`, `inspect`, `strip`, `frame`, `audio analyze`). Look at the
  PNGs before calling anything good.
- Render the full video only when asked; for review offer `preview <time>`
  or a draft.
- Never put renders, drafts or scratch files in `/tmp` (a RAM-backed tmpfs);
  use `~/.cache/fframes/scratch/<video>/` and render through mise.
