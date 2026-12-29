# Secrets workflow

1. **Inventory without values.** Read the task, then tracked
   fnox/mise files, launch scripts, units, docs and ignore rules. Name the
   environment variables, every entrypoint that needs them, and the owner of
   each edit. Inspect effective mise ownership before adding a pin; dotfiles
   already provision fnox and pass-cli.
2. **Pick the launch boundary.**
   - Environment-aware command: `fnox --non-interactive -c <manifest> exec -- <command>`.
   - Project shortcut: put that launch in the existing task, recipe, package script or unit. Never activate secrets shell-wide.
   - Persistent-config tool: document any consumer-specific sync and rotation separately.
   - Unattended service, CI or remote automation: scope the observed consumer
     separately; add no cache, renewal or new credential path speculatively.

   Application code reads its normal environment variables and never calls
   fnox.
3. **Configure.** Prefer `root = true`, `env = "exec"`, `if_missing =
   "error"`. Add a named profile only when the same key intentionally resolves
   to another item (`fnox --profile production exec -- …`). Keep fnox options
   before `exec --`. Do not use the mise fnox environment plugin; wrap tasks
   explicitly (`run = "fnox exec -- npm run dev"`).
4. **Validate without disclosure** (see [fnox.md](fnox.md)): `fnox config-files`,
   `fnox list --sources`, `pass-cli info >/dev/null`, `fnox check --all`, a
   presence-only child check, then the real bounded entrypoint. Never print
   values, lengths, hashes, encodings or full environments.
