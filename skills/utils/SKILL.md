---
name: utils
description: "Secrets with fnox and Proton Pass (`pass-cli`), worktrees with worktrunk (`wt`), and the CLI design and integration standard. Use for credentials, secret injection or rotation, worktree creation/removal, or creating, changing or reviewing a CLI: help, output, errors, exit codes, --json, color, install."
metadata:
  short-description: Secrets (fnox, Proton Pass), worktrees (wt) and CLI design standards
---

# Utils

Three utilities, one section each: secrets, worktrees, and the standard for the operator's CLIs.

## Secrets

Proton Pass holds the values, `pass-cli` authenticates and writes, fnox holds value-free
references and injects into one process at launch, and mise owns the CLIs. Repositories
and manifests own declarations and launch commands.

### Boundaries

- **Never print or store values.** No secret value, token, password, session key,
  secret-bearing URL, value length, or hash in chat, Git, logs, memory, shell arguments,
  or task evidence. Never run `fnox get`, `fnox export`, `fnox list --values`, `pass-cli
  item view`, or vault/item listings in agent work. Access credential files (`.env`, PAT
  files, pass-cli sessions, `fnox.local.toml`) only with explicit scoped approval.
- **Values reach a process only at launch**, through `fnox exec`, never shell-wide or in a local config copy. Application code reads its environment and never calls fnox.

  ```sh
  fnox --non-interactive -c <manifest> exec -- <command>
  ```

- **The fnox Proton provider is read-only.** Never run `fnox set` with a `proton-pass`
  provider; it can write plaintext into the manifest.
- **One agent vault: `fnox`.** Do not create, rename, or split vaults. One login item per
  secret, value in `password`, title `<project>--<profile>--<secret-name>` (lowercase
  kebab-case, `default` for top-level). The fnox key is the env var the app expects.
- **Manifests hold references only.** Prefer `root = true`, `env = "exec"`,
  `if_missing = "error"`; a missing secret fails the command rather than launching
  half-configured. Options go before `exec --`. A project keeps its `fnox.toml` in its
  repo; a machine-global tool uses `~/.config/fnox/manifests/<consumer>.toml`. Commit
  references only; ignore `fnox.local.toml` and `.fnox.local.toml`.

  ```toml
  root = true
  env = "exec"
  if_missing = "error"
  [providers.proton]
  type = "proton-pass"
  vault = "fnox"
  [secrets]
  KETCH_EXA_API_KEY = { provider = "proton", value = "ketch--default--exa-api-key" }
  ```

Fail clearly rather than falling back to `.env`, defaults, ambient exports, or unreviewed writes.

### Operator rule: the operator never types keys

Copies and moves of credential values are reviewed scripts run by the operator through the
[Scriptify workflow](../scriptify/SKILL.md). A script
takes values only through hidden prompts or reads them from the source in-process, passes
them on stdin (`pass-cli item create login --from-template -`), and never puts them in
argv, files, or logs. Never use `pass-cli item update --field password=…`; reruns must be
safe and a different existing target must stop without overwriting.

See the [fnox reference](docs/fnox.md), [secrets workflow](docs/workflow.md) and [migration checklist](docs/migration.md).

Verify value-free after any write: `pass-cli info >/dev/null`,
`fnox --non-interactive -c <manifest> check --all`, a presence-only child check (print
`present`/`missing` per variable, never a value), then the real bounded entrypoint.

## Worktrees

Use `wt`, never `git worktree`.
- Inspect with `wt list --format json` (`items[].branch`, `worktree.path`, `worktree.changes`, `display.state`) and `wt config show`.
- Create from current HEAD and use the path it reports: `wt -C <repo> switch --create <branch> --base @ --no-cd --format json`.
- A Pi shell does not keep `cd`: run `wt -C <repo> …` or `cd <path> && …` each time.
- Remove by branch: `wt -C <repo> remove <branch> --foreground --format json`; it keeps an unmerged branch. Remove only integrated, clean checkouts.
- Never add `--force`, `--force-delete`/`-D`, `--yes` or `--no-hooks` to push through a refusal or hook approval; report a dirty, unmerged or refused checkout instead.
- Hooks need first-run approval; inspect with `wt config approvals list`, never pre-approve or bypass.

See [worktree sweeps and hooks](docs/worktrunk.md) for the detailed safety checks.

- **File transfers:** [croc workflow](docs/croc.md) for one-off transfers and verification.

## CLI design and integration

The one standard for the operator's command-line tools. Install the latest version, through mise where the project uses it; pin only when the operator approves. New CLIs follow it by default. For an existing CLI, these stay as they are unless that project's own task changes them: whether `--json` exists and where the flag goes, the error text on stderr, and the exit codes. Scripts and hooks may depend on them. A project's rules keep only its own facts: the command name, how to install it, and its e2e.

**Probe safely.** Before running `cmd --help` or a bogus flag, read the argument parsing. Confirm that both exit before any side effect. If that is unclear, read the source instead of running the command.

Machine checks:

1. `cmd --help` and `-h` exit 0, print to stdout and run nothing.
2. stdout holds data only. Hints, warnings and errors go to stderr.
3. Exit codes: 0 ok, 1 failed, 2 usage error. A project defines 3 and above for its own meanings.
4. An unknown flag gives a one-line error and a `--help` hint, exits nonzero and runs nothing.
5. `--json`, where offered, prints only JSON on stdout and only ever adds fields. Errors in JSON form are optional.
6. Color only on a TTY. None with `NO_COLOR` or `TERM=dumb`, or when piped.
7. On PATH through one documented install. Nothing internal is exposed on PATH.

Terminal presentation (render it on a dark terminal):

8. Hierarchy: a usage line, then the commands in groups, then 2–4 examples. The most common command comes first.
9. Alignment: the description columns line up, and nothing breaks mid-word at 80 or 60 columns (`COLUMNS=60`, a narrow SSH pane).
10. Plain pipes: `cmd --help | cat` and `NO_COLOR=1` still read clearly. Color carries no meaning on its own.

Quick check: `cmd --help | cat; cmd --bogus; echo $?; cmd <read> --json | jq .`, run only after the safety read above.

Free to vary: language and framework, how commands are grouped, whether `--json` is global or per verb, and how errors look in JSON mode.
