# pi-tandem

## Purpose
dedicated extension for [tandem](https://github.com/Algorant/tandem)

## Dependencies
- tandem

## Overview

`pi-tandem` is a thin `execFile` adapter for Tandem plus the `/task` search and capture command. Tandem owns parsing, storage, IDs, hierarchy, workflow, Accord, and rules. The adapter never reads or mutates `.tandem` files.

## Tools

The exact tool surface is `tandem_status`, `tandem_init`, `tandem_read`, `tandem_add`, `tandem_update`, `tandem_accord`, `tandem_review`, `tandem_close`, `tandem_sync`, and `tandem_rules`. Every command sends `--json` and reports Tandem's `ok/data/warnings` envelope. `tandem_status` additionally reports the binary version and nearest Tandem workspace. `tandem_sync` supports `sync`, `sync status`, and `sync resolve <id> --keep local|remote|edited` through CLI argument arrays.

Papercut capture is intentionally not a separate tool. Record small non-blocking friction with `tandem_add action=task`, `priority: low`, `kind: "papercut"`, and at least one acceptance criterion.

At turn end, pi-tandem adds one context-only line listing that turn's failed top-level tool calls; a typed failed top-level `agent_send` tracking result adds its fixed template to this notice. Nested tracking partials do not enter the notice or live records. It is event-driven, is not a tool, uses `display: false` so it needs no renderer, and never files a papercut itself.

`failure-summary.ts` adds the automatic failed-call summary of completed work (task-836, task-852): a Worker's ready handoff (`failures` on the immutable `HcWorkerHandoff`), a helper's final report, a manus's final `agent_send` marked `complete: "track"`, and a Ceph's `agent_send` `kind: "result"` whose `reply_to` names a request it was delivered (the only Ceph delivery edge; no separate typed path); never a plan, question, check-in or unreported exit, and a clean request carries no `failures` at all. A failed Herdra row-tracking stage on a successfully queued `agent_send` is also admitted from its structured `details.herdraHook` outcome in both the live `tool_execution_end` event and persisted tool result. Only attempted CLI stages carry typed `failureReason`; skipped and pre-stage failures do not count. The bounded vocabulary is `tracking-request-start-timeout`, `tracking-request-start-other`, `tracking-ask-timeout`, and `tracking-ask-other`; each renders a fixed template. This first cut is top-level `agent_send` only: Pi persists tool-result `details`, while its nested-call record contains only name, arguments, status, duration and error, so no nested success detail is asserted. `admitTrackingFailure(entry)` is the tracking-specific pure admission used internally by `admittedFailureCalls(entries, sessionId, pending, known)`, the canonical persisted API for the digest. It admits top-level Pi tool errors, nested calls Pi persisted as `status: "error"`, and typed top-level tracking outcomes, deduplicates by call ID, and returns `{ calls: [{ id, tool, code, detail? }], complete }` or `undefined` when the session marker is missing. `detail` is transient ordinary Pi error text for existing narrow cause classification; tracking admissions have no detail. Tool names are checked against the exported `FIRST_PARTY_TOOL_NAMES` by default and unknown/invalid names become `unregistered`. `failureGroups(entries, sessionId, pending, known)` is built on the same admission and returns `{ groups, complete }`, so the digest should not rescan transcript entries or maintain its own admission/name list. Digest output must continue to use constant cause labels and omit `id` and `detail`. Legacy results without typed `failureReason` remain unadmitted. Each Worker, helper and manus assignment is one scope, opened by a `failure-scope` session entry; its failures are the structured ones after that marker: tool results with `isError` and failed nested calls Pi records on their caller, read from the session branch plus the recorder in `failed-calls.ts` (an in-process list, reachable over `pi.events`, that covers results of the running batch not yet persisted). Only a closed set of fixed templates and registered tool names leave the process, never arguments, output or error text; an outer codemode failure stays its own entry (`script failed`) beside its nested ones, because Pi 1.6.1 marks no propagation, so nothing is deduplicated. The one text-matched code is `manus-working` (`worker_finish` with exactly the manus refusal "manus <name> is working; wait for its delivery before finish."); the Worker variant and every other text stay `error`. There is no count, byte, pair, origin or group cap anywhere (capture, merge, validation, transport, render); `cut` marks only a Pi nested-call record that itself lost calls. Summaries merge by stable origin id so relays and retries count once, are carried as `Envelope.failures`, and are rendered after the message body on delivery; every ingress rebuilds the summary from validated fields, so no extra field survives. A manus's summary merges only its own children: origins of Worker invocations whose control records this terminal owns, and helper origins sent from terminals its own `dendra_start` results named; any other sender is not assumed to be a child. The in-process recorder holds only the current unpersisted turn (cleared at `turn_end`, at a scope marker and at session start).

**Ceph attribution.** The recorder binds a Ceph terminal (`isCephTerminal` in `pi-herdr/herdra-work.ts`, shared with the reply gate: a live, parentless Pi that is not Herdra main and has no Worker invocation, and either carries `kind=ceph` or has no `kind` label and passes the existing `cephMainProject` test for `<project> / main`; any other `kind` is refused) to a request only at Pi's own run start: `before_agent_start` with `messageType: "custom"` whose `message` is a `pi-agent-message` of kind `request`, no `control`, no `reply_to`, addressed to this terminal (core and terminal). Typed input and any other message start leave the run unbound; no last-entry proximity is used. Typed input, an inbox delivery attempt (`pi-agency:nstar-inbox`, before `pi.sendMessage` can queue it), a user or agent message's `message_end` (never the starting request's own, which Pi emits after `before_agent_start`) and `agent_settled` all unbind (fail closed); the next request run start rebinds. Every call captures the scope at `tool_execution_start`, before it executes (a nested call inherits its parent's captured scope; one with no known parent is unattributed), so a later change never moves a call already running. A failed call that captured a scope is written at `turn_end` as one `failure-call` entry `{ session, id, tool, code, scope }`; each change of binding is a `failure-binding` entry `{ session, scope }`. Only a `reload` restores the last binding of this session id; startup, resume, new and fork start unbound. A Ceph's reply requires the request (the same `isCephRequest` predicate as the binding: request, no control, no reply_to, addressed to this core and terminal) to be delivered in this session's own branch, meaning after the first `failure-scope` entry naming the session id; a forked copy of the request, of a child's summary or of a ledger row precedes it and is ignored. It then folds only `failure-call` entries of this session id whose scope is the request, and merges a child's summary only when the child's control record (this terminal owns it, `from` is the request) matches the delivering envelope's sender session (`from.session` equals the record's `childSessionId`) and the origin is the record's invocation (Worker) or `track-<childSessionId>` (manus). Terminal equality is never proof. Not covered: a helper (`launchHelper` records no session id or control record), a child dispatched without `from`, a codemode-launched child, and the children's own children inside a manus summary.

**Session failure groups (read-only).** `pi.events.emit("pi-tandem:failure-groups", { session })` is answered synchronously and only for the recorder's own current session id, with `groups: [{ signature: "<tool>/<code>", tool, code, error, count }]` (cumulative, sorted by count then signature, nested calls included; `error` is the fixed template; `tool` is a registered tool name or `unregistered`) and `complete` (false only when Pi's nested record lost calls). Unanswered (`groups` undefined) means no data, not clean. The history starts at the first `failure-scope` entry naming the session id (`session-<id>`, appended at `session_start`); entries a fork copied precede it. A session that predates the marker counts from its next session start. The consumer keeps its own raised state.

Arguments are passed as arrays to `execFile` (`tandem_add` puts the title last, after `--`, so a title starting with `-` is not read as a flag); no shell command strings or protocol compatibility shims are used. Read filtering is delegated to Tandem. Use `location` to distinguish active Board records from archived Logs.

## Independent board sync

Tandem 0.15 stores the board on its own `tandem` branch and performs board fetch, merge, and push itself. Mutations return `data.sync` with status, message, renamed temporary IDs, conflicts, and held edits. `pending` means the change is saved locally and awaiting publication; it is not a mutation failure. New records may temporarily use IDs such as `task-new-3f9a2c1d`, and those IDs continue to work after numbering.

Use `tandem_sync` for `sync`, local/no-network `sync status`, and `sync resolve <id> --keep local|remote|edited`. Surface conflicts and held edits to Algorant; resolve only with `tandem sync resolve` when authorized. Linked worktrees have no `.tandem/`; Tandem commands there use the main worktree's board.

Never stage, commit, push, edit, delete, or rename `.tandem/` or the `tandem` branch. Source Git push is independent of board synchronization; do not require `.tandem/` to be clean.

## /task

`/task` has two entrypoints, both interactive-UI only, both adding **no LLM-callable tool**:

- `/task` (no argument) opens a read-only search over existing Tasks on every local board.
- `/task <sentence>` proposes a new Task for review on one board (capture).

Both discover boards the same way (see [Boards](#boards)), once per invocation.

### /task: search existing Tasks

`/task` opens a centred overlay that lists the **active** Tasks (Board scope, as in `tandem tui`; archived Logs are not searched) of the current board and every discovered local board. The scope line names each searched board. Each hit is prefixed with its board, `board / task-id · title`, and keeps that board's cwd: its detail is read with `tandem show` from that board, so equal Task IDs on different projects never resolve against the caller's board. Type to filter: every word must appear in the board name, Task ID or title, and `board/task-id` also matches (`home/task-8`). `↑↓` choose, Enter opens the selected Task read-only (board and cwd shown first; `↑↓` scroll, `Esc` back to the results), `Esc` closes.

Search only runs `hc ls`, `tandem list --type task` and `tandem show`. It makes no classifier or provider call, puts nothing in the composer, sends no message, and creates, claims or changes nothing. Boards without a `description:` line are still searched. A board whose list fails is named with its error; the others still show. A discovery failure is shown as an error, with no fallback discovery.

### /task \<sentence\>: propose a Task for review

`/task <sentence>` opens a centred review overlay immediately and returns control to the running agent. The proposal stays unfiled until explicit `f` confirmation. It is a module of pi-tandem (`task/`, registered from the extension's entry point) and adds one slash command and **no LLM-callable tool**. Every Tandem call uses pi-tandem's `tandemJson` adapter and exported argument builders; Ceph messages use pi-agency's existing agent-inbox path to the Ceph's HC `terminal`.

The review card shows the unfiled title, details, acceptance criterion, selected board and why, kind, Jev route confidence, and possible duplicates. `b` chooses a board, `k` chooses task/papercut/research, `e` edits title/details/acceptance (`Ctrl+S` saves to the draft), and `o` opens the selected duplicate read-only. `Esc` cancels the proposal; within an editor, chooser, or preview it backs out one level. Only `f` files, and only in the review card when all checks are ready (never inside an editor, chooser, or preview). Ordinary Enter never confirms filing. `Ctrl+Enter` is not used: terminals such as Ghostty bind it (fullscreen), so it may never reach Pi.

Opening, routing, editing, changing board/kind, and duplicate checks add no Task and send no Ceph message. Board/kind choices made explicitly by the user remain selected across content edits. Changed content and board selections refresh relevant routing/duplicate checks. Pending checks disable filing, and early confirmation keys are not buffered. Cancellation aborts pending work and late results cannot file or reopen the overlay. One focused proposal/receipt is allowed; another `/task` invocation preserves it and asks the user to finish or cancel first. This is an in-flight UI ownership rule, not a sentence/time repeat cache. There is no timeout or content repeat guard.

After confirmation, the overlay shows `Filing…` and accepts no second filing. Success becomes a persistent receipt with the actual Task ID, board, kind, and Ceph notification outcome. `o` opens the filed Task read-only; Enter/Esc dismisses the receipt without cancelling the Task. Filing errors remain visible on the draft. No post-filing move or duplicate-cancellation actions are provided; use ordinary Tandem workflow to change a filed Task.

### Boards

Boards are discovered once per `/task` invocation; nothing is polled, saved or kept in a registry. The session's own board is always first.

- **Native HC** (`HC_TERMINAL_ID` set): one `hc ls --json` snapshot, the same policy as Herdra's `bin/herdra-tui`. A board is a live local terminal (address without `/`, so other machines are excluded) whose `where` ends in ` / main`, the Ceph's place in its space, and whose cwd holds `.tandem`; one board per real cwd. The board is named for its space and its Ceph is that terminal. The current board is named for this session's space; a linked worktree counts as its main worktree's board, so it is not listed twice. A failed `hc ls` is an error.
- **Outside HC**: only the current board.

### Board and kind inference

Capture offers the discovered boards that have a description; the current board is always offered. Each board's description is the deliberate `description:` front-matter line at the top of `VISION.md`, or `README.md` when there is no VISION. File names match case-insensitively. A VISION file without the line is not replaced by README; the missing description path is shown instead.

One Jev call (`typesafe/jev-latest`) chooses among available boards (another board requires confidence ≥0.60) and, unless keyword-overridden, the kind. A leading `papercut:`, `research:` or `task:` sets kind and is stripped from the title; otherwise exactly one of the words “papercut” or “research” sets kind. Duplicate checking reads active Tasks on the selected board and uses Jev to identify possible matches. The standard acceptance criterion is used initially.

### Failures and capture log

Discovery, classifier, list, duplicate-check, add, preview, and Ceph-notice errors are shown in the proposal/receipt; no fallback board, automatic filing, or silent retry is used. An add error is treated as an uncertain outcome: that proposal cannot submit again until the board is checked, so a possibly successful add is not blindly duplicated. The local append-only `<agentDir>/state/task-capture.jsonl` log records confirmed filings and failures; it is untracked machine state.

### Known limits

Only local boards are offered or searched; other machines are not. A board is found only while a terminal sits in its space's `main` tab. A Worker's linked worktree has no `.tandem/`, so its own board is the main worktree's, named for the Worker's space. Search filters active Task IDs and titles only; it does not search bodies or archived Logs.

## Maintenance

Use direct handoff/source verification and live end-to-end checks. Do not create unit tests or an orchestration test harness.
