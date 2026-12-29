# Scriptify interactive UI

Start from [`sample.sh`](../sample.sh) in this skill directory for script structure and a harmless demo. Source the [`theme.sh`](../theme.sh) copy beside your script and call `banner`, `ok`, `step`, `danger`, `confirm`, `pick_*`, `ask`, `ask_secret`, `run`, and `summary` directly, exactly as `sample.sh` does; never copy the theme blocks into the script. The script stays self-contained in its actions: never `source` a dotfile from a handoff script.

Gum is optional decoration, never a requirement. When a qualifying real terminal is in front of a person, gum makes banners, confirmations, menus, spinners, and status lines pleasant. Otherwise the helpers use plain `printf` / `read` fallbacks. Set `SCRIPTIFY_PLAIN=1` to request those plain fallbacks even in a terminal. Never install gum from the script: it comes with Omarchy as a system package (`/usr/bin/gum`, not a mise tool), so `command -v gum` is the whole check. Do not add glow, a `%` progress bar (gum has no progress command; measurable progress stays plain bash), or a compiled Charm helper.

## Gate

Decide once, at the top: is a person watching this terminal? The terminal checks are:

- stdin and stdout are TTYs (`-t 0`, `-t 1`)
- `TERM` is set and not `dumb`
- `CI` is unset; a set-but-empty `CI=""` still counts as CI
- `SCRIPTIFY_PLAIN` is not `1`

When they hold, `theme.sh` sets `UI=gum` if `command -v gum` succeeds and `PICKER=fzf` if `command -v fzf` succeeds. Otherwise both stay plain. `SCRIPTIFY_PLAIN=1` disables the styled UI and selects the plain fallbacks.

The `-t 1` test is deliberate and it is ours, not gum's: a script whose stdout is redirected or piped is acting as a data source, so it uses plain prompts even though gum itself could still render on the controlling terminal. stderr is not part of the gate.

UI and logs go to **stderr**. `gum spin` already writes there; `gum style` writes to **stdout**, so the helpers redirect it (`>&2`). stdout stays reserved for values.

## Theme

Never rely on gum's default Charm colors (pink and purple). `theme.sh` exports the Verdigris `GUM_*` block when `UI=gum`; it is the one authoritative copy. Roles:

- **fern** `#8ec07c`: cursor `›`, focused confirm button, selections, `✓`
- **aqua** `#83a598`: headers, step titles, spinner, `·` info
- **vellum** `#ebdbb2`: prompts, items, body text; **gray** `#928374`: placeholders, notes
- **ochre** `#e6bf86`: `!` warnings and the destructive-action frame; **error** `#e36f63`: `✗` only
- **patina** `#689d6a` banner frame; **moss** `#70764a` summary frame

gum and fzf are optional. fzf uses the operator's `FZF_DEFAULT_OPTS`, if set.

## Script shape

Every script opens with a `banner`: a title plus one line per thing it will create, change, or ask for. The banner is the announcement this skill requires before acting, in both modes. Then:

1. `step N TOTAL "label"` before each meaningful step
2. `info` / `ok` / `warn` / `fail` for status lines, and `note` for quiet detail
3. `danger "what" "exact target and size"` immediately before a destructive `confirm`
4. one `summary ok|warn|fail "title" "detail…"` at the end, followed by the matching `exit` (`0` for ok/warn, `1` for fail)

The summary box is the only closing output: no raw `echo "Done …"` lines before or after it. The helper ends every box with "You can close this pane." A multi-host result goes inside it, e.g. `summary fail "2 of 4 hosts failed" "failed: host-a host-b" "ok: host-c host-d"; exit 1`. When the script stops early, `on_prompt_rc` and the EXIT trap supply the box.

Use these glyph helpers, not `gum log`: `--level.foreground` recolors every level the same.

## What to call

| Job | Helper in `sample.sh` | With gum | Plain fallback |
| --- | --- | --- | --- |
| Destroy/overwrite confirm | `confirm` | `gum confirm --default=false` | `read -rp "... [y/N] "` |
| Short pick (about 10 or fewer) | `pick_one` | `gum choose` | numbered `read` |
| Several from a short list | `pick_many` | `gum choose --no-limit` | numbered `read`, space-separated |
| Long pick (hosts, files, packages) | `pick_long` | `fzf` (when `PICKER=fzf`) | numbered `read` |
| Free text | `ask` | `gum input --header` | `read -rp` |
| Secret | `ask_secret` | `gum input --password` | `read -rsp` |
| Wait on a command | `run` | `gum spin --show-error --title` | `echo ... >&2` then the command |

Use fzf for every long or fuzzy list; do not use `gum filter`. Pickers print values on stdout; capture them with `$(...)`.

`gum spin` shows only the spinner and hides the wrapped command's output. `--show-error` surfaces the failing command's stderr; use `--show-output` when both streams matter. The command's exit code still governs the script. Reserve `gum spin` for commands that are safe to watch. Never wrap an interactive `sudo` in it: sudo keeps its own plain prompt.

## Prompt exit status

Non-zero results from a prompt are not all "the user said no":

- `1`: declined or cancelled (`gum confirm` answered No, `gum choose` aborted with Esc, no fzf match, invalid or empty plain answer), or the prompt itself failed. `gum choose` with no usable TTY exits `1` and prints a diagnostic, so read the message instead of assuming a decline.
- `130`: interrupted with Ctrl+C (fzf also returns `130` for Esc)
- any other non-zero: the prompt failed

Handle those three cases separately, never fall through into the action, and do not retry the prompt automatically. `sample.sh` does this with `on_prompt_rc`:

```bash
branch=$(pick_one "Deploy which branch?" main dev) || on_prompt_rc $?

danger "Destructive" "rm -rf ./build (1.2 GB)"
if confirm "Delete it?"; then
  rm -rf ./build
else
  rc=$?
  [[ $rc == 1 ]] || on_prompt_rc "$rc"   # 130 or failure: stop
  warn "Kept ./build"                   # 1: declined; skip only this step
fi
```

When decorating inside a frame, gum drops color from anything captured with `$(...)`. The banner and summary helpers set `CLICOLOR_FORCE=1` on those inner calls; copy them as they are.
