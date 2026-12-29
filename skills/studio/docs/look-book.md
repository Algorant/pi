# Look-book: diagram recipes

First decide whether the material needs a diagram at all. Time → timeline; a rule or sum → table; a visible change → captures; edits → diff. Use these Mermaid recipes only when a relationship is the evidence. Repeating one family for every finding is a warning sign.
Twelve recipes, one per common need, checked through the [hand-drawn](../SKILL.md#drawing)
renderer. Pick the family that matches what the reader must judge, and replace
the content with the real facts.

A flowchart is only for a path that branches. A plain sequence of steps with
no branches is a numbered list, not a diagram; when its dates matter use the
schedule (`gantt`) recipe, and when its status matters use a `kanban` board.

`block-beta` is only for aligned structures (layers, a grid of parts), not for before → after; `%% heads: id …` makes its layer titles solid:

```mermaid
block-beta
  columns 3
  h1["Viewer"]:3
  s1["Posts"] s2["Assets"] s3["Comments"]
  h2["Excalidraw bridge"]:3
  b1["Pele layout"] b2["Excalidraw scene"] b3["resvg PNG"]
  h3["Pi agent"]:3
  p1["Mermaid text"] p2["Render script"] p3["studio skill"]
  %% heads: h1 h2 h3
  %% roles: h1=aqua s1=aqua s2=aqua s3=aqua h2=patina b1=patina b2=patina b3=patina h3=ochre p1=ochre p2=ochre p3=ochre
```

The bridge (the hand-drawn renderer) also draws `kanban` (columns tinted by `%% roles: done=fern …`),
`sankey-beta` (where a total flows and splits), `mindmap` and `journey`.
`%% roles: id=colour` (aqua, patina, fern, teal, ochre, copper, oxblood) tints
nodes, clusters and quadrants in the hand-drawn render; `%% heads: id …` makes
header nodes solid; `%% change:` colours a before → after pair. Pele ignores all three.

**Before → after.** A change. This is a pairing, not a diagram type; pick the pair by what changed:

- *Something visible* (a screen, a window, a render): real captures captioned Before and After. Never redraw it as boxes.
- *A change in structure or flow*: the same diagram type twice with a matching layout (same nodes and edges in the same order, so only the changed parts move) and the change colouring `%% change: id=removed id=new`. Removed parts are faded oxblood, dashed and struck through; new parts are fern and heavier; everything else is muted grey. Edge ids (`P e1@--> B`) mark changed edges; an edge touching a changed node takes its colour. Show them as two pictures captioned Before and After.
- *A list of textual swaps*: a plain Markdown table with Before and After columns, not a drawing.

Example (structure or flow, ILLUSTRATIVE): how a task moves, drawn twice.

```mermaid
flowchart TD
  U["Up next"] --> C["Owner claims it"]
  C --> P["In progress"]
  P e1@-->|owner blocks by hand| B["Blocked"]
  B e2@-->|owner resumes by hand| P
  P --> D["Worker delivers"]
  D --> K["Owner completes it"]
  K --> F["Done"]
  P e3@-->|owner releases by hand| U
  %% change: C=removed D=removed K=removed e1=removed e2=removed e3=removed
```

```mermaid
flowchart TD
  U["Up next"] --> C["Start claims it"]
  C --> P["In progress"]
  P e1@-->|needs input or paused| B["Blocked"]
  B e2@-->|resumed| P
  P --> D["Worker reports ready"]
  D --> K["Finish completes it"]
  K --> F["Done"]
  P e3@-->|discard: retry| U
  %% change: C=new K=new e1=new e2=new e3=new
```

Reads well because the two layouts match box for box, so the eye goes straight to the struck-out owner steps in Before and the green agent steps in After.

Example (textual swaps):

| Before | After |
|---|---|
| Lead reads screen dumps | Lead reads the delivered report |
| Worker polls with sleep | Worker ends its turn; a message wakes it |
| Report is free-form text | Report has fixed fields |

**A measured comparison.** A few items on one measure, where the numbers change a choice. Family: `xychart-beta` bar.

```mermaid
xychart-beta
  title "ILLUSTRATIVE cold Pi start, median of 5 runs (s)"
  x-axis ["workstation", "laptop", "server"]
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
      pi-memory/ ## vault notes
      pi-ui/ ## tool rendering
    skills/
      studio/ ## this look-book
      memory/
    settings.json ## local defaults
```

Reads well because indentation is the structure and notes line up in one column; keep it to what is being discussed.

**How pieces fit.** Which parts exist, where they run, and who talks to whom. Family: `C4Container`.

```mermaid
C4Container
  System_Ext(alg, "the operator", "Browser or Obsidian")
  System_Boundary(desk, "desktop") {
    Container(pi, "Pi agent", "studio skill", "Writes Mermaid source")
    Container(br, "Excalidraw bridge", "Bun", "Pele layout, rough strokes")
    Container(ss, "Image file", "PNG", "The finished picture")
  }
  Rel(pi, br, "renders via")
  Rel(br, ss, "writes")
  Rel(alg, ss, "views")
  %% roles: alg=ochre
```

Reads well because one boundary groups what runs together, and each box carries name, technology and a one-line job.

**Who talks to whom, in order.** Messages between a few actors over time: a handoff, a request and its reply. Family: `sequenceDiagram`.

```mermaid
sequenceDiagram
  participant H as Main
  participant C as Lead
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
  B -->|yes| D{"Visible to the operator?"}
  D -->|no| E["Merge and close"]
  D -->|yes| F["Show for review"]
  F --> E
  %% roles: C=oxblood E=fern F=ochre
```

Reads well because every diamond splits the path, so the diagram shows something a list cannot.

**A timeline.** Dated events in order, grouped into eras. Family: `timeline` with `section`s; several `: event` lines stack under one date.

```mermaid
timeline
  title Hand-drawn diagrams
  section Bridge
    Nov 24 : Pele to Excalidraw bridge
    Nov 27 : Every diagram hand-drawn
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
