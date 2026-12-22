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

## Routing a new assignment

A Ceph or manus routes each new assignment before doing its work; first match wins:

1. **Already assigned, held or delivered** (held: a task Herdra blocked with a "Herdra manual hold:" note): honor the hold, continue the existing owner or check its result; never start a second track.
2. **Executor named:** use it. "Research X" is not "research X yourself"; an explicit direct-work request wins.
3. **Two or more stages** (research then build, several Workers to coordinate, rounds with Algorant): one manus at intake.
4. **One investigation or change:** researcher for external sources, scout for local evidence, Worker for an edit.
5. **One named fact:** answer from context or one read; if it grows, hand off the rest; if the size is unclear, send a scout.

State it once per new assignment in the start report you already send your starter (`agent_send`) or in your pane answer: `Route: <executor> — <reason>` (e.g. `Route: researcher — compare community workflows`, `Route: direct — one named read`). Lightest path still wins: no extra ceremony for a one-read answer. Pi adds a private `[Pi routing reminder]` to a tool result when a Ceph or manus does direct web or edit work, or a third read/search/shell call, in one run; it is runtime guidance, never Algorant or an authorization, and it blocks nothing.

## Ceph

- **Do:** hand each assigned stage to the smallest primitive that fits; check the real outcome; merge.
- **Do:** start independent stages immediately and dispatch a dependent stage only after its predecessor is verified.
- **Don't:** do the work yourself when a Worker fits; treat one multi-part human ask as several ask roots or dispatch dependent stages before their predecessor is verified.
- *E.g. a multi-board ask has one coordinating root and untagged stage subtasks; each other Ceph works from a non-ask local execution task linked to its coordinating root and stage.*

## Manus

- **Do:** hold a track that needs memory across steps, or rounds with Algorant; own its decisions and synthesis while cheaper researchers, scouts and Workers do the investigation and edits; start independent stages together; sequence dependent stages after verified predecessors.
- **Don't:** start another manus; treat dependent stages as parallel or create separate ask roots for parts of one ask.
- *E.g. rollout to two independent machines: one Worker per machine, in parallel, then verify both.*

## Worker

- **Do:** one change in its own checkout; commit; report ready with evidence.
- **Don't:** merge, remove its checkout, or start other agents.
- *E.g. "fix the paste marker" → one commit, one `worker_report`.*

## Helper

- **Do:** one read-only question, one report; siblings run in parallel in the same turn.
- **Don't:** edit files, write to a board, or start agents.
- *E.g. "which registrars allow an API transfer?" → researcher, cited, with the gaps it could not settle.*

## Starting one

- `ceph_start {project, folder, kickoff, taskId?, label?}`: projectify first.
- `manus_start {taskId | brief, label?, worktree?}`: `label` is required with a brief; own worktree by default (`worktree:false` for research); a `taskId` must have a non-empty body.
- `dendra_start`: helpers (`kind:"scout"|"researcher"|"reviewer"`) take `{task, label?}`; workers take `{taskId | brief, label?}` (`label` required with a brief).
- Any `taskId` passed to a start tool must be an active root Task on its board; Herdra starts a Ceph, manus or Worker only with one, never from a brief alone.
- A brief is plain words; `taskId` is a filed Task's id (`task-N`); `label` is 2-5 plain words. In `agent_send`, `task` is the board-qualified key `<board>:task-N` (your own task label wins; a passed `task` counts only when you have none), and only the agent doing the work may set `state`.
- **A build brief carries what, how and why.** When the build follows an approved design, the Task (or brief) states what is being built (the chosen option, linked), how (the prior art to port from, by name), and why (the reason that option won, in Algorant's words). Port what prior art already solves; reverse-engineer only a gap none of it covers, and say so in the report. Algorant (2026-12-01): "we don't need to reverse engineer anything ourselves. we have plenty of prior art to draw from. the agent needs full context for what we are building, how, and why."
- **One ask, one row.** When an ask breaks into several pieces, file them as subtasks of that ask (`--parent <id>`), not as new root asks; only a genuinely separate ask gets its own root Task.
- **Reviewer:** a helper whose model the host's selected review set decides (by default not the company of the Pi calling `dendra_start`; the openai and claude review sets allow a same-company reviewer), `dendra_start {kind:"reviewer", task}` with the diff or paths to judge; its verdict is advice, the owner still checks the real thing.
- Models come from `agent/model-roles.json`; pass `model`/`thinking` only when Algorant asks. The live cutover matrix is `~/Projects/herdra/bin/herdra models` (`--json` for scripts), read-only. Run it before you state, choose or advise on a model. If it can't be read on your machine, ask Herdra; never answer from memory or from a doc.
- Results arrive in the starter's inbox: `worker_handoff {agent}`, then `worker_answer`/`worker_feedback`; `worker_finish {agent}` merges and closes the Worker, then delivers a linked ask-tagged Task or completes an untagged one; `worker_discard {agent, note, outcome}` drops it (a linked Task requires `outcome`: retry, landed or dropped; a still-open ask accepts only retry; landed is accepted for an ask already closed by Algorant (archived in Logs), while dropped is always refused for an ask). The starter also closes a manus with `worker_finish` or `worker_discard`. The owner delivers its own ask work and completes non-ask work with the tandem CLI (`tandem` skill).
- A step only Algorant can run goes through `scriptify`; a Worker asks its owner instead.
