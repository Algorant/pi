---
name: cleanup
description: "Running and reading `herdra clean`, the per-area hygiene for this multi-agent setup (tmp, sessions, memory, refs, worktrees, agents, tasks, browse), and how a cleanup run becomes a task. Use when asked to clean up, when the daily cleanup reminder shows, or when RAM, /tmp or the Pi count is high."
---

# Cleanup

`herdra clean` is the one cleanup tool for this machine. It finds, classes and (only when told) removes leftovers; it
is one run, never a timer, watcher or poller.

## Command

`herdra clean [area] [--all|--json|--propose|--do N,N|--auto]` (run it as `~/Projects/herdra/bin/herdra clean`; `herdra` is not on PATH).
Areas: `tmp`, `sessions`, `memory`, `refs`, `worktrees`, `agents`, `tasks`, `browse`.

Every item is classed **auto** (safe by its rule), **you** (needs a pick or an owner) or **keep** (hidden unless `--all`),
and carries a rule id, an action and an undo.

- Bare: one count line per area. With an area: its auto and you items (`--all` adds keep); `--json` is the same data.
- `--propose` numbers every area's non-keep items into `~/.local/state/herdra/clean-proposal.json` and stamps the
  last-run time. It removes nothing. Give no area.
- `--do N,N` acts on those numbers. The proposal must be under 1 hour old and from this boot. Each item is re-scanned and
  re-checked against the guard first; a changed or gone item is refused. Each action is logged to
  `~/.local/state/herdra/clean.log` (rule, id, action, undo).
- `--auto` acts only on auto items whose rule id is in `clean-allow.json` (same folder; an array of rule ids, empty by
  default). Give no area.

## Areas

- **tmp**: `/tmp` entries that are yours, not held open, and over 24 hours old. Auto: `tmp.agent-prefix` (a known agent
  prefix: pi-, herdra-, herdr-, hc-test-, tandem-, opencode-browser-files-), `tmp.browser-scratch` (Chrome or Chromium
  scratch dirs) and `tmp.dead-x-display` (a scratch X display of :99 or up with no live owner). You: `tmp.unknown-prefix`
  and `tmp.large` (over 500 MB). Undo: none; `/tmp` is not backed up.
- **sessions**: Pi session files older than 14 days. Deleting a local session follows the one global rule (agent/AGENTS.md,
  "Before removing any local session"): `~/scripts/agent-sync push`, then `agent-sync verify --older-than 14` exits 0,
  then Algorant's OK. Class `sessions.verified-14d` only when that verify exits 0 in this run (the store then holds each
  file byte for byte); otherwise one you item, `sessions.unverified`: run the push, then clean again.
- **memory**: what holds RAM. Auto: `memory.mcp-parent-gone` (a browse MCP whose parent Pi is gone) and
  `memory.devserver-cwd-gone` (a dev server whose folder was deleted); both stop the tree by pid and start time. You:
  `memory.app-restart` (Herdr app, bar or Hex far above fresh size), `memory.pi-rollover` (a Pi over about 600 MiB: its
  owner starts a fresh session) and `memory.browser` (Zen, Chromium, Slack, Obsidian; close tabs or restart yourself).
  Those have no action here.
- **refs**: references that point at nothing: `refs.dead-path`, `refs.orphan-config`, `refs.bak`, `refs.old-asset`.
  Always you, no action: the file's owner fixes or removes it.
- **worktrees**: linked worktrees and local branches of `~/.pi`, `~/.algOS` and `~/Projects/*`. Auto:
  `worktrees.integrated-clean` (integrated, clean, nothing inside or holding it, no unfinished Worker record) and
  `worktrees.merged-branch` (an ancestor of the default branch, no worktree). You: unmerged, dirty, detached or a stale
  registration (`worktrees.unmerged`, `worktrees.dirty`, `worktrees.detached`, `worktrees.stale-registration`, and the
  other `worktrees.*` ids for branches without a worktree); the branch's owner decides.
- **agents**: live Pi terminals. Auto: `agents.child-done-reported` (a finished helper whose report reached its live
  parent). A finished Worker or manus (`agents.worker-finished`) is never closed here: its starter runs `worker_finish` or
  `worker_discard`. Cephs are never auto (`agents.ceph-never-auto`); other you items (`agents.check-in`,
  `agents.needs-owner`, `agents.helper-orphaned`) ask the starter or owner.
- **tasks**: Tandem records nobody carries: `tasks.ownerless`, `tasks.delivered-open`, `tasks.raw-review`. Always you, no
  action: the owner answers, or Herdra places the marked Review.
- **browse**: agent browser tabs. Auto: `browse.tab-task-closed` (not lent, not keepOpen, group `<board>-task-<N>` names a
  closed task). You: `browse.ungrouped` (no readable task group, or keepOpen, and unused over 24 hours). Lent tabs are
  never listed.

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

Per herdra's AGENTS.md: file or reuse one `ask` task for the run; its owner runs `--propose`; publish the full numbered
output as a Sideshow report; place a Decide with three choices: **A. Auto group only** (recommended), **B. Auto plus the
you items he picks**, **C. Leave it**. Then carry out the pick with `--do N,N` (through each project's Ceph where the item
is theirs) and report what was removed and each undo.
