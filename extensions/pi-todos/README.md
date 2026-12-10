# pi-todos

## Purpose
a small todo list for the current session, and the bound Task's subtasks, shown in that Pi's own pane

## Dependencies
- pi-agency: the `pi-agency:nstar-job` announcement (the session's bound Task) and `notes`.
- pi-tandem: `tandemJson`, the one `tandem show` adapter the subtask section reads through.

## Overview

Adds the `manage_todo_list` tool, a compact todo widget for multi-step agent work, the tool's call card, and a read-only section above it with the bound Task's Tandem subtasks.

## Components
- `index.ts` owns todo state reconstruction, validation, widget updates, the subtask section's hooks and one read, and `/todos`.
- `state.ts` owns the item/status types and the session-entry projection; `TODO_STATUSES` is the one status list the tool schema and validation use.
- `subtasks.ts` is the pure projection of a Task record's children onto that same status list. No I/O of its own.
- `view.ts` owns how a list looks: the status glyphs, the counts summary, the item lines and the subtask section. The widget and the tool card render through it, so they cannot drift apart.
- Todo state is persisted through normal Pi tool result details in the session history.

## How to use
The agent writes the full todo list for work with three or more steps before starting, then rewrites it as each step finishes; the list shows in that Pi's own pane above the editor. Every write replaces the whole list. A small list is fine and draws no warning. `/todos` shows status and `/todos clear` clears the widget.

One `promptGuidelines` bullet (about 190 characters, in Pi's `<rules>` section while the tool is active) states that habit and names the tool. A Worker's list is captured in its report and printed in the handoff as `CHECKLIST:` lines, so it is not lost when the Worker closes.

## Examples
A typical list has sequential ids, concise titles, detailed descriptions, and statuses of `not-started`, `in-progress`, `waiting`, or `completed`. More than one item may be in progress; `waiting` means the item is blocked on someone or something else.

## Presentation

The subtask section sits above the todo section and shows the bound Task: `subtasks · task-406 · 7 of 21 finished`, then up to five open children in the same glyphs as a todo row (`●` claimed or in progress, `◌` blocked, `○` next), then `… N more open` when there are more. Finished children stay folded into the header count: Tandem archives completion and cancellation in the same place and a child summary carries no resolution, so the count says finished and never claims which. A finished Task, a Task-free job, an unbound job and a Task with no children show no section.

Refresh is three hooks, with no poller, timer, watcher or state file: `session_start`, the binding pi-agency announces (the Task id and its checkout, or neither for Task-free or unbound work), and the result of the agent's own `tandem_*` or `task_move` call. Each hook is one `tandem show <id> --json` read through pi-tandem's adapter into memory; a read already in flight folds the trigger into a single re-read, and a failed read drops the section instead of showing a stale one. A subtask changed by the `tandem` CLI in a shell is picked up at the next of those hooks, not immediately.

The todo widget shows one header line (`todos · 2 in progress · 1 next · 1 waiting · 1 done`, zero counts left out) and one row per item with a coloured glyph and no status words:

| status | glyph | style |
| --- | --- | --- |
| `in-progress` | `●` | accent |
| `not-started` | `○` | plain |
| `waiting` | `◌` | muted |
| `completed` | `✓` | dim, title struck through |

The `manage_todo_list` card in `pi-ui` folds to the same counts on one line (`wrote 5 · 2 in progress · 1 next · 1 waiting · 1 done`) over one body line of glyph counts (`● 2  ○ 1  ◌ 1  ✓ 1`, the way the Bash card carries its command), shows the same glyph list when expanded, and renders a failed write as an error section. `pi-ui`'s widget layout adds one blank line between the widget area and the editor.

## Notes
This is for the one Pi's fine-grained steps; a Ceph's or manus's stages are Tandem subtasks. Whole-list writes keep one authoritative copy instead of partial patches.

Todo state is an ephemeral projection reconstructed only from `manage_todo_list` tool results in the active Pi session. The subtask section reads the bound Task with `tandem show` and nothing else: pi-todos never mutates a Task, Accord or board lifecycle, and Tandem remains authoritative. The orchestrator may generate a Tandem-context-rich list for the one tracked worker that owns a Task's direct-Subtask campaign, but the worker supplies that ordinary list through the same tool boundary. Completing projected items never completes Subtasks; the parent reconciles the campaign's single root settlement.
