---
name: cleanup
description: "Running and reading `herdra clean`, the per-area hygiene for this multi-agent setup (tmp, sessions, memory, refs, worktrees, agents, tasks, browse), and how a cleanup run becomes a task. Use when asked to clean up, when the daily cleanup reminder shows, or when RAM, /tmp or the Pi count is high."
---

# Cleanup

`herdra clean` is the one cleanup tool for this machine. It finds, classes and (only when told) removes leftovers; it
is one run, never a timer, watcher or poller.

## Command

`herdra clean [area] [--all|--json|--propose|--list|--report|--do N,N|--auto]` (run it as
`~/Projects/herdra/bin/herdra clean`; `herdra` is not on agents' PATH). For the real usage run
`~/Projects/herdra/bin/herdra help clean`.
Areas: `tmp`, `sessions`, `memory`, `refs`, `worktrees`, `agents`, `tasks`, `browse`.

Every item is classed **auto** (safe by its rule), **you** (Algorant's pick), **soon** (waits for an age rule),
**owner** (a named owner acts; never a `--do` pick) or **keep** (hidden unless `--all`), and carries a rule id, an
action and an undo.

- Bare: one count line per area. With an area: its auto, you and owner items, plus each soon rule as a one-line
  count (`--all` adds keep); `--json` is the same data.
- `--propose` writes a grouped proposal (numbers only for auto and you items) to
  `~/.local/state/herdra/clean-proposal.json`, stamps the last-run time and prints a compact summary. It removes
  nothing. Give no area.
- `--list` prints the full numbered rows from the saved proposal; `--report` prints the Sideshow html report body from
  the saved proposal.
- `--do N,N` acts on those numbers. The proposal must be under 1 hour old and from this boot. Each item is re-scanned
  and re-checked against the guard first; a changed or gone item is refused. Each action is logged to
  `~/.local/state/herdra/clean.log` (rule, id, action, undo).
- `--auto` acts only on auto items whose rule id is in `clean-allow.json` (same folder; an array of rule ids, empty by
  default). Give no area.

The report groups by who acts: **Safe to remove** (auto), **Needs your call** (you), **Becomes automatic** (soon),
**For owners** (captured children, project Cephs, Herdra, desktop notes) and **Kept** (keep items, unnumbered; hidden
from listings unless `--all`).

## Captured children

`worktrees.captured` and `agents.worker-finished`, `agents.check-in`, `agents.needs-owner`, `agents.helper-orphaned`
always appear under **For owners**, grouped by the starter's action (`worker_finish` or `worker_discard`). They are
never hidden, never a `--do` pick, and cleanup never closes or kills them; a gone starter passes the item to Herdra.

## Areas

- **tmp**: `/tmp` entries that are yours, not held open, not a live cwd or system entry. Auto at 24 hours:
  `tmp.agent-prefix` (a known agent prefix: pi-, herdra-, herdr-, hc-test-, tandem-, opencode-browser-files-),
  `tmp.browser-scratch` (Chrome or Chromium scratch dirs) and `tmp.dead-x-display` (a scratch X display of :99 or up
  with no live owner). `tmp.unknown-prefix` (any other own prefix) is auto after 7 full days; under 7 days it is
  **soon**, shown as a one-line count with no picks. `tmp.large` (over 500 MB) is always **you**, a one-off
  confirmation, never auto. Undo: none; `/tmp` is not backed up.
- **sessions**: Pi session files older than 14 days. Deleting a local session follows the one global rule
  (agent/AGENTS.md, "Before removing any local session"): `~/scripts/agent-sync push`, then
  `agent-sync verify --older-than 14` exits 0, then Algorant's OK. Class `sessions.verified-14d` only when that verify
  exits 0 in this run (the store then holds each file byte for byte); otherwise `sessions.unverified`, owner Herdra:
  run the push, then clean again; Algorant's OK is still needed.
- **memory**: what holds RAM. Auto: `memory.mcp-parent-gone` (a browse MCP whose parent Pi is gone) and
  `memory.devserver-cwd-gone` (a dev server whose folder was deleted); both stop the tree by pid and start time.
  `memory.app-restart` (Herdr app, bar or Hex far above fresh size) and `memory.browser` (Zen, Chromium, Slack,
  Obsidian: close tabs or restart yourself) are desktop notes only — not picks, never auto-restarted.
  `memory.pi-rollover` (a Pi over about 600 MiB) is owned by its starter or owner, who starts a fresh session.
- **refs**: references that point at nothing, each owned by the file's owner. `refs.dead-path` is owned by that
  owner: Herdra for herdra's AGENTS.md, the .pi Ceph for Pi guidance and skills. `refs.orphan-config`: an empty data
  folder is auto; a non-empty one is owned by Herdra. `refs.bak` is owned by Herdra. `refs.old-asset` is owned by
  Herdra, counts assets older than 30 days, and is reported only over 50 MB.
- **worktrees**: linked worktrees and local branches of `~/.pi`, `~/.algOS` and `~/Projects/*`. Auto:
  `worktrees.merged-branch` (an ancestor of the default branch, no worktree), `worktrees.integrated-branch`,
  `worktrees.empty-branch` and `worktrees.stale-registration`. Owner is the repository's Ceph (or Herdra if no live
  Ceph) for `worktrees.unmerged`, `worktrees.unmerged-branch`, `worktrees.dirty` and `worktrees.detached`.
  `worktrees.captured` is owned by its starter (or Herdra if the starter is gone); a running captured child is left
  running.
- **agents**: live Pi terminals. Auto: `agents.child-done-reported` (a finished helper whose report reached its live
  parent). Captured children follow the section above. `agents.ceph-never-auto` (a Ceph, especially at high context)
  is owned by Herdra; every other child action is owned by its starter (or Herdra if the starter is gone).
- **tasks**: Tandem records nobody carries: `tasks.ownerless`, `tasks.delivered-open`, `tasks.raw-review`. These are
  Herdra's task-sweep rows, not cleanup picks: the owner answers, or Herdra places the marked Review.
- **browse**: agent browser tabs. `browse.tab-task-closed` (not lent, not keepOpen, group `<board>-task-<N>` names a
  closed task) is auto. `browse.ungrouped` (no keepOpen, no readable task group, unused over 7 days) is auto.
  `browse.keepOpen` is keep. Lent tabs are never listed.

## Guards

Universal, in every area, and never on the allow-list:

- Never touch `~/.config/chromium` or `~/.local/share/browse` (the one browse profile and its pairing tokens).
- Act on sessions only under the global rule above: push, `agent-sync verify --older-than 14` exits 0, and Algorant's OK.
- Re-check identity, held-open state and own uid immediately before every action.
- Never bare-kill a captured child; its starter closes it.

## When to run

On demand, when the open list shows the daily cleanup reminder, RAM over 60%, `/tmp` over 2 GB, or more than 20 Pis
running. No poller.

## Testing

Never `--do`, `--auto` or kill real items while testing. Point `XDG_STATE_HOME` at a scratch directory and use throwaways
only.

## Graduation

Algorant promotes one rule id at a time to `clean-allow.json`, after clean runs of that rule with no undo needed. Until
then `--auto` does nothing.

## A run becomes a task

Per herdra's AGENTS.md: file or reuse one `ask` task for the run; its owner runs `--propose`, publishes the report
(`--report` for the Sideshow html body) and places a Decide with three choices: **A. Auto group only** (recommended),
**B. Auto plus the you items he picks**, **C. Leave it**. Then carry out the pick with `--do N,N` (through each
project's Ceph where the item is theirs) and report what was removed and each undo.
