---
name: utils
description: "Secrets with fnox and Proton Pass (`pass-cli`), and worktrees with worktrunk (`wt`). Use for credentials, secret injection or rotation, or worktree creation/removal."
metadata:
  short-description: Secrets (fnox, Proton Pass) and worktrees (wt)
---

# Utils

Two utilities, one section each: secrets and worktrees. CLI design and integration moved to Studio's [CLI standard](../studio/docs/cli.md).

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
