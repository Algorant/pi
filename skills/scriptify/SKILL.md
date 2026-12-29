---
name: scriptify
description: "Use a reviewed script for a genuine user-run handoff: operator-only credentials, login, or physical interaction; an explicitly requested user-run script; or elevation established by a failed authorized non-elevated attempt. Otherwise run authorized work directly with existing permissions."
metadata:
  short-description: Package genuine user-run handoffs as reviewed scripts
---

# Scriptify

Scriptify replaces a list of commands handed to the operator **when the operator actually needs to run them**. A reviewed script preserves ordering, checks preconditions, carries values safely, and makes retries predictable at that human execution boundary. It is not an agent execution or approval gate.

If the operator authorized the work and the agent has the necessary permissions, run the operation and verify it directly. Do not write a wrapper or open a split just to hand execution back to the operator.

## When this fires

- an operator-only credential, login, browser authorization, hardware prompt, or physical interaction the agent cannot perform; never collect credentials in chat
- the operator explicitly requests a **user-run** script (not merely a script as a deliverable)
- an authorized non-elevated attempt actually fails for lack of permissions, establishing that elevation is necessary and the operator must run the elevated step; an approved goal authorizes necessary in-scope elevation, obtain separate approval for any other reserved decision, and never retry with `sudo` automatically

When such a handoff requires several commands, provide one reviewed script, not a loose command list. Do not bypass required human approval or broaden the agent's permissions.

## When this does not fire

Step count, package management, `sudo` hypotheticals, sensitive-looking paths, remote systems, repeatability, preflights, or careful ordering are not triggers by themselves. Handle authorized work with existing access directly, including multi-step operations, diagnostics, migrations, and package-manager commands. If a command succeeds without elevation, finish and verify it instead of packaging a script.

## Writing the script

Start from [`sample.sh`](sample.sh). Copy [`theme.sh`](theme.sh) beside a handoff script and source it. Never `source` a dotfile from a handoff script. Keep handoff scripts in a private directory on disk (for example `~/.local/state/scriptify/<label>/`), never `/tmp` or job scratch, and delete it only after the outcome is verified.

**Announce before acting.** Open with a `banner` of what it will touch, then `step N TOTAL "label"` and `info`/`ok`/`warn`/`fail`/`note` before each meaningful step.

**Secrets at runtime only.** Never write a credential into the script body, invocation, or chat. Prompt with `ask_secret` (plain fallback `read -rsp`) or read an existing env var. Never print secrets.

**Credential moves and copies via `pass-cli` in the operator's session go through scriptify.** The script prompts for the value with `ask_secret`, sends it to authenticated `pass-cli` on stdin (never argv, files, logs, or chat), checks whether the target exists first (never duplicate or overwrite by assumption), and verifies without revealing the value. Update an existing item only when the operator authorized that exact replacement and the installed CLI supports a secret-safe stdin update; otherwise stop and report value-free.

**Fail loudly and early.** `set -euo pipefail`; check required binaries, files, and reachability up front with a human-readable message.

**Copy the Exit block from `sample.sh` verbatim.** Its EXIT trap closes an unfinished run with `summary fail`.

**Decide the exit status deliberately.** It reflects whether the change happened, not the last command. Display commands get `|| true`; explicit checks report `ok`/`warn`/`fail`. End remote `ssh host bash -s` blocks with `exit`. Collect loop failures and decide once.

**Never assume or retry elevation.** Attempt non-elevated first; keep `sudo` at individual commands, not around the whole script. If a `sudo` prompt is declined or times out, stop.

**Be safe to rerun.** Check each step is already done; never duplicate config lines or clobber an existing key without asking.

**Confirm before the first change and before destructive actions.** After the `banner`, `confirm "Continue?" || on_prompt_rc $?` before anything is created, changed, or sent; a destructive step gets `danger` and its own `confirm`.

**Keep it readable.** Comments where intent is not obvious.

## Interactive UI

See [UI details](docs/ui.md) before writing a script.

`theme.sh` supplies a TTY gate, the Verdigris gum theme, plain fallbacks (`SCRIPTIFY_PLAIN=1` forces them), and helpers: `banner`, `step`, `info`, `ok`, `warn`, `fail`, `note`, `danger`, `summary`, `confirm`, `pick_one`, `pick_many`, `pick_long`, `ask`, `ask_secret`, `run`, `await_prompt`, `on_prompt_rc`. UI goes to stderr; pickers print values on stdout. Never rely on gum's default pink/purple colors and never install gum from a script.

Script shape: `banner`, then steps with status lines, `danger` + `confirm` before destructive actions, and one `summary ok|warn|fail "title" "detail…"` at the end followed by the matching `exit` (`0` for ok/warn, `1` for fail). The summary box is the only closing output.

Prompt statuses: `1` declined/cancelled (skip only that step if the script handles it), `130` Ctrl+C (stop), anything else failed (stop). `on_prompt_rc` handles all three; never fall through into the action. Never wrap an interactive `sudo` in `run`/`gum spin`.


## Handoff

Tell the operator what the script will change and what it asks first. Give the absolute path and one command (for example `bash '/absolute/path/to/script.sh'`), then stop for his report. Never run the operator step yourself. Verify the intended effect afterwards; a zero exit alone is not proof. Treat failure or cancellation as not done and revise before handing it back.
