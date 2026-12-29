# Worktrunk

Worktrunk is the explicit Git checkout integration and cleanup authority in
this setup. Use this reference when a task involves a Worktrunk-managed repository
or the `wt` CLI. Use `wt`, never `git worktree`. Keep this guidance small: use `wt --help`, `wt <command> --help`, and
[worktrunk.dev](https://worktrunk.dev) for command details.

## Commands

- Inspect with `wt list --format json` and `wt config show`.
- Create from current HEAD and use the path it reports: `wt -C <repo> switch --create <branch> --base @ --no-cd --format json`. `--base @` branches from the caller's HEAD, so a new checkout never starts from a stale default branch.
- Remove by branch: `wt -C <repo> remove <branch> --foreground --format json`; it keeps an unmerged branch. Remove only integrated, clean checkouts.
- `wt remove` deletes a checkout and its branch. A dirty merge target is not by itself unsafe: current Worktrunk preserves non-overlapping target changes and refuses overlapping paths, in-progress Git operations and synchronization failures with its own diagnostics. Do not duplicate those checks.
- Never add `--force`, `--force-delete`/`-D`, `--yes` or `--no-hooks` to push through a refusal or hook approval; report a dirty, unmerged or refused checkout instead.
- Before creating, merging or removing, confirm the target, the diff, the project's validation and Worktrunk's own safety result.

## Sweeping leftover worktrees

`wt list --format json` is the read. It reports each `items[].branch`, its
`worktree.path`, its `worktree.changes` (staged, modified, untracked, renamed,
deleted, conflicted) and `display.state` (`is_main`, `integrated`, `ahead`, ...).

A checkout is disposable only when Worktrunk itself proves both facts:

- `display.state` is `integrated` — the branch is merged into the default
  branch — **and**
- every `worktree.changes` flag is `false`.

Remove exactly that branch, one at a time:

```bash
wt -C <repo> list --format json | jq -r '.items[] | select(.display.state == "integrated" and .worktree.changes.staged == false and .worktree.changes.modified == false and .worktree.changes.untracked == false and .worktree.changes.renamed == false and .worktree.changes.deleted == false and .worktree.changes.conflicted == false) | .branch'
wt -C <repo> remove <branch> --foreground --format json
```

Everything else is not yours to delete. A `ahead` branch (unmerged commits), a
dirty worktree, a directory under the checkout root that Git does not register,
or an unreadable Worktrunk result is reported with its branch, path, unmerged
commit count or dirty files, and the owner (or the operator) decides. A
merged-but-dirty checkout is preserved: `--force` would delete that work too.

## Inspect first

From the repository or an explicit repository path, establish the checkout and
configuration before changing anything:

```bash
wt list
wt config show
git rev-parse --show-toplevel
git status --short --branch
```

Use `wt config show` to see the effective user/project configuration and whether
shell integration is active. When more detail is needed, use
`wt list --help`, `wt switch --help`, `wt merge --help`, or `wt remove --help`
rather than assuming flags or paths.

## Pi shell cwd

A Pi shell command does **not** persist `cd` into later tool calls. In
particular, `wt switch` cannot move the Pi process into another checkout.

- Run commands in the intended checkout explicitly: `cd /path/to/worktree && <command>`.
- Or direct Worktrunk explicitly: `wt -C /path/to/repo list`.
- After a switch/create request, inspect the result and use its reported path
  in later commands; do not assume the next shell call uses it.
- Do not change branches in place to imitate a Worktrunk switch. Let `wt`
  create or select the checkout when lifecycle work has been authorized.

## Configuration and hooks

Use `wt config show` before editing configuration. A repository's
`.config/wt.toml`, when it has one, is shared through git; user config is
machine-local. The following remain local per machine:

- Worktrunk hook/alias approvals: `~/.config/worktrunk/approvals.toml`
- Worktrunk lock/state files and generated checkouts

Creation has two hook phases: `pre-start` blocks until required provisioning
finishes; `post-start` runs in the background. Keep dependencies/data needed by
the first child turn in `pre-start`. Dispatching `post-start` does not establish
completion or service readiness. Worktrunk owns background processes and logs;
inspect them with `wt -C <checkout> config state logs`.

Project hooks and aliases require approval on first run and when their command
changes. Treat the prompt as a human security boundary: inspect with
`wt config approvals list`, but do not pre-approve, copy, commit, clear, or
bypass approvals for convenience. `--yes` is for explicitly authorized CI or
human-directed automation, not routine agent work.

Never drive an interactive picker with synthetic terminal input or derive the
repository from whatever workspace happens to be focused.

When a workflow boundary is unclear, stop after inspection and ask the user rather than creating parallel state or compensating infrastructure.
