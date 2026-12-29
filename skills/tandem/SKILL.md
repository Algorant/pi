---
name: tandem
description: Use Tandem to inspect and claim tasks, ask or answer review questions, hand in Done proof, handle receipts, or read and send Inbox messages.
---

# Tandem

Requires the public [Tandem CLI](https://github.com/Algorant/tandem).

- Run `tandem --help` and read the task first: `tandem --json list TASK`. Confirm the intended database; use the same `--db PATH` or `TANDEM_DB` for each operation if a board was specified. `tandem` now means the Blood app and its SQLite board. Use `tandem-v1` only for read-only lookup on retired Rust `.tandem/` boards. Do not edit either board's files directly.
- Use your assigned `--as ACTOR` for writes and Inbox. Keep actors distinct. Use the latest task `version` as `--version-at N` for claim/release, review, answer, done and ack. On a version conflict, reread the task and reconsider the action; don't replay a stale decision. Reuse a `--request-id` only when retrying the identical write after an uncertain result.
- **Review:** the claimed task's owner runs `review TASK` with stdin JSON such as `[{"q":"Ready?","choices":["Yes","No"]},{"q":"Why?"}]`. An authorized reviewer runs `answer ROUND` with e.g. `[{"question":1,"pick":"A"}]` or `[{"question":2,"text":"Because …"}]`. Use the round ID, not the task ID, and the current task version. A partial answer leaves the task in review; the last answer returns it to claimed.
- **Done is not Seen:** the owner runs `done TASK` with stdin `{"summary":"What changed","proof":"What was checked and where to inspect it"}`. Inspect `list TASK` for rounds, deliveries and receipts. An authorized recipient runs `ack DELIVERY` to mark it Seen, or `ack DELIVERY --reopen "reason"` to return it to claimed. Never answer or accept on a person's behalf.
- **Inbox:** send text on stdin to `send RECIPIENT --task TASK --kind note --as ACTOR`. Read your own queue with `inbox --as ACTOR --unread`; mark just one message read with `inbox --as ACTOR --read MESSAGE`. Reading mail is not accepting work. For the built-in view use `tandem tui --view inbox --as ACTOR`.
- **Automation:** parse the CLI's `--json` reply and check the exit status and `ok`. If using an MCP client, launch `tandem mcp --as ACTOR` (optionally with `--db PATH`) over stdio. Its ten tools use the same board rules with a fixed actor and database. Read `structuredContent` and check `isError` for refusals. Don't build a second board or message store.
