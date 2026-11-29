# pi-herdr

Native herdr-core integration for Pi. Enabled by `HC_TERMINAL_ID`; it does not
create an app layout, report status, or emulate Herdr panes. Pi already emits
OSC 7501. Use `hc ls` / `hc get` for live terminal discovery and identity.

## Purpose

custom extension for herdr and herdr-core (hc)

## Dependencies

- herdr

## M1: durable inbox

`pi-herdr` registers the pi-agency inbox: one tool, receiver and journal
implementation. `agent_send` takes one `terminal` recipient:

- `terminal: "herdra"` — a native HC name or live address in the local core.
  Resolve with `hc get` on **every send**; don't save a currently observed
  Herdra terminal id as its identity. An unnamed Pi is addressed by the live
  address returned by `hc ls`, until it is relaunched with a native name.
- `terminal: "laptop/t3"` — a terminal in another machine's core, by its
  native `hc machine ls` name (no host/target aliases). See below.

The current native terminal and permanent core id identify HC queue keys in
`$XDG_STATE_HOME/pi-agency/inbox/` (default `~/.local/state/pi-agency/inbox/`).
Names/labels/parents/status remain native HC
facts, not another registry. `HC_SCOPE` is **not** used as a persistent identity.

Delivery is the existing atomic file drop + filesystem watcher + public
`pi.sendMessage` path, not `hc send` text pasted into a composer. Message ids,
`reply_to`, the `/inbox` overlay, inbox CLI, local journal and shared compaction
hold/release behavior are retained. A live terminal can queue mail until its Pi
loads; finished terminals are rejected. Pending mail is scanned on session start
and after settlement. Existing version-1 Herdr envelopes remain readable without
rewriting history; unsupported/misaddressed pending files are retained and reported.

### Across machines

A `machine/terminal` send needs that machine connected in `hc machine ls`. The
sender puts the machine's permanent core id (its `id` there) in `to.core` and
pipes the envelope through native `hc exec --on <machine> -i` to that machine's
`inbox drop` (`.pi/agent/scripts/inbox` below its home; the same resources at
the same home-relative path). That core resolves its own terminal now, rejects
a core id other than the addressed one or a terminal that is not live, and
queues the file with the same atomic drop its Pi watches. No SSH, second store,
outbox, retry or composer paste. Failures (unknown or disconnected machine,
missing resources, wrong or finished terminal, changed core) are reported to
the sender and logged as `fail`; the sender logs `send`, the receiver `deliver`.

The receiver answers by core id, not by name: machine names differ per core
(desktop calls homelab-server `homelab-server`). On delivery it looks up the sender's
`from.core` in its own `hc machine ls` and tells the agent to answer
`terminal=<that name>/<from.terminal>`; with no such machine it says the message
cannot be answered from there. A reply needs the route in both directions.

Both endpoints need the updated resources loaded. Reload only affected Pis when
idle; do not reload the fleet. A nested Pi in the same terminal does not install
a second inbox consumer.

## Native operations versus inbox

`hc send` is useful for bootstrap instructions, but is **not** durable inbox
transport. From inside HC it wraps text as an agent report, including text such
as `/reload`; that is not a Pi slash-command invocation. For an approved control
operation on an owned/authorized idle terminal, use native keys, for example
`hc keys <terminal> / r e l o a d enter`, then verify the actual reload result.
Never force through a blocked dialog or restart the person's core/app.

## Idle compaction

`compaction.ts` is registered after the shared inbox: an unparented Pi in an
app space (Herdra, a Ceph or a manus; `hc get` shows no parent and a
`herdr.space` label) that settles idle, with nothing pending, at or above 60% of
its window calls `ctx.compact()`. It adds no instructions and injects nothing:
pi-agency's nstar is the only post-compaction injector (its block plus this
terminal's open inbox items). The inbox holds delivery during any compaction;
a failed attempt is retried only after the context grows. Pi's native
auto-compaction remains the backstop. No working-token cap or model/window
setting is introduced.

## Native read-only children

The native `scout`, `researcher` and `reviewer` helpers run `pi --agency-profile <name>`
under `child-exit`, with the task as Pi's first message on its command line:

```sh
hc run --bg --rm --no-notify --name trace-scout -- ~/.pi/agent/scripts/child-exit pi --agency-profile scout -- "Read only src/x.ts; return the API contract with line references."
```

Agents start them with `dendra_start` (below), which runs exactly this launch.

Every native launch (helper, Worker, manus, Ceph) also passes `--hc-kickoff` before `--`. That is the
only marker that the command-line prompt is an agent kickoff: `turn-label.ts` publishes
`pi.turn=agent` for that run, retries included, so a finished kickoff reads as an agent completion
instead of a person's. It is armed only by the process's own startup and spent by its first input;
any later input, `/new`, resume or reload is labeled as before (`person` unless the inbox started it).

Profiles use the existing `pi-agency/agents/<name>.md` tools/prompt and
`model-roles.json` quota/availability policy, not models copied into templates.
The tool allowlist applies to direct and nested codemode calls. All three profiles include `bash` (database queries, Python/uv, git, file readers); read-only is the profile prompt's role instruction, not a tool lockout. Profile startup
cannot fall through to ordinary main tools or the orchestrator model selector.
Finite analysis image limits remain the existing policy. Parent/model metadata are native facts, not a run map.

A child calls `report({text, question:true})` for clarification. A question ends
its job too: after sending it, the child closes unless explicitly kept. The
parent can answer a kept child or start follow-up work using the saved artifacts.
An ordinary final assistant answer is forwarded automatically at `agent_before_settle`
through the same durable inbox path, with no extra model request. Explicit final
`report({text})` also works. A successful final delivery exits after settlement
unless native `keep` is true; `--rm` is native cleanup. Questions MUST use
`report({text, question:true})`: plain text is always final, never a question.
Call report alone after other tools finish. Line 1 of `text` is the answer: a
first line over 160 characters is split at its last word boundary within 160,
and the overflow becomes the first line of the parent notice, before `Report:`
and `Session:`; the whole text is still written to the report artifact, and
a first token longer than 160 is cut at the limit rather than losing any
characters (task-737). One attempt is allowed per prompt;
question and failed attempts suppress duplicate sending/retry. Failures are
recorded in the session and sent as an error outcome through the same durable
parent inbox, then the child closes unless kept. This does not retry an ambiguous
report. A vanished parent cannot receive a notice; the session/native exit
record remains, without an orphan process. Pending final text is consumed once.

Every outcome (final, question or error) goes through `sendAgentMessage`, the
one durable inbox: the parent's Pi receives a labelled `result` agent message
(`pi.sendMessage`, never its composer or `hc send`), so an unsent draft there is
left alone. Final reports and questions are written in full to a private
`/tmp/pi-herdr-report-*/report.md`; the message carries the labelled headline
(`Final report (<role>): …` / `Question (<role>): …`), any headline overflow
below it, that report path and the
kept session path. An error carries its cause in the headline,
`Error (<role>): <cause>`, plus the session (or a note that startup wrote none). The parent must be a Pi (its inbox receiver). The receipt is
the queued envelope id; it proves the message was queued, not that the parent
processed it. An unconfirmed drop is an error outcome, never resent or typed.

Require an actual final report, not just idle/done/exit0. A failed profile
startup (unknown profile, missing parent `pi.model`, no available model, …)
makes no model request and sends exactly one `Error (<role>): HC profile startup
failed: …` to the parent inbox; that message is the failure record. Native HC
still records `exit_code: 0`: the only public close, `ctx.shutdown()`, takes no
code and exits 0 by design (upstream pi#11746), and Pi reports OSC 7501 `error`
only for a failed run, so its status stays `idle` until exit. Pi's model picker can
report done while it owns input (task-506). No private exit/status hack or
duplicate notification system is added (task-505).

Pi publishes its current `pi.model=provider/id` label on its own terminal at
startup and model selection, and clears it on orderly shutdown. A reviewer uses
the native parent's label and existing opposite-company selection (including
aggregator model-family mapping); missing/unmapped metadata fails before inference.

Native HC owns parent/child placement, status, events, peek, keep and lifetime.
No Subagent launch/result/message/continue tools, placement/completion polling,
retained-run state or mirror registry is added under HC.

Native exit/blocked notes are typed into the parent's composer like `hc send`
(a draft there is submitted with them), and `--rm` drops hc's exit note
entirely unless the parent sits in `hc wait`, which agents never do (task-601).
So every child whose end its owner must hear (helpers, Workers, manus, Cephs and
background jobs) runs `--no-notify` under `agent/scripts/child-exit <command>`.
It runs the command in the foreground and exits with its status. When the command
ends without its terminal having sent any inbox message since it started, it
sends one inbox `result` to the owner: the hc parent, else the `starter=` label.
That covers a Pi that dies before loading its report path, crashes, or is
killed, and every plain program. The result names the child, its exit, its
folder and its last screen lines. "Reported" is decided only from the durable
inbox log. A duplicate is preferred to silence; there is no watcher, registry
or retry. Scriptify uses one app-created terminal without an hc parent; its
explicit original-caller inbox result is the outcome path (see below).

## One child lifecycle

Every native Pi child—not only profile helpers—hands back its outcome and closes
when its job ends, unless explicitly kept. Start a background job whose end you
need (a build, a measurement, a timer) as
`hc run --bg --rm --no-notify --name <job> -- ~/.pi/agent/scripts/child-exit <command>`:
its end arrives as an inbox result and starts your turn, with no waiting. A
job you never need to hear from (a server, the agent Chromium) keeps plain
`hc run --bg --rm`. Omitting `--rm` retains a finished record, not a running job. Keep an interactive
child only on an explicit request with native `hc keep`/`--keep`, then release
with native close/remove. No label taxonomy, expiry table or parent-side cleanup watcher.

## Herdra lifecycle rows (herdra task-250, task-258)

Herdra's main terminal owns one `herdra-open` row per Worker or manus it starts, and one per request it sends a Ceph. `herdra-work.ts` calls Herdra's `~/Projects/herdra/bin/herdra-open` at exactly three edges and nothing else: no tool, state file, timer, watcher or notification.

- **`work-start <key> <kind> <project> <address> <label> [<project>:<task>]`** after a confirmed launch: `startWorker`, `manusStart`, and `continueWorker` only where it launches a new terminal (a replacement invocation repeats it with its new address; a kept terminal keeps its address, an unconfirmed launch makes no call).
- **`work-done <key> <outcome> [<undo>]`** after the whole native finish or discard succeeded and its lifecycle lock was released: `worker_finish`, `worker_discard` and auto-finish, including their already-finished/already-discarded returns. A real merge (a worktree and a non-empty `a..b` range) passes the receipt's `revert` as the undo; accepted-without-merge and discard pass none.
- **`request-start <thread> <project> <owner> <brief> [--label <title>]`** after `agent_send` durably queued a `request` (`sendAgentMessage` returned: the atomic local drop, or the peer's `inbox drop` answering through `hc exec --on`; a failed drop throws first and makes no call). `thread` is the new envelope's id, even when it carries `reply_to`; `project` is the Ceph's space name raw (`.pi`, `algOS`); `owner` is the route its status read queried (`t1p`, or `machine/t1p` found through the recipient's core id in `hc machine ls`, never the display machine); `brief` is `headlineOf(body)` untouched, and `--label <title>` is added only when the caller passed `label` (below); with no `label` the call is the legacy 4-argument form and Herdra's own neutral title shows, never the brief headline (herdra-open refuses an unfit value). Only Herdra main (the proof below) to a Ceph other than itself (read from the one `hc get` the send's status line already makes, so it costs no hc call: live, `parent` null, `status.app` pi, not backgrounded, `where` exactly `<project> / main`, no `kind` other than `ceph`, no `starter` or `pi.worker.invocation`; a label alone, an off-main or backgrounded Pi never qualifies), plain `request` only: results, blockers, control envelopes and requests to Workers, manus or helpers make no call. herdra-open is idempotent per thread and prints `r-<thread>`; any other output is a failed hook. An unreadable recipient is a failed hook; a gone recipient is not a verified Ceph and does nothing. No fallback or retry.
- **Row titles, `question` and `label` (task-865, held until Herdra's compatible `herdra-open` lands).** `agent_send` takes two optional, mutually exclusive fields that name the row without touching the brief or the verbatim ask: `question` (only with `ask`) is the row's first and adopted title, sent as `request-start ... <brief> --label <question>` then `ask <brief> --ask <words> --project P --on O --thread <id> --question <question>`; `label` (a new `request`, no `reply_to`, `complete` or `ask`) is sent as `request-start ... <brief> --label <label>`. Both must be one nonblank line of at most 160 UTF-8 bytes with no control character, no line break (CR, LF, U+2028 and U+2029 included) and no leading `--`: a shape rule only (no wording filter; herdra-open owns that), judged in `execute` before the interrupt, the queue or any hc call, refusing with the field and reason or size, never the text. Neither field changes who is tracked: a `label` on a request that is not tracked (sender not Herdra main, recipient not a live project Ceph) is queued as sent with the line `Herdra row hook request-start not run: the label was not used (...)`. The question or label is its own argument, so it takes nothing from the ask's argv room (observed with herdra-open 1d562f77: its ceiling is 65500 JSON-escaped words bytes whatever the question; Pi refuses above 65279). No hook retries or resends; a failed stage names the existing envelope id and stage, and repair retries only that id with the same question or label, never a different one.
- **Key:** the child's `childSessionId`, raw. It is minted once at launch and copied unchanged by continuation, redelivery and adoption; `deliveryId` and `invocationId` change.
- **Who:** only a live, parentless Pi (`hc get`: `state` live, `parent` null, `status.app` pi) whose `where` label is exactly `herdra / main`, with `herdr.space` and `herdr.tab` and no `kind`, `starter` or `pi.worker.invocation`. Its hc name is null, so no name is tested. `work-start` also requires that this terminal first launched the attempt (the owner of the root of the `recoveryOfDeliveryId` chain), so a child first launched by another owner and later adopted never gets a row. `work-done` needs only the Herdra-main proof: herdra-open writes nothing for a key it has no row for or one already closed. Every other caller, helper, Ceph and Worker does nothing.
- **Failure:** the tool call still succeeds with the native outcome intact. The result (`agent_send` too) gains one distinct line, `Herdra row hook <edge> NOT confirmed (key ...): <exit and stderr | timed out after 5 s, row state unknown | herdra-open not found>`, and `details.herdraHook`. Nothing native is rolled back, repeated or suggested again. The call is bounded at 5 s (herdra-open reads no hc and appends under a flock). The cards render only `details` fields, so the line is read in the result text, not on the card.

## Scriptify

`scriptify` resolves the caller's actual work pane before launch (native
parent ancestry for a child), then calls `pane.split down` with the runner
script as its direct argv. This creates **one app-owned native terminal**,
not an hc-launch wrapper plus another runner. The runner enters the invoking
agent's cwd (a native child may work outside its parent's pane folder).
Native space/tab labels are
supplied by the app; readable `label=` and `kind=scriptify` are set afterwards.

Algorant explicitly approved the brief native focus/zoom jump (Herdra
m0be7bf9c, option B). The tool reads Herdr's own `view.json` and live status
before launch, immediately restores the work tab's original focus/zoom and
previous selected space/tab using native actions, and sizes the caller/runner
with `layout.resize` weights 2:1. The runner is **below**, bottom third of
the split pair; the agent is above, top two-thirds. Other existing panes still
share their tab. Native focus restoration can briefly select the caller's tab
before returning to the previously shown tab. Restored zoom can hide the runner
until Algorant unzooms normally.

Only supported app actions are used. No right-adoption fallback, guessed
direction/ratio labels, job discovery, readiness wait, overlay/peek, timer,
supervisor, bridge or layout service. Missing/inconsistent work-pane or native
view metadata fails before launch; unsupported layout-block focus is reported,
not guessed. Restoration is attempted even after an ambiguous split response.
A partial placement failure names the launched terminal when known: inspect it
and the inbox; never rerun or cancel a running user script automatically.

The script starts immediately; its own first confirmation before any change
is the presence boundary. Sudo still requires an observed non-elevated
permission failure and Algorant's prior approval. Credentials stay in the
runner. Read-only helpers ask their owner; a managed Worker (`--worker-context`)
is refused before launch and asks its owner through `worker_ask` to run the
reviewed script, since its invocation ends before any outcome. Remote steps run from their owning
agent's tab on that host; no `machine` switch or remote attach/kill bridge.

**App-owned lifetime is intentional** (Herdra m8e30e9b0). Native `pane.split`
does not expose hc parent, name or `--rm`; caller ending alone does NOT kill
the runner. Do not nest `hc run` to emulate those settings. The runner is
labelled, not given a fabricated native name. Native `hc keep --off` disables
loss recovery; the reviewed command is never automatically rerun. Normal exit
closes its pane natively; the script summary still says “You can close this pane.”

The existing `bash scriptify-job.sh` sends one outcome to the ORIGINAL invoking
Pi's durable inbox, even when its work pane belongs to its parent. `CANCELLED`
means exit130 (No/Ctrl+C) or runner hangup/terminate (pane close/`hc kill`).
Other nonzero statuses are `FAILED`; plain exit1 is not cancellation.
Verify effect independently of exit0. Hard runner/host loss can prevent a
report: no observed result is never success.

The runner provides a `BASH_ENV` prelude that signals only the script's own
interactive `read` prompts. Non-bash scripts and prompts drawn by another program
that are not wrapped in `await_prompt` are not signalled; they rely on Herdra's
10-minute backstop.

## Naming: label and whois

One naming system (task-585, herdra task-81 design B). Every start path
(`dendra_start` helper and Worker, `manus_start`, `ceph_start`, `scriptify`)
takes `label`, 2-5 plain words for Algorant ("Cleaner alert cards"). Without one
Task-free Worker/manus starts require it; otherwise it falls back to the Task title or first line of the helper task (Scriptify: of the reason). It is stored on the primitive, as hc labels
`label=` and `kind=` (scout, researcher, reviewer, worker, manus, ceph,
scriptify); there is no registry. The hc name, and a Worker's or manus's
branch, is the label's slug (`cleaner-alert-cards`), `-2`, `-3`… when a live hc
terminal, any Worker's durable name or a branch of that repo already has it.
Labels never depend on a Task id; a Task id rides in the `task=` label. A Ceph
keeps its project as hc name (its route); its label defaults to
"<project> Ceph". Scriptify's app-created terminal is the other exception:
its readable native label names it at its address, with no fabricated hc name.
A Worker's label is also in its control record, so it names
the Worker between invocations.

`agent/scripts/whois.ts` resolves any id to `{label, kind, project, id}`, and
`agent/scripts/whois` is its CLI (`whois [--json] [--cwd DIR] <id>...`). A
terminal's name is its `label=`, else "Herdra" for the Pi named `herdra`, else
"<Project> Ceph" for a Pi in a space's `main` tab, else its hc name, else its
address. `hcAddress` (whois.ts) gives the inbox that name, so every message
carries `from.label`.

## Dispatch: dendra_start, manus_start, ceph_start

`dispatch.ts` registers the three start tools of the task-65 contract (Herdra
m63db715a) for owner Pis (not Workers or read-only profile children). Each one
checks every precondition before any side effect, launches once, checks the
launch and returns `{terminal, name, …}`. Nothing selects or focuses anything,
including a new project's space, which `space.new --focus false` creates without
switching; it does not wait, poll, retry or fall back. Model defaults come from
`model-roles.json`; every tool that starts a Pi also takes the same optional exact
`model` (`provider/id`) and `thinking` (task-851, `pi-agency/launch-model.ts`;
see [Per-launch model](#per-launch-model)). Scriptify runs no Pi model and takes neither. A later failure keeps what already exists (a created
checkout or space) and names it; nothing is removed automatically.

- Return route: the caller's hc name, or its live address when it is unnamed
  (no invented name). Children of `dendra_start` report to their native parent.
- `from: <msg id>` must be an open request/blocker addressed to the caller in
  this machine's inbox log; after a confirmed launch it is closed through the
  shared inbox close (`closeMessage`) with the note `dispatched to <label> (<name>)`. A failed close is reported, the
  launch stands.
- Cold read (task-755): after a confirmed Ceph `kickoff`, the launch starts one
  advisory read-only `scout` helper through the same `launchHelper` path a
  `dendra_start` helper uses. Its task holds `agent/skills/audit/cold-read.md`
  inline (not a path, so the helper never depends on which agent directory it
  loaded), then the kickoff verbatim and the repository root. It reports only three
  gaps — context only the conversation explains, references that do not resolve,
  and no clear definition of done — and never rewrites. The launch is never
  delayed, blocked or retried, a refused or failed cold read leaves the launch
  standing, and one line in the tool details and card says it started or why it
  did not. Task-backed, brief and helper launches skip it: a Task-free Worker or
  manus `brief` is cold-read by its caller before launch (below), never by the tool.
- `dendra_start {kind, task, label?}` for `scout`/`researcher`/`reviewer` runs
  `hc run --bg --rm --no-notify --json --name <slug> --cwd <cwd> --label label=<label>
  --label kind=<kind> -- child-exit pi <owner's -e set> --agency-profile <kind> -- "<task>"`
  and requires a live terminal with that name. The report arrives as before;
  an end without one arrives from `child-exit`. After every unrelated read-only
  precondition and before that launch it resolves the child's own role with the
  resolver the child will use — `subagent` for scout and researcher, `review`
  (opposite-company, with the pause, and this Pi's own current model as the author)
  for a reviewer — so a catalog, credential, Fast, pause or missing-author-model
  refusal happens before a terminal exists. A role whose selected set is blocked by
  quota alone asks Herdra's `herdra-cutover role` for a column with room first
  (`agent/extensions/pi-agency/herdra-role.ts`), and only then launches; the child
  re-resolves the committed map itself.
- `dendra_start {kind:"worker", taskId?, brief?, label?, worktree?, needsAlgorant?, prompt?, model?, thinking?}` is the one Worker start. Exactly taskId OR brief, label required Task-free. A Task-free Worker is small self-contained work; larger work gets a Task or manus. No fabricated Task, `change` shortcut or alternate launcher. Its ordinary `worker` role is resolved after the read-only dispatch preconditions and before the checkout, record and terminal, and a quota-only block of a role default is answered by Herdra's selector first; an explicit `model`/`thinking` is never cut over.
- Filing a Task meant for a Worker: set `effort` when filing (never guessed by the dispatcher). Medium or larger effort also needs at least one `relatedFiles` entry and a runnable `$ <command>` validation; `trivial` and `small` need only effort. `dendra_start {kind:"worker", taskId}` checks these before any checkout, record or terminal and refuses once, naming every missing field (with effort unset it lists effort plus the two conditional on medium or larger), so fix them all in one pass. A subtask is refused separately: a Worker owns the root Task.
- `manus_start {taskId?, brief?, label?, worktree?, needsAlgorant?, direction?, model?, thinking?}` resolves the unique app host whose native space ID matches the caller's `herdr.space` label and whose tab contains the caller terminal; when `herdr.tab` exists it must match too. This also supports existing local callers that have no `herdr.tab` label, while still requiring unique actual terminal membership. It checks the app space's native machine alias against the caller's permanent HC core id using that app host's `hc machine ls`; it discovers only the local app and currently connected peers. Missing app binaries are skipped; no membership, multiple memberships, or unresolved identity refuses before side effects. The HC launch, worktree, starter and inbox return route remain on the caller's core. With default worktree:true it creates the checkout through Worktrunk, `wt switch --create <branch> --base @ --no-cd`, so a manus branches from its starter's HEAD exactly as a Worker does, then writes a manus record (below) before launching, so a created checkout always has an owner. It resolves the `manus` role (its own entry, or the selected named set's `manus` cell) before any worktree or record and passes that exact `--model provider/model:thinking` to the child; there is no orchestrator or worker fallback, and a missing role or cell refuses before side effects. Its record's `model` states that selection (historical records may still say `pi-default`). Native `--rm --no-parent` under `child-exit` (its `starter=` hears an unreported end), optional task=, starter=, label= and needsAlgorant= labels. The child receives the unqualified native `herdr.space` id and uses the resolved host for its one app rename; it never merges or closes itself. A failed launch keeps the checkout and names the record, so the starter can finish or discard it. No focus/wait/poll.
- Task-free brief strings (a NEW Worker or manus launch) carry all nine headings, in this order: `Request`, `Sources`, `Rejected`, `Return`, then the existing `Outcome` / `Scope` / `Exclusions` / `Check` / `Done` (Markdown headings accepted); `requireLaunchBrief` in `agent/extensions/pi-agency/workers/contract.ts` refuses otherwise, before any side effect, printing its one copyable `BRIEF_SKELETON`. A section that is empty or only `<placeholders>` is missing. `Request` has two shapes, told apart by its first line: `> ` followed by nonblank quote text (relayed metadata may follow), or exactly `No direct quote:` with a nonblank reason, no quote lines, and then `Sources` must hold something other than `none`/`n/a`/a placeholder (inbox id, Task, path, URL, commit). Verbatim truth and Sources text are not checked. `Sources`, `Rejected` and `Return` are free text; `Rejected` is `none` only when true. Scope lists repo-relative files/directories, directories ending in `/`; Check uses runnable `$ ` lines plus manual observations. Saved, recovered and finished work, `taskId` starts and helper `task` keep the historical five-section reader (`briefContract`) and are never held to the new sections. The tool does no cold read: the caller runs one with an ordinary `dendra_start` scout on the draft before submitting (agency skill, *Cold-read a brief*) and addresses its findings. Managed context adds label, owner/return route, project/checkout and needsAlgorant. Git and originating inbox thread are the record, alongside existing Worker lifecycle/receipts.
- `ceph_start {project, folder, kickoff, label?, model?, thinking?}` requires `folder` to be its own Git
  checkout root with a Tandem workspace (projectify prepares both). It refuses
  when `hc ls` shows a live terminal named `<project>` or at `<project> / main`
  on this or a connected machine; unreachable machines are returned as
  `notChecked`. It reuses the local space for `folder` without switching
  (adding a missing `tandem` tab by adoption; a space that already has a
  `main` tab is a repair to clarify) or creates the new space with
  `space.new --tab tandem --focus false` without showing it, then starts `pi`
  named `<project>` (labels
  `label=<label or "<project> Ceph">`, `kind=ceph`) in it and renames its tab `main`.
  Only after every read-only precondition (folder, checkout root, Tandem workspace,
  duplicate terminals, app spaces) does it resolve the orchestrator role and, when
  quota alone blocks that set, ask `herdra-cutover role orchestrator` for the next
  column with room; it then launches with that exact `--model
  provider/model:thinking`, so the new Ceph skips the startup role hook, never refuses
  its kickoff, and starts on the committed choice. A blocked, stale or unusable
  outcome refuses before the space, tab or terminal is touched, and an invalid
  dispatch never changes the machine's role. The card shows the cutover and any
  partial outcome; a later failure says the cutover stays applied.

Raw `pi "<brief>"` launches have no hc first message: their start proof is the
live terminal with the requested name, and the real proof is the child's own
inbox report. Manus and Ceph launches forward the caller's explicit
`--no-extensions`/`-e` set exactly as Workers do. Each tool draws its pi-ui
card (`custom-tools/dispatch.ts`): one line when collapsed (`⇢ <kind> <name> ·
<terminal> · <where>`), the boxed fields when expanded, the boxed refusal on
error, through a load-time resolver so reloaded rows keep their cards.

### Per-launch model

One optional `model` (exact `provider/id`) and `thinking` on `dendra_start` (scout, researcher, reviewer, worker), `manus_start` and `ceph_start`. The resolver, its checks and the child contract are in the pi-agency README (*Per-launch model override*); in short:

- Omitted: the role/set default, byte for byte the earlier path (a helper still resolves its own role in the child).
- `model`: exact. Catalog, configured auth, provider policy and the machine's ordinary quota rule are checked before any worktree, record, space, tab or terminal exists; a Fable model also needs a fresh quota reading. Refused with "Nothing was started" otherwise. No set cutover, no substitute. `thinking` omitted inherits the role's level; an unsupported level refuses.
- `thinking` alone: the role default model is resolved first (a quota-only cutover may happen at launch), then locked with the level.
- Reviewer: an explicit model replaces opposite-company routing; paused or disabled review still refuses.
- The child gets `--model provider/id:thinking --agency-explicit-model provider/id:thinking` and keeps it: it verifies the exact model and level at startup or refuses every run, a helper does not re-resolve its role, and no pre-turn quota move or 429 switch applies. A Worker record stores `selection`; each continuation repeats the check on the saved pair and refuses rather than substituting.
- Every launch result and card shows `model · thinking · default|override` (and set/quota when a role default); `details.selection` carries it.
- The retired `fableResearcher` and `benchmarkModel` inputs and the `agency-fable` flag are gone. A saved benchmark Worker record still decodes and continues exactly as recorded.

## Pi reload and shared live inventory

A long-lived Pi no longer needs a person to type anything after a source change: it compares one
fingerprint of what it loads at its turn boundaries and reloads itself (below). `/pi-reload` remains
the fleet sweep for whoever merges shared resources, and the built-in `/reload` remains the forced,
manual reload.

`/pi-reload` sends typed control requests through the EXISTING inbox, never
through another Pi's composer or `hc keys`. Its consume result records delivery
without starting a target model turn. A typed control is consumed by its
receiver, never shown to the model, so it is delivered even while the target is
working: the target records it as a `pi-reload-pending` entry plus one card
naming the request and why it waits (`this Pi is working`, `waiting for queued
messages`). Every idle boundary retries the recorded request
(`agent_settled`, and the private apply mode itself), so a request that cannot
apply now is never dropped: it applies at the Pi's next idle boundary. A
dispatch that never ran is retried by the next boundary; there is no latch that
can strand a request. A request still unapplied 10 minutes after it was recorded
is answered with `not-applied` instead of staying pending, so it always leaves a
visible outcome. A request recorded in an earlier session is recorded as
deferred at `session_start` and applies at the next idle boundary (never a
reload from inside `session_start`). A self-addressed request travels the same
path as a peer's, with the same pending state and outcome.
Idle receivers dispatch `/pi-reload` with
the private argument `--internal-apply`; busy receivers persist the request and
dispatch from `agent_settled` with
`pi.sendUserMessage(..., {expandPromptTemplates:true})`. The argument is not in
argument completion and the command list keeps one entry.
The registered command alone calls `await ctx.reload(); return;`. The caller
reloads FIRST, only when its loaded revision differs from `~/.pi` HEAD: it writes
a hidden `pi-reload-sweep` session entry (no card of its own) and reloads; the new runtime consumes that
entry once at `session_start` (`reason: "reload"`, marked done by a
`pi-reload-sweep-done` entry) and runs the sweep itself, so the ack handling and
card are always the newest code, there is no early-ack race, and a change to this
very reload path works on the sweep that ships it. A caller already on HEAD
sweeps immediately. No timers, polling or keys. Honest limit: a Pi still running
older code (before this change) starts the old kind of sweep; the guarantee holds
from the first sweep started by a caller that has it.

Known limit: **an open dialog on the target closes when it reloads**; this was
observed on real `/settings` and accepted through Herdra m575081c0. Drafts must
survive. Native idle/done is NOT proof of an empty editor or no dialog. No
arguments, model change, package update (the one pull is below), core/app restart, polling,
watcher or shell/keying fallback. Busy callers/pending messages are refused;
current repository HEADs are skipped. Tracked modifications and untracked
files are informational "local changes present", never a reload gate. A durable
compact/expanded summary card (`reload-summary.ts`) counts `Reloaded 12/13 to
<rev>` and names every Pi the sweep did not reach with its reason, in one
`not reached:` list: `busy: applies at its own idle boundary` (the request was
delivered and the target applies it itself), `bootstrap` / `unreadable` /`offline`
skips, and the failed ones. A busy target is never folded into a count and never
counted as done; it is requested, and its acknowledgement updates the same card
when it arrives. A connected machine whose `~/.pi` HEAD differs from
the caller's is classified from history only (behind, ahead, diverged, or unknown):
one read-only `git rev-list`, run on that machine through `hc exec` only when just it
knows the caller's commit. Only a **strictly behind** machine is then fast-forwarded,
before any reload is requested there: `git -C ~/.pi pull --ff-only` through `hc exec`
(`pullBehind` in `live-pis.ts`), never forced, reset or stashed. The card says
`homelab-server: pulled 80476428 → 991b17b9`, or `homelab-server: not pulled (diverged | ahead |
unknown history | pull failed: <git's message>)` and that machine's Pis reload their
own checkout. Peers on a machine with its own HEAD are grouped as
`<machine> on its own checkout (<rev>) n/m`. Boilerplate (HEAD marker is not byte
attestation, no keys or polling, local changes, dialog limit) is expanded-only.

`session_start` writes the repository HEAD observed at load to native
`pi.resources` (unknown only if unidentifiable), plus `pi.pgid` (its process
group) and `pi.session` (its session file), clearing them at shutdown.

**A Pi that lost its terminal is never reloaded** (task-632). A Pi stopped and then
continued without `fg` keeps running as a background job of its shell: the pty is
`-tostop`, so it still renders and runs inbox turns, and hc keeps reporting it
idle/done, but its next tty read (a key, or the replies to the colour query every
reload sends) stops its whole group with SIGTTIN, and from then on it consumes
nothing. The sweep compares `pi.pgid` with hc's foreground (`piBackground` in
`core.ts`): such a Pi, or one already stopped, gets a FAILED row `stopped or a
background job (terminal foreground: zsh)` with `restart: pi --session <file>`
and no request. A target that finds its own group (`/proc/self/stat`) is not
its tty's foreground answers `not-foreground` instead of reloading, and
`agent_send` reports such a recipient as `background`: it waits until restarted.
Local changes never suppress that HEAD marker. This is not byte attestation;
HEAD-current does not claim that local resource bytes are unchanged.
After a requested reload, the new runtime verifies the expected revision and
sends ONE typed `result` (`control.type` `pi-reload-ack`, `reply_to` the request)
through the existing inbox to the caller. The caller's inbox transform records
it in a hidden `pi-reload-ack` session entry and consumes a success (`verified`,
`current`) with `return null`: no caller turn, no conversation entry, whether or
not it matches a sweep on this caller. A target answers every request recorded
while the private apply mode runs (a second queued request on an idle Pi), and a
request whose revision HEAD has since moved past is `current` when the target
already runs HEAD. A failure (`not-verified`, `not-reloaded`, `not-applied`,
`not-foreground`,
a request that could not be sent) is recorded in the card; when every request of
the NEWEST sweep is answered and any failed, ONE ordinary `pi-reload-failure` message
repeats the card's own compact line (`Reloaded 5/6 to <rev>; FAILED: <Pi>: <why>`, so the model need not see the card; rendered as one red line, the per-Pi rows when expanded) (once per sweep, `pi-reload-notified`
entry; an unanswered target keeps the sweep unsettled, so no message; an older,
superseded sweep settles silently). A failure
matching no sweep card is delivered as the ordinary result it is. The sweep
card reads the recorded acknowledgements when it renders, so a late (busy)
target updates the SAME card (appending the hidden ack entry repaints the TUI;
observed, with no explicit repaint call). A
pending target stays pending until its acknowledgement arrives (no polling or
timers); the card names it under `not reached` with `busy: applies at its own
idle boundary` meanwhile. Accepted input alone is never proof of reload. The caller's own reload
is never an acknowledgement sent to itself.
`pi.reload=1` advertises an actually loaded receiver, not readiness. First
installation: EACH old-loaded participating Pi needs an ordinary built-in
`/reload` at its actual idle prompt; one caller bootstrap cannot upgrade an
absent target receiver. Missing receivers are reported, never blindly keyed.
Native children/Workers are reported unsupported and never requested: their
owner controls their job lifetime. Any target can exit before acknowledging;
a requested result is never counted as verified. Rerun is explicit, not a watcher.

### Self-reload at a turn boundary (one fingerprint, three trigger points)

One fingerprint and one mechanism, reached from three places in a Pi's own lifecycle. `fingerprint.ts`
hashes the sources this Pi actually loads by path, mtime and size, never by reading a source's contents (the one file it parses is the project's `.pi/settings.json`, for its `extensions` field): the agent
dir's `extensions`, `skills`, `prompts` and `themes` (under `PI_CODING_AGENT_DIR`, else `~/.pi/agent`)
plus `settings.json`, `config-manifest.json`, `model-roles.json`, `models.json` and `keybindings.json`,
and the current project's `.pi` `extensions`, `skills`, `prompts` and `themes` plus `settings.json`, `AGENTS.md`,
`SYSTEM.md` and `APPEND_SYSTEM.md`, and every local path in that project `settings.json`'s `extensions`
(resolved as Pi does: relative to the project `.pi`, `~` and absolute allowed, `+path` included, `-`/`!`/`builtin:`
entries skipped; a directory is walked without `node_modules` or `.git`, a glob stamps the directory it starts in),
so an extension kept outside `.pi/` still triggers the reload. Local `packages` and user-settings `extensions` paths are not followed. The project half is what `/pi-reload` never covered: a project's
own extension, or a change outside `~/.pi`'s history. `session_start` records the stamp once
(about 1-2 ms and no child process, no timer, no watcher for ~220 entries; re-measured 1.65-2.17 ms
per check on a real Pi); all three triggers compare against it and never write it back unless a reload lands.

- **Before an inbox-delivered turn** (the inbox's own per-message delivery decision: idle, nothing
  queued or pending, not a typed control). A message that starts the next turn is delivered as a custom
  message, which emits no `input` event, so a changed stamp keeps that message exactly where it is — the
  file is neither unlinked, nor delivered, nor recorded as delivered — and dispatches the same
  `/pi-reload --internal-self`. The new runtime's own `session_start` inbox scan then delivers that one
  message as its turn: no duplicate, no second replay, nothing marked consumed first. Holding happens
  only where a rescan is certain; a Pi that cannot reload at all (a background job of its shell) and an
  attempt that never landed deliver on the loaded code instead, and a self-reload refused at that
  moment releases the kept message with `inboxGate.rescan()`. A steer into a running turn is never held.
- **Turn start** (`input`, before skill and template expansion, from a person, idle, nothing queued or
  pending). A changed stamp appends a hidden `pi-self-reload` entry holding that prompt, answers
  `handled` so no turn starts on stale code, and dispatches `/pi-reload --internal-self`. The reload's
  new runtime records the new stamp, says it once, and hands the prompt back with
  `pi.sendUserMessage(..., {expandPromptTemplates: true})`: the session then holds exactly one user
  message for it and the turn runs the new code.
- **Idle boundary** (`agent_settled`, between turns). A Pi whose turns arrive as inbox messages — a
  custom message emits no `input` event — checks the same stamp after the turn and reloads there. This
  is the same boundary a requested `/pi-reload` already waits for, and never inside a turn: a long
  turn shows no `pi-self-reload` entry until it ends.

One self-reload per turn, never mid-turn or mid-reply, never with a handoff or message pending, and
never a second time for the same stamp. The flag that guards a dispatch is the id of the entry that
dispatch sent, and a settled boundary clears it: an entry still open there has no dispatch in flight,
so it is closed as abandoned and its recorded prompt rides into the fresh attempt (or is handed back to
run on the loaded code when there is nothing to reload). That keeps a failed or lost dispatch from
latching the trigger — earlier silent stalls ran every later turn on stale code until a restart — and
it drops nothing: a prompt held by an abandoned attempt, and a message kept for one, each arrive
exactly once. Attempts for one source change are capped at three; after that all three triggers stay gated
for that fingerprint, the runtime says so once, and later turns run on the loaded code with nothing held. It says it once in the Pi's own labels: `pi.fingerprint=<16>`
records what this runtime loaded, and the turn that reloaded carries `pi.reloaded=<fp8>` and
`pi.say=reloaded to <fp8>`, cleared when that turn ends (the `pi-herdr:self-reload` event, consumed by
`turn-label.ts`). If it cannot reload at that moment — the Pi started working, queued messages are
waiting, or it is a background job whose tty replies would stop it — the turn runs on the code that is
loaded and the label is `pi.reloaded=pending` / `pi.say=reload pending: <why>`; the prompt is never
dropped. A reload that never landed (a restart instead) is not replayed later: `session_start` says
so once and keeps the entry's text.

Limits, stated plainly: the stamp is mtime and size, so a same-size edit inside one mtime tick is
missed until the next real change; an open dialog on that Pi still closes when it reloads; and only a
long-lived owner Pi (Herdra, a Ceph, a manus) does this at all — a child or Worker stays lifecycle-owned
by its starter and keeps `/pi-reload` and the built-in `/reload`. The fingerprint covers the sources Pi
loads, not the code a project's own runtime reads itself.

### Typed model request and grouped cutover receipts

Same endpoints, same inbox interception and same idle/`agent_settled` dispatch as reload (long-lived
tui owners only). Control `{type:"pi-model", model:"provider/id", thinking, fast, operation}`
(canonical refs as in `model-roles.json`; `modelControlError`/`operationError` in
`inbox/envelope.ts` validate on both sides) is consumed before note capture: no target model turn and
no composer input, so drafts survive. `operation` is the caller's explicit identity plus its complete
planned target list, each target carrying the exact choice requested of it
(`{id:"cut-<8hex>", targets:[{core,terminal,label,requested:{model,thinking,fast}}], completion}`); a
group is never inferred from timing or held only in memory. At idle (from the inbox transform) or
`agent_settled` the receiver itself calls `pi.setModel()` and `pi.setThinkingLevel()` and dispatches
the existing `/fast on|off` command (no new command; the Fast owner is required, else the request
fails); when that owner publishes `pi-openai:fast-state` it sends ONE typed `result` — control
`{type:"pi-model-ack", request, operation, target, outcome, actual, problems}` (reply_to the request)
— with the model, thinking and Fast it actually runs afterwards, or its failure. `actual` is the
observed end state even for a failed or clamped attempt (null only where Pi reported no state);
requested and actual are never folded together. The first line stays inside the 160-character
headline limit. The caller confirms a target only when the observed model, thinking AND Fast all equal
the planned request; Fast eligibility alone is not equality.

Protocol gates, all before any model change: an unsupported endpoint, an invalid operation, invalid
model/thinking/Fast fields (checked for every shape, the ungrouped remote form included), a terminal
that is not a planned target, or a choice that differs from that target's planned request is refused
with an ORDINARY failed `result` (reply_to, no typed control) — never invented group metadata, and
never a downgrade from a grouped request. A request with NO operation is the preserved ungrouped
form and is accepted only when its envelope originates on another core (a genuine remote caller); a
no-operation request that resolves to the receiving core is refused with the same ordinary failure.
Malformed choices on a valid operation are answered with a typed failed ack. A grouped request also
requires the target to advertise both `pi.model-control=1` and `pi.cutover=1`; the ungrouped form
requires only `pi.model-control=1`, matching the old remote API.

Caller side, standalone Bun (no Pi runtime), no fake context:
`import { openCutover, requestModel, recordCutoverSendFailure } from "agent/scripts/live-pis.ts"`.
`openCutover(targets, {completion?: "silent"|"requested"})` reads the caller and EVERY planned target
from hc and refuses (throws, naming the cause) unless each is live, foreground, a long-lived Pi owner,
and advertises both `pi.model-control=1` and `pi.cutover=1`; nothing is queued first, so a cutover
aborts before its settings write. An empty plan is a map-only change and returns `undefined`.
Otherwise it drops one typed `pi-model-operation` notice into the caller Pi's own existing inbox, whose
transform records the card in its own session: no session file is appended externally and there is no
second store. A notice is the producer's own self-notice, so the caller records it only when the
envelope's `from` is its own core and terminal; any other origin is rejected passively for inspection. `requestModel(target, {model,thinking,fast}, operation?)` queues each planned request; the
third argument is optional so the old two-argument ungrouped form still serves a REMOTE address (a
route that resolves to this core is local and needs a group), and it never turns a failed group into an
ungrouped request. Targets are matched by resolved core+terminal, not by route-string equality, so a
machine-qualified local route is still local. `recordCutoverSendFailure(operation, target, reason)`
records a target that could not be queued as its durable failed outcome (request null). Every send event is journaled BEFORE transport, so an
acknowledgement that arrives immediately can bind and close it; a transport failure keeps that record
with the existing `fail` event. The notice is a one-way result, not an unanswered request, so it never
leaves an owed inbox item; each target request stays a `request` closed by its `reply_to` acknowledgement.
A later validated target acknowledgement supersedes a provisional local send-failure row.

The caller consumes typed acknowledgements before any model turn. Each ack is bound to its envelope
origin, to a request this caller actually sent (journal `send` whose `from` equals this caller's own
core+terminal, addressed to the target, `reply_to` equal to the request id, and the full echoed
operation and planned choices equal to the outbound control) and to the plan; duplicates and replays are dropped, order never changes counts, and a late ack updates
the same card. The card is one `registerEntryRenderer` entry (`pi-model-cutover`) rendered at display
time: `Model cutover <id> · N targets`, `x confirmed · y pending · z failed`, the `FAILED:` and
`pending:` names, and expanded per-target proof with requested vs actual, request id and reason. Every
failed ack appends the card immediately; the FIRST failure of an operation sends one ordinary alert,
and every later acknowledgement only updates the card (no newest-operation suppression). Settlement
sends nothing by default; with `completion:"requested"` it sends at most one ordinary settled message
when every planned target is acknowledged, independent of the alert. Misaddressed successes are
consumed silently and recorded as rejected; an unmatched real failure is delivered once as the result
it is. `pi.cutover=1` advertises the loaded consumer (cleared at shutdown; `LivePi.cutoverCapable`).
The change is recorded in the target's session and published as `pi.model`; defaults and settings are
untouched. Fast is session-local and resets to on at the next `session_start` (including `/reload`).
Needs the updated resources loaded on the target (one ordinary `/reload` to install, as for reload).

Shared read-only discovery: `agent/scripts/live-pis [--json]`, or import
`livePis(): Promise<LivePiInventory>` / `resourceRevision(root?)` from
`agent/scripts/live-pis.ts`. Native core/machine/terminal APIs plus whois's
`terminalWho` supply labels/roles, exact routes, model/status, loaded marker,
per-machine `~/.pi` target HEAD/informational local-change state and errors.
The existing `resourcesDirty` boolean reports repository tracked/untracked
changes only; neither the helper nor reload predicates use it as a refusal. Missing markers are
unknown. JSON is returned even on partial inspection; the CLI exits 1 if a
machine/Pi cannot be inspected. See [the design boundary](../../../plan/safe-pi-reload.md)
for schema details, exact idle-versus-settled proof evidence and limitations.

## Native Workers (M3)

Task-backed and Task-free Workers run as native HC children of their owner Pi. Tandem stays
the Task/ownership authority, Worktrunk the checkout/merge/removal authority, and
the existing handoff/receipt store (`$XDG_STATE_HOME/pi/worker-handoffs`,
`worker-integration-outcomes`) the workflow record. Each datum has one writer:

- `handoff-hc-*.json` (version 8) is an owner **control** record, written only
  by the owning Pi: Task, owner `{core, terminal}` and session, captured
  checkout/model/assignment, plan policy and approval, the exact direction, the
  owner's launch observation, owner state (pending/failed/paused/discarding/
  discarded), handoff-read, rework and discard stamps. It names the Worker
  invocation it directs by `invocationId` and never holds what the Worker
  produced (control writes reject report/question/handoff/session fields).
- A **manus** writes the same record with `kind: "manus"` (no separate store or
  prefix). It is just as complete, so every reader — including a Pi still
  running the previous release — validates it instead of failing the list: it
  carries its label, Task plus captured `assignment` (or its brief), needsAlgorant,
  starter `{core, terminal}`, the Pi session it was launched with, base HEAD and
  the captured integration, with `planRequired: false` and `model` stating the
  exact `provider/model:thinking` its own `manus` role resolved. A historical
  record written before that change may still say `pi-default`; it stays a
  valid record (no migration, and finish/discard never re-resolve a model).
  The Worker-only delivery fields it does not have (direction, plan approval,
  rework stamps) are refused if present. Finish and discard read it like a
  Worker's and record the same integration receipt.
- The writer validates before writing: an incomplete record (no
  `childSessionId`, `model` or `planRequired`) is refused at write time with a
  clear message and nothing is stored, so no reader is poisoned later. A
  unreadable or invalid file already in the store is skipped by the list with a
  stderr warning naming the file, and every tool keeps working with the healthy
  records (task-680: one bad file must never take the store down as a whole).
- `invocation-hc-*.started.json` is the Worker's start acknowledgement and
  `invocation-hc-*.json` its one typed handoff (question, report or failure,
  with its real terminal and session). The Worker creates each once
  (exclusive link); nothing rewrites them.

Receipts stay version 2. No Herdr pane/workspace fields, no status mirror.
Files left by the retired legacy Worker runtime are not read.

- `dendra_start {kind: "worker"}` (the native Worker start) keeps the Task-backed eligibility gate (root Task, effort,
  validations/relatedFiles, plan-first, 12k assignment limit) and refuses a second
  active Worker for a linked Task. Task-free work has no Task gate. With default worktree:true it creates the checkout through Worktrunk's own
  creation lifecycle, `wt switch --create <branch> --base @ --no-cd` (no
  `--no-hooks`/`--yes`): Worktrunk refuses unapproved project hooks before it
  creates anything, blocks on pre-switch/pre-start, and dispatches
  post-start/post-switch in the background, so hooks run exactly once and
  pre-start finishes before Pi starts. A lifecycle failure after creation keeps
  the checkout for inspection. It writes the pending record, claims the Task once for the
  stable native Worker name, then runs
  `hc run --bg --rm --no-notify --outlive-parent --name <worker> --cwd <checkout>
  --label pi.worker.invocation=<id> --label kind=worker --label task=<project>:<taskId>
  --label label=<label> -- child-exit pi <owner's -e set> --session-id <id>
  --model <worker role> --worker-context -- <prompt>`. A failed `hc run` is
  resolved by that atomic label; it is never retried.
- The Worker captures its invocation from its own label (checked against name,
  session ID, checkout and core) once, when a run starts, and uses that capture
  until the run settles; a later label or owner change never re-binds it.
  `worker_report` takes a short form for trivial/small-effort Tasks (status,
  summary, files, evidence; version, taskId and empty validation/blockers/risks
  are filled in) and requires every field for medium and larger Tasks; the
  brief carries the matching guidance. The stored report keeps one shape.
  `worker_report`/`worker_ask` publish the invocation's handoff and end it; at
  settlement a run that published nothing publishes its failure (the real
  diagnostic, including plain text without a report), one notice goes to the
  inbox of whichever owner control currently holds the invocation, and the
  invocation closes unless natively kept. The owner derives the delivery state
  (question/ready/delivered/failed/paused/...) from its control record, the
  handoff and the native terminal. The pi-herdr child `report` path is off for
  Workers. A vanished owner cannot receive the notice; the handoff remains.
- `worker_feedback`/`worker_answer`/`worker_resume` open a successor delivery and
  start a NEW invocation with the SAME `--session-id`, checkout and captured
  model; no checkout or creation hook reruns. A working invocation receives
  in-flight feedback with `hc send --if working`. An explicitly kept settled
  invocation is relabelled to the new invocation and continued in place; an
  unkept live one that is still starting/closing is refused. Plan approval
  (a plan handoff needs `approve:true` again), question IDs, post-ready
  rework-once receipts and Tandem block/resume are unchanged. Each delivery
  records its exact direction (start prompt, feedback, approval or answer) and
  the delivery whose typed handoff it answers; it reached the Worker exactly
  when that invocation acknowledged its start. A refused send/launch fails the delivery, an
  unconfirmed one stays pending; either way nothing is retried, `worker_handoff`
  shows the direction with the prior handoff, `worker_feedback`/`worker_answer`
  refuse, and `worker_resume` delivers exactly that direction (only a Worker that
  already received its direction gets the generic continuation). Because owner
  and Worker never write the same file, neither can drop the other's data.
- `worker_recover` adopts a Worker into a new owner session/terminal (owner Pi
  restart) without continuing it: a successor control record for the SAME
  invocation, carrying only owner data, with no relabel, so a running
  invocation's late handoff and notice reach the new owner. `worker_status`
  shows its terminal, runtime and `report · delivery` state; `worker_pause`
  records the Tandem block, marks its control paused, interrupts and confirms
  it stopped working (a handoff published first still wins).
- `worker_recover` also adopts a **manus** whose starter terminal a restart
  replaced, and `worker_finish`/`worker_discard` run that same adoption in place
  (inside their lifecycle guard, then continue with every existing gate; no prior
  `worker_recover` call is needed). A Worker is never adopted implicitly, and
  when the proof refuses they stop with no change. It reads only until
  every proof holds, else refuses with no change: the old starter terminal has no
  hc record; the record's own child terminal is live and is this manus (recorded
  address, name, `kind=manus`, `--session-id` equal to the record's, Task/label);
  its `starter=` label names nothing or this owner; its `herdr.space` label is
  this owner's space, where the Herdr app lists the manus and this owner is the
  sole terminal of the one tab named `main`; this owner's checkout is the
  manus's project. Then it creates one successor control record for the same
  invocation (id `<previous>-recovered`, so a racing second owner fails on the
  exclusive create). Nothing is claimed, launched, merged or removed, the `starter=`
  label is not rewritten (`inbox exited` finds a manus by its recorded child
  terminal and control-record chain, so a finish by the new owner is still seen as
  handled), and an in-flight manus's brief still names the old route.
  Receipts of the former owner stay valid for this child's chain. A manus whose
  terminal is gone has no such proof and stays with its recorded starter.
- A ready `worker_report` runs the Task's runnable validations once in the
  Worker checkout, records their exit codes against the reported HEAD in the
  immutable report (`checks`; a failure is recorded, not hidden) and delivers
  the report to Tandem (`accord deliver`) only when Task-backed. Task-free runs baseline diff-check plus runnable Check/project-rule commands instead of Task validations. Its owner notice carries the report,
  the diffstat and a short diff (at most 120 lines / 8000 characters, with a
  `[diff cut: …]` marker naming the full `git diff` command), so the owner can
  review and call `worker_finish` without another read.
- Auto-finish always refuses needsAlgorant:true; the owner routes that judgement to Algorant before manual finish. Task-free Workers are small by definition, using declared Scope instead of effort/relatedFiles. Auto-finish (Algorant, herdra task-68): the owner Pi's inbox reads its own
  Worker's ready notice before delivery. A small (or trivial) Task without
  plan-first and not tagged `review` (Algorant must see or judge it), whose report has no blockers, whose recorded checks (at least
  one) all passed at the current HEAD, whose diff stays inside the Task's
  `relatedFiles` (an entry ending in `/` covers a folder) and whose target
  checkout is clean, is finished there by the same `worker_finish` path
  without an owner call; the delivered notice names the merge range and the
  `git revert` command. Otherwise the review notice is delivered with
  `Auto-finish not applied: <reason>` and nothing is merged.
- `worker_finish` and `worker_discard` keep the merge-once and discard receipts:
  checks that passed at worker_report on the same HEAD are reused (any other
  HEAD or a recorded failure reruns them), `wt merge --no-remove` once, one
  Tandem write (`tandem complete --note` naming the merge) accepts the already
  delivered outcome,
  then only the captured terminal is ended and only the captured checkout is
  removed with foreground `wt remove`; Worktrunk refuses dirty source checkouts.
  Before each attempt discard revalidates the captured branch-to-checkout mapping.
  The receipt accepts completion only when Worktrunk reports
  `branch_outcome: deleted`.
  A retry resumes unfinished steps only.
  Task completion, release and removal stamp their intent first; a retry after
  a lost marker accepts the step only from that intent plus observed Tandem
  (archived `completed` for this Worker / released with a higher discard count)
  or Git state (checkout unregistered and gone), never from absence alone. One
  owner's lifecycle tools for the same Worker run one at a time.
- The merge itself is serialized per repository across every owner Pi on the
  machine (`integrateSource`, `pi-agency/workers/shared.ts`): `flock(1)` runs one
  POSIX script that re-verifies the checked source HEAD and a clean source,
  samples the target tip, runs `wt merge --no-remove`, then samples the real
  source and target tips, so `mergeRange` and `revert` stay exact. The lock lives
  on a descriptor that script, wt, git and hooks inherit, so it cannot drop while
  any of them can still mutate, even if the owner Pi dies. No polling or service.
  Abort is honoured only before the call spawns; once queued or running the merge
  settles normally. An unreadable tip after a successful merge is a distinct
  error (no receipt; do not retry the merge blindly). Not covered: other Git
  writers into the target, other machines, `worktree:false` and removal.
- Both tools also take a **manus** record. Its inbox delivery is the handoff, so
  the Worker-only gates are skipped: no typed report, no invocation-id match, no
  Worker scope/assignee equality, and Tandem acceptance only when the record
  carries a Task (delivered from the integration itself, with the changed files;
  Task-free stays git + inbox). CrashSummary applies only to a Worker. The
  worktree half is the same code: validate the captured checkout, refuse a dirty
  source, `wt merge --no-remove`, write the receipt, close the terminal with `hc
  kill` then `hc rm` (the Herdr tab follows its terminal; pi never calls an app
  tab command), foreground `wt remove`; discard force-removes with `--force
  --force-delete`. A live manus whose terminal is working is refused until it
  delivers. A manus belongs to the starter's core and terminal rather than one
  Pi session, so a starter that resumes a new session still finishes it, while
  any other Pi is refused by name. A Task-backed finish runs the Task's runnable
  validations at the manus HEAD and a failing check blocks the merge; Task-free
  runs the baseline diff-check plus its Check lines.
- Explicit worktree:false refuses a second active worktree-less Worker on the same checkout. Source and target are that checkout, launch HEAD is the diff base. Finish accepts committed work there without merging and closes only its child; finish/discard retain shared checkout/branch and uncommitted work. No lock or queue. The shared accepted range covers commits since dispatch; owners coordinate other actors there.
- Task-free report/continuation/recovery/pause/finish/discard never writes Tandem. needsAlgorant and originating thread survive recovery. worker_status/handoff/recover/resume accept an unambiguous label or hc name; recovery taskId is optional and must match when supplied. Receipts retain label, optional Task, originating thread, accepted git range and revert. Uncommitted work cannot be ready: it is preserved and reported needs-input.

Every native Worker tool (owner and Worker side) draws the pi-ui Worker card,
also through a load-time renderer resolver, so rows rebuilt by `/reload` or a
resumed session before `session_start` registers the tools stay boxed. Native
cards show the actual terminal and its runtime, or "no invocation", never a
Herdr workspace. The native Worker brief says it is the last delegation level:
it starts no Subagents, Reviewers, Workers or other agents and asks its owner
with `worker_ask` instead.

Workers inherit the owner's explicit `--no-extensions`/`-e` selection so owner
and Worker run one protocol version. `worker_feedback` routes in-flight
direction; `worker_pause` interrupts.

## Migration boundary

Inbox (including `machine/terminal` routes), idle-compaction, native read-only
profiles, native Workers and Scriptify work-tab splits are enabled under HC, the single
current path. A Pi outside HC registers nothing native. The legacy Herdr
integration (pi-herdr, pane-backed Subagents/Workers, Herdra widget, naming and
lead hooks, SSH pane routing) was removed in task-551 and lives only in Git
history.

The name `pi-herdr` was reused on 2026-11-10 for this extension, which was called
`pi-hc` until then: `hc` is herdr-core, and naming the extension after the CLI it
drives was the confusing half. Commits, Tandem records and plan documents from
before that date that say `pi-herdr` mean the retired pane integration above, and
anything that says `pi-hc` means this extension.

Shared model selection remains registered by
pi-agency. Helpers keep HC's default parent lifetime; Workers use `--outlive-parent`
(see `plan/hc-parent-lifetime.md`). Tandem and Worktrunk remain the policy, Task
and checkout authorities.
