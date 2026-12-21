# Weekly review

Manual, read-only, one pass over the last seven days across three lenses. Follow `SKILL.md`: read the project instructions, triage with its labels, report findings, change nothing. Don't edit this file, the skill or any record during a review; the run itself is the only output (the history line in step 5 comes after).

## 1. Fix the window and open last week

- One cutoff for every lens: the 7 days ending now, in UTC, start inclusive, end exclusive. Write the two timestamps at the top and use them for every count, so numbers add up.
- Find the previous edition with Sideshow list/get (a post titled "Weekly review · …"). If none exists, say there is no baseline and make no trend claims.
- Read its fixes first; step 4 says how to mark them.

## 2. Cover the machines

Gather once, then share the evidence between lenses:
- Pi sessions: local roots from `~/scripts/agent-sync roots`, plus the other hosts under `/mnt/data/BIGNAS/agentic/sessions`.
- Failed calls: `~/.local/state/pi-agency/tool-failures/YYYY-MM.jsonl` (see `agent/extensions/pi-agency/README.md`). It holds failures only and exists per machine, so it gives counts of failures, never rates.
- Tandem boards (`tandem list --scope all --json`) and each project's git history.

Print a coverage table: one row per machine (desktop, laptop, homelab-server, desktop-wsl, …) with last evidence time and `covered`, `partial` or `unknown`. A machine whose archive ends before the cutoff or has nothing is **unknown**, never quiet; unknown is not zero.

Read selected conversations closely rather than every transcript; cheap read-only helpers may each take one lens or host. Deduplicate replicas by session and entry id.

## 3. The three lenses

Each lens has its own guide with sources, method, real examples, what past runs found, and what to do and avoid. Read the guide for every lens you run:

- [Choices to rules](weekly-choices.md): what Algorant decided or corrected in words, and whether it is already a rule.
- [Repeated patches](weekly-patches.md): the same boundary fixed more than once.
- [Failed tool calls](weekly-failed-calls.md): every failed call, read in its conversation.

Before it becomes a finding, test each lead against a counterexample, the responsible source lines and the release in use, and check Tandem for an existing task, hold or decline. An open task is linked, not duplicated; closed work is not revived.

## 4. Report

One Sideshow post (see [Studio: Reports](../studio/SKILL.md#reports)), answer first, in plain English.

1. **Window and coverage:** the cutoff and the coverage table.
2. **Findings merged by theme, not by lens.** One theme can collect evidence from all three. Each carries its audit label with the next step it implies: **Broken** → fix, **Unproven** → investigate, **Out of scope** → leave. Give a real example and its numbers (attempts, episodes, sessions, weeks seen) and say what is confirmed, inferred or unknown. No code letters or menu keys; name things by what they are.
3. **Three plain choices per finding:** investigate, draft a fix, or leave it. Say which is recommended and what it costs. Investigate means research only; a fix needs Algorant's explicit pick of its stated scope.
4. **Last week's fixes:** each fix from the previous edition marked **better**, **same** or **unknown**, with the before and after counts for the same operation, host and eligible cases. Stale sources or no eligible cases mean unknown. A merge is not proof of rollout.
5. **Watch list:** single episodes and intended guards, one line each, no task.

End with one question naming the findings to act on. If nothing qualifies, say so; don't pad to a quota.

## 5. Afterwards

Nothing is filed until Algorant picks. A picked finding becomes a Tandem task only then (see `../tandem/SKILL.md`). Record the check for next week inside the post, not as a second list. After Algorant triages, update each lens guide: add the good and bad examples he vetted, any checklist change he approved, and a dated line under "What we found historically" (what it found and what he chose). These are the only edits a run makes to the guides, and they happen after the report. A rule for all agents goes to AGENTS.md as its own task, not into a guide.
