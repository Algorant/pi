# omarchy

## Purpose
blocks Omarchy's Pi extensions until each is approved

## Dependencies
None.

## Inventory

Source: `/usr/share/omarchy/default/agents/pi` (`omarchy-settings-dev 4.6.0.r8843.gcb2febc-1`). These upstream files are tracked in `reviewed.json`; none are loaded by this folder. Approve an extension explicitly with `agent/scripts/omarchy-pi approve <file>`.

| Upstream file | What it does | Status / replacement |
|---|---|---|
| `extensions/backdrop.ts` | Draws Omarchy's braille mark on a blank session, replacing Pi's header. | Blocked. Custom startup intro is the replacement. |
| `extensions/footer.ts` | Replaces the editor top border and footer with cwd/branch, context and speed. | Blocked. Pi's own footer/editor are used. |
| `extensions/web-fetch.ts` | Registers `web_fetch` to retrieve and convert pages, PDFs and files. | Blocked. `fetch_content` is the replacement. |
| `extensions/web-search.ts` | Registers `web_search` for web queries. | Blocked. `pi-web-tools` `web_search` is the replacement. |
| `lib/html-to-markdown.ts` | HTML title and conversion helpers used by `web-fetch.ts`. | Blocked dependency; no replacement required directly. |
| `lib/web-search.ts` | Search backend helpers used by `web-search.ts`. | Blocked dependency; no replacement required directly. |
| `package.json` | Declares the four upstream extensions for Pi to load. | Replaced here with an empty extension list. |
