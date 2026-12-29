# pi-memory

## Purpose

Read and maintain project and global Obsidian memory via four codemode tools:

- `memory_search`: search project, global, or both.
- `memory_read`: read exact note text by relative path, or omit the path to list relative paths and titles in one scope.
- `memory_write`: create a note; refuses to replace an existing note.
- `memory_edit`: replace one exact, unique occurrence in an existing note.

## Dependencies

- obsidian
- flock

## Setup

Set `pi-memory.vault` in machine-local Pi settings. The desktop backend
uses the Obsidian CLI. Existing headless installations can also set
`pi-memory.vaultPath` in the machine-local agent settings to use the disk
backend. Only the global settings can select the disk backend with `vaultPath`; trusted project settings can override `vault` and `projectId`. Do not commit a real vault name, path or settings file.

The included CLI client is for a Linux graphical Obsidian session with `flock` and `XDG_RUNTIME_DIR`; the source uses `systemctl --user` to discover the display from headless shells and `uwsm-app` to launch Obsidian if closed. The optional disk backend is Global source, not Tern's vault-access policy.
