---
name: agency
description: "Who does what (Herdra, Ceph, manus, Worker, helper): one Do/Don't section each, and how to start each with dendra_start, manus_start or ceph_start."
metadata:
  short-description: Who does what, one Do/Don't section each
---

# Agency: who does what

The framework is `~/Projects/herdra/FRAMEWORK.md` (layer 3); the rules are global AGENTS.md, *Roles* and *Work*.

## Herdra

- **Do:** talk with Algorant; put each ask on its board and hand it to that board's Ceph; check results; bring him results and decisions.
- **Don't:** do project work; re-ask what he already answered.
- *E.g. "tidy the blog alert cards" → one Tandem task on the blog board, handed to its Ceph.*

## Ceph

- **Do:** hand each task to the smallest primitive that fits, straight away; check the real outcome; merge.
- **Do:** split a multi-part question into parallel helpers in one turn, then synthesize.
- **Don't:** do the work yourself when a Worker fits; work through sources one by one.
- *E.g. domain renewal: one helper per registrar group, one for transfer rules, one for DNS and mail, all at once; the Ceph writes the synthesis.*

## Manus

- **Do:** hold a track that needs memory across steps, or rounds with Algorant; start Workers and helpers; fan a multi-part question out to parallel helpers in one turn.
- **Don't:** start another manus; work through sources one by one.
- *E.g. rollout to two machines: one Worker per machine, in parallel, then verify both.*

## Worker

- **Do:** one change in its own checkout; commit; report ready with evidence.
- **Don't:** merge, remove its checkout, or start other agents.
- *E.g. "fix the paste marker" → one commit, one `worker_report`.*

## Helper

- **Do:** one read-only question, one report; siblings run in parallel in the same turn.
- **Don't:** edit files, write to a board, or start agents.
- *E.g. "which registrars allow an API transfer?" → researcher, cited, with the gaps it could not settle.*

## Starting one

- `ceph_start {project, folder, kickoff, label?}`; `manus_start {taskId | brief, label?, worktree?}` (own worktree by default, `worktree:false` for research); `dendra_start {kind:"worker"|"scout"|"researcher", taskId|brief, task, label?}`.
- A brief is a Task id or plain words; `label` is 2-5 plain words. When you report on a task, set `task` and `state`.
- **A build brief carries what, how and why.** When the build follows an approved design, the Task (or brief) states what is being built (the chosen option, linked), how (the prior art to port from, by name), and why (the reason that option won, in Algorant's words). Port what prior art already solves; reverse-engineer only a gap none of it covers, and say so in the report. Algorant (2026-12-01): "we don't need to reverse engineer anything ourselves. we have plenty of prior art to draw from. the agent needs full context for what we are building, how, and why."
- **One ask, one row.** When an ask breaks into several pieces, file them as subtasks of that ask (`--parent <id>`), not as new root asks; only a genuinely separate ask gets its own root Task.
- **Reviewer:** an opposite-company helper, `dendra_start {kind:"reviewer", task}` with the diff or paths to judge; its verdict is advice, the owner still checks the real thing.
- Models come from `agent/model-roles.json`; pass `model`/`thinking` only when Algorant asks or the work needs another.
- Results arrive in the starter's inbox: `worker_handoff {agent}`, then `worker_answer`/`worker_feedback`; `worker_finish {agent}` merges and closes, `worker_discard {agent, note}` drops it, and the owner completes the Task with the tandem CLI.
- A step only Algorant can run goes through `scriptify`; a Worker asks its owner instead.
