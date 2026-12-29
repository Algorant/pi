# Diagrams

## Mermaid in Pi chat

Use a top-level fenced `mermaid` block for a small diagram you want to read in
Pi's transcript. Pi renders supported diagrams as Unicode in the TUI; rendering
can fall back to the original source when syntax is unsupported or the drawing
is wider than the available message width. That width depends on the terminal
and message layout, so a wide diagram is better as a Pele image.

This compact example demonstrates decisions,
labeled edges, `<br/>` label breaks and multi-node edges:

```mermaid
flowchart TD
    A[Inbox: open requests<br/>and replies] --> B{Needs attention?}
    B -->|yes| C[Ask the owner]
    B -->|no| D[Nothing to do]
    C & D --> E[Reply]
```

If a diagram falls back to source, shorten labels or split it rather than
relying on a fixed column cutoff. Keep inline Mermaid for a compact diagram in
the ongoing conversation. Use Pele when you need SVG/PNG files for a README, note, plan or
presentation. Those image-based outputs are more suitable when a diagram is
wide or needs a shareable visual.

## Pele

### When to use
Use Pele for a diagram or chart that answers the question. Show a
change as before/after first; use a flowchart only when the path or branch
itself is the evidence. Keep labels readable and label illustrative data.

### Render
Resolve the bundled script relative to this skill directory. From the input's working directory:

    bun $S/pele/render.ts diagram.mmd out/

This writes `out/diagram.verdigris.svg` (literal colours) and `out/diagram.verdigris.png` (2x), and prints their paths, dimensions and timings. Use `-` instead of the input file for stdin. Verdigris is the default; the optional last argument `pele-default` uses Pele's own colours.

### Colours
Edit this skill's `pele/verdigris.json`: direct `--pele-*` keys and hex values, initially copied from the accepted showcase palette. The next render reads it.

### Family examples
Choose the family by the question the reader must answer.
Use the [official Pele examples](https://pele.run/examples) to find syntax for
that family. Put the real
facts into the chosen form; do not present example data as evidence.

### Look-book
Before drawing, read [look-book](look-book.md): when a diagram is needed at all, and twelve recipes by what the reader must judge.

### Use the files
Use SVG or PNG in a README, plan/research artifact or image view. Render outside the vault and deliver the file; do not write it into vault notes.

### Limits
Pele outputs SVG; the script inlines CSS functions before PNG rasterisation. Widths are Arial-table estimates, so dense diagrams and non-Latin labels can still crowd. Inspect the result; shorten or split it when needed. External Mermaid plugins are unsupported. No browser or widget change is required.

## Hand-drawn

This example requires a separately configured hand-drawn renderer; it is not part of the bundled Pele command.

Give every box a role, or it comes out green, and green means works or new. At most four roles, the same one for the same kind of thing: aqua people, patina steps, fern results, teal sources, ochre decisions, copper changes, oxblood risks.

```
%% roles: you=aqua phone=teal ask=ochre stop=oxblood
flowchart TB
  you([You]) -->|tap| phone[Pixel]
  phone --> ask{Does it open?}
  ask -->|no| stop[Stop, note it]
```

`flowchart TB` stays readable in a narrow pane; `LR` only for three or four short boxes. Look at the PNG: if a line crosses a word, change the order of the boxes or take the frame around them away. Don't recolour it by hand.
