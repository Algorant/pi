# pi-ui

In the Pi TUI: Ctrl+L (clear screen), clean-up of day-old codemode temp files, the footer with quota bars (`powerbar.ts`, reads `../pi-providers`), and the box around a reply's `## Decision`.

`registerPowerbar(pi, status?)`: `status` returns a word to keep on the footer (none by default).

Quota rows use the companion provider extension and only appear for available feeds. The temp cleanup unlinks day-old `pi-codemode-*` entries in the current runtime temp directory on session start; anyone adapting this source should review that effect before enabling it.
