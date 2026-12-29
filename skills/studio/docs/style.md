# Studio setup and style

Requirements: Bun, the local studio install at `~/.local/share/pi-studio`
(`pele`, `@resvg/resvg-js` and `@pierre/words`, all `latest`), and Liberation
Sans/Mono for PNG output. One-time setup, and the command both renderers print
when the install is missing:

These commands describe how the renderer examples were built, not how to install this showroom.

    mkdir -p ~/.local/share/pi-studio
    cp $S/package.json ~/.local/share/pi-studio/
    cd ~/.local/share/pi-studio && bun install

Refresh that install with `bun update` in the same directory.

## Shared style

### Verdigris palette

These examples use the dark [Verdigris palette](https://github.com/Algorant/omarchy-verdigris-theme). Capture apps and pages in dark mode.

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

Use the bundled [Pele palette](../pele/verdigris.json) and [Words stylesheet](../words/verdigris.css) rather than pasting raw hex. In reports, put the answer first, evidence beside its claim, and choices last.

### Taste rules

- **Detail in the picture, few words around it.** Show every item, value and
  difference he asked about. A diagram past about 12 nodes splits into two.
- **Short labels.** One idea per node, in a few words.
- **Colour shows role.** Give the same kind of thing the same colour, and use
  only a few roles per piece.
- **Real content.** Label illustrative data as illustrative; never invent
  values shown as real. Copy and calls to action that are not in the source
  are the operator's to give.
- **Look before showing.** View the rendered PNG or an extracted frame yourself with the `read` tool before reporting it, and fix crowding, overlaps, crossed arrows and low contrast (small muted text on dark is the least readable) before the operator sees it.

### Media fidelity

Preserve source fidelity unless a concrete limit requires a compromise.

- **Stills** (screenshots, README, site and gallery images): ship the original lossless file, untouched except for a crop to its subject. Set the display size in markup (`width="…"`); never make derived thumbnails or re-encode to JPEG or lossy WebP.
- **Video and animation:** keep source resolution and frame rate and encode for quality, not to a size (H.264 CRF 18 or lower, as in Verdigris's showcase-clips recipe). Where only an image format plays inline (a looping README demo), use lossless animated WebP at native size.
- **Caps come last.** Check a host or tool cap (GitHub 10 MB per video attachment) only after the best version exists. If a cap forces a smaller copy, keep the master, label the copy a preview wherever it appears, and never ship the preview as the deliverable.
- **Mitigating factors are concrete:** a hard host cap, a source that is itself lossy, privacy redaction, or the operator's explicit choice. A smaller repo or page weight is not one.
- **Say what was lost.** A delivery names every lossy, downscaled or sped-up step and its reason. A number the operator gave ("about 10 seconds", "q90") is quoted as his words, never turned into a cap or target.
- **Context views are not output.** The 1024 px image limit in global AGENTS.md governs what you load into context; judge detail on crops of the original, never on a downscaled copy.

### Mockups and proof

A mockup of something the operator will see in Obsidian or a Pi pane is made by the real generator or renderer, in that real target, at 1:1, with representative real data. An HTML or hand-painted sketch is allowed only labelled 'direction, not for approval'. As-built proof is a capture from the same target, shown beside the approved image at 1:1 (crop, never shrink). Re-painting with the mockup's own painter proves nothing.
