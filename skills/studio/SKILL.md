---
name: studio
description: "Design standards and visual tools: CLIs, reports, pages, diagrams, documents, Verdigris UI; Pele, Words, Mermaid, Excalidraw and video."
---

# Studio

One front door for the operator's design standards and visual tools. Run commands from the input's folder; set `S` to this skill's directory. Use dark mode for anything shown.

## Standards

| For | Read |
| --- | --- |
| A CLI, or a change to one | [CLI standard](docs/cli.md). |
| A report the operator will see | [Reports](docs/reports.md) |
| A Tern page | [Pages](docs/pages.md) |
| Verdigris UI | [Verdigris UI](docs/ui.md) |
| Setup, palette and taste | [Setup and style](docs/style.md) |
| Which diagram to draw | [Look-book](docs/look-book.md) |

## Tools

| For | Use |
| --- | --- |
| A chart, timeline or dense diagram | **[Pele](docs/pele.md#pele):** `bun "$S/pele/render.ts" NAME.mmd .` writes SVG and PNG. |
| A small diagram in plain chat | **[Mermaid](docs/pele.md#mermaid-in-pi-chat):** use a fenced `mermaid` block. |
| A long document to read | **[Words](docs/words.md):** `bun "$S/words/render.ts" doc.md out/` writes one HTML page with math, tables and Mermaid. Use `--terminal 80` instead for terminal output. |
| A demo from a screen recording | **[Demo clips](docs/demo-clips.md):** follow the section ledger and frame checks. |

## Drawing

Hand-drawn, Excalidraw and video workflows need their own separately configured renderer or integration.
Give every box a role, or it comes out green, and green means works or new. At most four roles, the same one for the same kind of thing: aqua people, patina steps, fern results, teal sources, ochre decisions, copper changes, oxblood risks.

```
%% roles: you=aqua phone=teal ask=ochre stop=oxblood
flowchart TB
  you([You]) -->|tap| phone[Pixel]
  phone --> ask{Does it open?}
  ask -->|no| stop[Stop, note it]
```

`flowchart TB` stays readable in a narrow pane; `LR` only for three or four short boxes. Look at the PNG: if a line crosses a word, change the order of the boxes or take the frame around them away. Don't recolour it by hand.
