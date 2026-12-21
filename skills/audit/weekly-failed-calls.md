# Weekly lens: failed tool calls

Every failed or cancelled tool call, read in its conversation before it is called a defect. Part of the weekly review (`weekly.md`).

## Sources

- The failed-call log: `~/Projects/herdra/bin/herdra mistakes --since <start>` over `~/.local/state/pi-agency/tool-failures/YYYY-MM.jsonl` (hook in `agent/extensions/pi-agency/tool-failures.ts`). Failures only, metadata only, one machine: counts, never rates.
- Pi session histories (`~/scripts/agent-sync roots`, `/mnt/data/BIGNAS/agentic/sessions/<host>/`): `toolResult` entries with `isError`, matched to the assistant input by call id; the denominator comes from here.
- Nested calls inside codemode scripts: `details.calls` on each script result, with their own ids, arguments and error or cancelled status.

## Method

1. **Join, don't add.** Join log rows to conversation results by call id. Keep log-only and conversation-only rows visible. Counting both double-counts (3,451 overlapping rows in the first run).
2. **Look inside successful scripts.** A script marked success can hide failed children.
3. **Build episodes** by intended action, target and task, not by tool name or time alone. Use a ten-minute gap only to flag a possible new episode.
4. **Read the next attempt:** recovered, changed approach, blocked, expected, or unknown. A refusal is often a guard doing its job.
5. **Pick what to read closely:** possible harm or an unknown side effect first, even once; then repeats across sessions, projects or hosts; then long loops and new error kinds; sample the rare tail.
6. **Priority by owner:** shared tools (herdra, .pi) first because a fix multiplies; keep project-local leads with their project.

## Examples (week of Dec 14–21, 2026)

- 390 failures sat inside 240 scripts that reported success.
- 243 sends tried to set a task state only the owner may set; 111 resent the same message without that field.
- One algOS review card failed six times, each rejection naming one rule; accepted 58 s after the first.
- finanza: ten "compiler not found" results in nine sessions; other checks passed, which did not prove the type check passed.
- ffsync: a browser lookup returned 126,201 characters and hit the size limit seven times until it selected excerpts inside the page.
- Controls to keep: a deliberate exit 24 in a test; an obsmd close correctly refused with "deliver instead", which worked 3 s later.

## What we found historically

- 2026-12-21 (first run; desktop and Archbox, 3,946 error or cancelled records in 97,799 results): fixed since — finanza setup on new checkouts plus `mise run check`; clearer state-ownership guidance for senders; two uncertain Archbox deliveries checked. Running — one reply listing all review-card errors. Watching — browser size limits, a post-reader JSON error seen only Dec 15–17.
- Algorant's direction: one week is a starting point; keep the method and add to it; triage and fix common problems now.

## Do

- Report attempts, episodes, sessions and hosts as separate numbers.
- Name the exact error and what the next call changed.
- Treat an unknown delivery outcome as unproven, and check the receipt.

## Don't

- Don't retry or resend to test a failure.
- Don't count a quoted error in a file read as a new failure.
- Don't treat a stale archive as a quiet machine.
- Don't fix a guard by loosening it; supply the missing alternative.
- Don't copy conversation text into the report; paraphrase with a date and short session locator.
