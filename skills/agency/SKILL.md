---
name: agency
description: "Who does what (Herdra, Ceph, manus, Worker, helper) and how to start each with dendra_start, manus_start or ceph_start."
metadata:
  short-description: Who does what and how to start each
---

# Agency: who does what

The framework is `~/Projects/herdra/FRAMEWORK.md` (layer 3); the rules are global AGENTS.md, *Roles* and *Work*.

| Role | Does | Start |
|---|---|---|
| **Herdra** | Talks with Algorant; puts each ask on the right board and hands it to that board's Ceph; checks results; brings him results and decisions. No project work. | (the Pi named `herdra`) |
| **Ceph** | One per project, a manager. Hands each task to the smallest primitive that fits, straight away; checks and merges the result. | `ceph_start {project, folder, kickoff, label?}`, the last step of the `projectify` skill |
| **Manus** | A track: several related steps that need memory across them, or rounds with Algorant. | `manus_start {taskId \| brief, label?, worktree?}` (own worktree by default; `worktree:false` for research) |
| **Worker** | One change in its own checkout. | `dendra_start {kind:"worker", taskId \| brief, label?}` |
| **Helper** | One read-only question. | `dendra_start {kind:"scout" \| "researcher", task, label?}` |

- A brief is a Task id or plain words: Algorant's words plus what you want back. `label` is 2-5 plain words naming the work.
- **Reviewer**: when a review is wanted, a helper on the opposite company's model: `dendra_start {kind:"reviewer", task}`, with the paths or diff to judge. Its verdict is advice; the owner still checks the real thing.
- Models come from `agent/model-roles.json`; pass `model`/`thinking` only when Algorant asks or the work needs another.
- Results arrive in the starter's inbox. Workers use `worker_ask`/`worker_report`; read them with `worker_handoff {agent}`, answer with `worker_answer` or `worker_feedback`.
- **Finish or discard**: after checking the real outcome, `worker_finish {agent}` merges and closes (a Worker or a manus); `worker_discard {agent, note}` drops it. The owner then completes the Task with the tandem CLI (`tandem` skill).
- Helpers and Workers start no further agents; a manus starts Workers and helpers, never another manus.
- A step only Algorant can run (login, sudo, physical action) goes through the `scriptify` tool; a Worker asks its owner instead.
