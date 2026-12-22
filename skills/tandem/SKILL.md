---
name: tandem
description: "Tandem, the one task list: turn each ask into a task, fill it in, block, ask Algorant, deliver, complete or cancel it with the tandem CLI. Use whenever work starts, changes state or lands."
---

# Tandem
Tandem is the one task list. Use the `tandem` CLI/tools; never edit `.tandem/`.
- Human ask arrives: create and claim one `--tag ask` root on its coordinating board with Algorant's words. Put its stages there as untagged subtasks using `--parent <root>`; only a genuinely separate human ask gets another ask-tagged root. Agent-filed execution work is untagged.
- For another board, its Ceph reuses or creates an untagged local execution task and adds reciprocal board-qualified references between that task and the coordinating root/stage. Do not create a second ask root or use cross-board blockers. If an existing execution task waits on an external prerequisite, block it locally with a note naming that wait. Up next is only for work deliberately not started yet.
- Fill in as you learn: `tandem update <id> --acceptance … --body … --related-file …`.
- Nothing in the task can move until something outside it happens: do every other part first, then `tandem accord block <id> --note "<on what>"`, and `tandem accord resume <id>` when it clears.
- Root asks move only through `task_move` (start, review, answer, hold, resume, withdraw): never raw `tandem review` or `tandem accord rework` on an ask. A choice for Algorant is `task_move review` with the question; his answer is `task_move answer`. Subtasks and other records may use the Tandem CLI or tools.
- Done: agent work moves itself (start → in progress, blocked → blocked, finish → done, or delivered for an ask-tagged root, discard → per its outcome: retry → up next, landed → done, dropped → canceled; a still-open ask refuses landed and dropped, while landed is accepted for an ask already closed by Algorant (record location logs/archived; verify with `tandem show`) with no re-close; dropped is always refused for an ask).
- Ask-tagged root finished: deliver it with `tandem accord deliver <id> --summary "<what landed>" --evidence "<proof>"`, report it to your starter, then stop. Never complete or cancel it: only Algorant closes it, when Herdra records his Look or Final answer, or his "No, close". To drop an ask, ask him with `task_move review`.
- Subtasks and untagged tasks: your own work, `tandem complete <id> --note …`; dropped, `tandem cancel <id> --note …`.
- Sequence only real dependencies between coordinating subtasks with local blockers. Start independent stages immediately; dispatch a dependent stage only after the predecessor's result is verified. The coordinator checks evidence, closes the matching subtask and dispatches the next unblocked stage.
- Work grows: add subtasks (`--parent <id>`). No Epics unless Algorant asks.
- Papercuts only when Algorant asks. No reminders, triage passes or digests.
- Decisions are ADRs only (a lasting architecture choice), set `accepted` when made.
- Run `tandem sync` on your board once before every handoff `agent_send` (start, blocked, done); `tandem add` keeps syncing on its own, and git is `tandem sync`'s job alone.
- `pending` sync means saved locally; send the handoff anyway and tell Herdra about the conflict.
- Install/update: tandem is the mise tool `github:Algorant/tandem` (`mise up`).
