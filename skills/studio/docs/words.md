# Words reference

## Words

### When to use
A document someone reads end to end: a report, spec, research write-up or
handout, especially one with math, tables or diagrams. Also a quick, readable
look at a `.md` file in a terminal. For a diagram alone use Pele. If the operator
is reviewing the whole document, make it with Words.

### Render
Resolve the bundled script relative to this skill directory. From the input's
working directory:

    bun $S/words/render.ts doc.md out/

This writes `out/doc.html` (named for the input's stem), one self-contained page
with Words' own styles, the Verdigris layer, TeX math as SVG, `mermaid` fences
as Pele SVG, GFM tables and task lists. It prints one JSON line with the path,
bytes, rendered diagram count and timing. Raw HTML is removed; pass `--trusted`
for input you wrote or otherwise trust.

For a terminal view:

    bun $S/words/render.ts doc.md --terminal 80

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
