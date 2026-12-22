# Weekly lens: failed tool calls

Every failed or cancelled tool call, read in its conversation before it is called a defect. Part of the weekly review (`weekly.md`).

## Sources

- The failed-call log: `~/Projects/herdra/bin/herdra mistakes --since <start>` over `~/.local/state/pi-agency/tool-failures/YYYY-MM.jsonl` (hook in `agent/extensions/pi-agency/tool-failures.ts`). Failures only, metadata only, one machine: counts, never rates. `--since` has no end bound: drop rows at or after the window end yourself. Row ids are SHA-256[:12] of the session id and of the call id, hashed separately; a nested call is `<parent>/<n>`. The log starts when the hook was installed on that host; rows before then exist only in sessions.
- Other hosts' logs: copy them read-only (`scp`); an archive can lag the live sessions by hours, so also check that host's live session files for the window's tail.
- Pi session histories (`~/scripts/agent-sync roots`, `/mnt/data/BIGNAS/agentic/sessions/<host>/`): `toolResult` entries with `isError`, matched to the assistant input by call id; the denominator comes from here.
- Nested calls inside codemode scripts: `details.calls` on each script result, with their own ids, arguments and error or cancelled status.
- Delivery records: the inbox journal `~/.local/state/pi-agency/inbox/log.jsonl` and `~/.pi/agent/scripts/inbox thread <id>` (on the recipient's machine for a cross-machine send).

## Scope

For an orchestration run, a session is in scope when its cwd is `~/Projects/herdra`, `~/.pi`, a tandem repo or `~/.config/herdr-app` (worktrees included), or, in any project, for calls to orchestration tools (`agent_send`, `task_move`, `worker_*`, `dendra_start`, `manus_start`, `tandem_*`, `sideshow_*`, `hc`, `herdr-app`, `herdra`) and refusals from the pi-agency and pi-herdr guards. Write the rule at the top of the report. Bucket bash non-zero exits separately: most are probes whose exit code is ordinary output.

## Method

1. **Join, don't add.** Join log rows to conversation results by call id. Keep log-only and conversation-only rows visible. Counting both double-counts (3,451 overlapping rows in the first run).
2. **Look inside successful scripts.** A script marked success can hide failed children.
3. **Build episodes** by intended action, target and task, not by tool name or time alone. Use a ten-minute gap only to flag a possible new episode.
4. **Read the next attempt:** recovered, changed approach, blocked, expected, or unknown. A refusal is often a guard doing its job.
5. **Pick what to read closely:** possible harm or an unknown side effect first, even once; then repeats across sessions, projects or hosts; then long loops and new error kinds; sample the rare tail.
6. **Priority by owner:** shared tools (herdra, .pi) first because a fix multiplies; keep project-local leads with their project.
7. **Recount before reporting.** Give each finding to its own read-only helper, which recounts it from the raw sessions with its definition stated (script runs, episodes, sessions). Publish the recount, and say which first-pass numbers changed. A number no one can reproduce is dropped.
8. **Prove the cause in source.** Name the exact file and line for every Broken label, and check it against the release in use (a fix merged an hour before the last occurrence changes the verdict). Test the cause against a counterexample: the same operation that succeeded (finishes into main versus into a feature branch).
9. **Reconcile before calling anything lost.** For every unknown, unconfirmed or not-delivered outcome, check the inbox journal and the recipient's `inbox thread`, and the Tandem record, before you say it dropped.
10. **Check linked tasks, including stuck ones.** An open task may already name the cause; a delivered or retained record may still look incomplete after its work landed. Link it, and note what this week's evidence adds.

## Examples (week of Dec 14–21, 2026)

- 390 failures sat inside 240 scripts that reported success.
- 243 sends tried to set a task state only the owner may set; 111 resent the same message without that field.
- One algOS review card failed six times, each rejection naming one rule; accepted 58 s after the first.
- finanza: ten "compiler not found" results in nine sessions; other checks passed, which did not prove the type check passed.
- ffsync: a browser lookup returned 126,201 characters and hit the size limit seven times until it selected excerpts inside the page.
- Controls to keep: a deliberate exit 24 in a test; an obsmd close correctly refused with "deliver instead", which worked 3 s later.

## Examples (week of Dec 14–21, 2026, orchestration run)

- Every one of 44 finish errors was a finish into a feature branch: Worktrunk kept the branch, and finish expected it deleted. All 255 finishes into main were clean, which confirmed the cause.
- Neon's `toolSummary` failed 41 of 41 nested `tandem_read` calls and 0 of 117 without it. The bridge strip never saw the nested calls.
- 11 "receipt unconfirmed" alarms were all delivered: the check ran in the same turn, or across machines. Reconciling against the journal proved this before anyone called them lost.
- The first-pass counts moved on recount: guard blocks went from 142 to 170 (pre-log rows), and "29 episodes" became 20 script runs.

## Report visuals

One visual per finding, dark only: a Pele diagram (`studio` skill) when the claim is a flow or sequence, a small table when it is a verdict list. Open every PNG yourself before handoff and list its local path beside the post link.

## What we found historically

- 2026-12-21 (first run; desktop and Archbox, 3,946 error or cancelled records in 97,799 results): fixed since — finanza setup on new checkouts plus `mise run check`; clearer state-ownership guidance for senders; two uncertain Archbox deliveries checked. Running — one reply listing all review-card errors. Watching — browser size limits, a post-reader JSON error seen only Dec 15–17.
- 2026-12-21 (orchestration only, Dec 14–21; desktop covered, homelab-server partial, laptop and desktop-wsl unknown; 2,609 errors in 69,571 results): five findings investigated; Algorant chose to fix four, closed as herdra task-575-1 to 575-5 (feature-branch finishes, Worker read guidance, Neon `toolSummary`, delivery messages, reconcile `queued`/`remote`). Archbox launches handled under herdra task-520.
- Algorant's direction: one week is a starting point; keep the method and add to it; triage and fix common problems now.

## Do

- Report attempts, episodes, sessions and hosts as separate numbers.
- Name the exact error and what the next call changed.
- Treat an unknown delivery outcome as unproven, and check the receipt.
- State each count's definition, and recount it before publishing.
- Call a fix better only when failures were expected and did not come; otherwise say too early or untested.
- Title the post "Weekly review · <start> to <end>" so next week finds its baseline.

## Don't

- Don't retry or resend to test a failure.
- Don't count a quoted error in a file read as a new failure.
- Don't treat a stale archive as a quiet machine.
- Don't call a delivery lost without reading the journal and the recipient's thread.
- Don't label a cause Broken without its source line and a counterexample.
- Don't compare raw counts between windows of different length, or credit a fix when another change that day could explain the drop (most review-card rules were removed the same day).
- Don't fix a guard by loosening it; supply the missing alternative.
- Don't copy conversation text into the report; paraphrase with a date and short session locator.
