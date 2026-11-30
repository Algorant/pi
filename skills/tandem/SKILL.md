---
name: tandem
description: "Tandem, the one task list: turn each ask into a task, fill it in, block, ask Algorant, deliver, complete or cancel it with the tandem CLI. Use whenever work starts, changes state or lands."
---

# Tandem
Tandem is the one task list. Use the `tandem` CLI/tools; never edit `.tandem/`.
- Ask arrives: `tandem add task "<title>" --body "<Algorant's words>" --tag ask --claim <who>`. Agent-filed work: the same, without `--tag ask`.
- Fill in as you learn: `tandem update <id> --acceptance … --body … --related-file …`.
- Waiting on something: `tandem accord block <id> --note "<on what>"`, then `resume` when it clears.
- Needs Algorant's choice: `tandem review <id> --note "<question>"`; his answer: `tandem accord rework <id> --note "<answer>"`.
- Done: `tandem accord deliver <id> --summary … --evidence …`, then the owner runs `tandem complete <id>`. Dropped: `tandem cancel <id> --note …`.
- Work grows: add subtasks (`--parent <id>`). No Epics unless Algorant asks.
- Papercuts only when Algorant asks. No reminders, triage passes or digests.
- Decisions are ADRs only (a lasting architecture choice), set `accepted` when made.
- `pending` sync means saved locally; tell Herdra about conflicts.
- Install/update: tandem is the mise tool `github:Algorant/tandem` (`mise up`).
