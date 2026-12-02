# Historical Antigravity implementation notes

> Archived evidence for the removed provider implementation. The implementation, registration, quota/statusline integration, and active model-role policy have been removed; the present-tense descriptions below document the former behavior, not current functionality. No auth or local provider data is included here.

Pi registers the provider `google-antigravity` ("Google Antigravity") with API id `antigravity-acp` and the placeholder base URL `antigravity://agy-acp`, which nothing fetches: a custom stream function owns the whole transport (`index.ts`, `identity.ts`). The model picker lists the Gemini families Neon, Hydrogen and Carbon plus the Orchestrator variants, and every Pi stream call runs one turn through the official `agy acp` server (`index.ts`, `acp.ts`).

## Sign-in belongs to agy

Pi holds no Google credential. agy performs the Google sign-in in its own store, and Pi never reads that store, reads no keyring and calls no Google endpoint. The only value Pi stores for this provider in `agent/auth.json` is `agy-owns-auth` (`AGY_OWNS_AUTH` in `agy.ts`), a non-secret local marker that is never sent anywhere; `stream.ts` rejects any other value and tells the user to run `/login google-antigravity`.

`/login google-antigravity` only confirms that agy itself is signed in: `login()` runs `agy models` (60s bound) and succeeds when it exits 0 and prints a `gemini-` model (`agy.ts`). It adds no second account and grants nothing. `refreshToken()` re-confirms the same marker rather than renewing a token, and the marker's expiry (8.6e15) is effectively never.

## Pi's system prompt goes in the one append slot

agy builds its own harness prompt in-process and ACP 1.5.21 can only extend it: `initialize` advertises `_meta.antigravity.systemPrompt.append` alone, the binary rejects anything else (`missing 'append' key`), and there is no replace field. Its custom agent definition does expose `excludeDefaultComponents: true`, which opts out of agy's default prompt sections and built-in tools while preserving post-invocation hooks. This is the mechanism used by oh-my-pi's Antigravity provider (`packages/ai/src/providers/antigravity-cli/agent.md` line 7), and this provider sets the same flag in `writeSessionAgent` (`agy.ts`). The exact sections omitted were not isolated one by one; the flag's documented effect is default sections and built-in tools. The Pi bridge remains separately configured through `mcpServers` and `tools: { eager: true }`.

`host.ts` sends Pi's whole system prompt to the append slot at `session/new` (`#sessionAppendix`), followed by the session's tool list and any full descriptions agy will not take in the declarations. Pi's system prompt is part of the host's session identity: if it changes, `turn()` resets that agy session and re-creates it with the updated prompt rather than leaving old instructions in a live conversation. The append marker was confirmed by an ACP run: the model ended with `SYSTEM-APPEND-TEST` as requested by the appended instruction. With `excludeDefaultComponents` set, a second ACP run ended with `EXCLUDE-TEST` from its appended instruction. agy's own remaining generic instructions cannot be replaced via ACP; the exclude flag removes default sections, not the whole harness.

## Tools: one loopback bridge, Pi executes everything

agy's own file, shell and web tools are off, and every tool call is Pi's:

- `ToolBridge` (`bridge.ts`) is a loopback MCP server (streamable HTTP with JSON answers) on `127.0.0.1:<ephemeral>/mcp`. Every request must carry the random `x-pi-bridge-token`; it serves `server/discover`, `initialize`, `ping`, `tools/list` and `tools/call`, and a `tools/call` stays open until Pi has run the tool.
- Each agy process gets its own agent definition, `<agy home>/config/agents/pi-tools-<pid>-<id>/agent.md` (`writeSessionAgent` in `agy.ts`): `tools: []` switches agy's built-in tools off, and its `mcpServers` entry names the bridge with every Pi tool marked `eager`, which is what makes agy offer them as direct tool declarations. `session/new` connects the same server by URL and token header (`acp.ts`). The definition is removed when the host resets.
- agy names the bridged tools `mcp_pi_<tool>` (`MCP_TOOL_PREFIX` in `identity.ts`); `host.ts` ignores any other `tool_call` update and strips the prefix. agy still offers its MCP resource helpers (`list_resources`, `read_resource`) and its planning tool `manage_task`; none of them touches files or runs commands.
- agy asks permission for each bridged call with a string or numeric JSON-RPC id; `acp.ts` answers both, choosing `allow_once` (`#onPermission` in `host.ts`).

### Tool descriptions stay inside agy's budget

agy keeps a bridged tool declaration only while the session's tool descriptions fit its own budget, and it drops an oversized one before the model ever sees it. codemode's description is about 24 KB because it embeds every nested tool declaration, and on `gemini-4-neon` every other Pi tool arrived with `mcp_pi_codemode` missing, so memory, the web tools, notes and `x_bookmarks` were unreachable.

Measured against agy 1.5.21 with synthetic bridge tools: a 12 KB description arrived, a 16 KB one arrived while the session's descriptions stayed small and was dropped when they did not, and the 24.7 KB codemode was dropped with a session total of about 35 KB; every other Pi tool description is under 2 KB. So the limit is a session-wide budget rather than a per-name rule.

`BRIDGE_DESCRIPTION_LIMIT` (4,000 bytes) in `host.ts` keeps every declaration small: `bridgedDescription` cuts a longer description on a character boundary and says where the full text is, and `#toolsDescription` carries each oversized tool's full description into the ACP `_meta.antigravity.systemPrompt.append` at `session/new` (`fullDescriptionBlocks`), so the catalog still reaches the model.

## AI Credits stay off

agy runs Pi's sessions with its own home, `--gemini-dir ~/.pi/agent/antigravity/gemini` (`agyHome` in `agy.ts`, `acp.ts`). Before every agy start `ensureAgyHome()` writes `antigravity-cli/settings.json` there with `{"useG1Credits": false}` (`AGY_SETTINGS`). agy's ACP boot reads exactly that file: its log says `Failed to load CLI settings, using defaults: …settings.json: no such file` when it is missing and reports a JSON error when it is malformed. `useG1Credits` is the field agy's own settings use (`json:"useG1Credits"`). The sign-in is unaffected: agy still reads its keyring.

## Models and thinking levels

`discoverModels()` reads `agy models`, one `id<TAB>name` per line (`models.ts`). Only the Gemini families in `GEMINI_FAMILIES` (`identity.ts`) are kept; each per-effort id such as `gemini-4-neon-high` is collapsed into its family model and becomes a Pi thinking level through `thinkingLevelMap` (`models.ts`, `effortFor` in `host.ts`). agy's effort values are `low`, `medium`, `high` and `xhigh` (`THINKING_LEVELS`), Pi's `minimal` maps to `low`, and anything else is no effort. The level is applied with `session/set_config_option` `thought_level` only when agy advertises that value for the selected model (`host.ts`, `#configure`). Families without advertised efforts get no reasoning and a null thinking map, and Orchestrator entries (`gemini-pro-orchestrator*`) are separate models, not effort variants.

The Claude/GPT pool is left out of the picker entirely: only `GEMINI_FAMILIES` and the Orchestrator ids are recognised (`identity.ts`, `models.ts`). Every model reports a 1,048,576-token context window, 65,536 max output tokens, text and image input, and zero cost; real usage is taken from agy's own `session/prompt` result (`host.ts`, `usageFrom`). Pi's startup waits for `agy models` (about a second; skipped with `--offline`). If it fails, the provider registers no models (or keeps the last list from the same Pi process) and shows one warning naming agy's error; there is no bundled list (`models.ts`, `index.ts`).

## Quota

Quota is agy's own status line, the same one its CLI shows; Pi never reads a Google credential or calls Google for it (`quota/index.ts`).

- `quota/refresh.ts` starts one idle interactive `agy` under `script` (a controlling PTY) and `timeout` (6s, 1s kill grace) in a temporary directory with a generated `settings.json` whose `statusLine.command` runs `quota/statusline.mjs --refresh`.
- `statusline.mjs` reads that command's stdin, publishes through the generic quota service as namespace `google-antigravity` and label `Google Antigravity`, and asks for the shared model footer with the prefix `gemini-`. It prints only window summaries; parser errors and the private payload are never printed, logged or cached.
- `quota/parse.ts` accepts only `product: "antigravity"`, a known non-authenticating, non-error `agent_state`, and the documented `gemini-5h` (`5h`) and `gemini-weekly` (`Week`) buckets with a `remaining_fraction` in `0..1`. `usedPercent` is `100 - fraction*100` rounded to two decimals; reset time comes from `reset_time` or `reset_in_seconds`; disabled or expired buckets are skipped and a sample with no usable window is rejected. The undocumented `remaining_amount` is not converted.
- The on-demand reader is registered with `registerPublishedLimitsRefresher` so `/limits` can ask for it, and `publishQuotaAfterTurn` refreshes in the background after a completed turn at most once a minute (`quota/index.ts`, `stream.ts`). A failed refresh keeps the previous observation.

## One ACP session per Pi conversation

`stream.ts` keeps one `AntigravityHost` per Pi session id (default `"default"`), and each host holds one `agy acp` process, one bridge and one ACP session. `host.ts` resets that host when the first transcript message's timestamp changes, which is what a new conversation, fork or branch looks like. `session_shutdown` closes every host and kills its agy process (`closeAntigravityHosts` in `stream.ts`).

### A tool call parks the agy turn

`session/prompt` is sent with only the messages Pi has not sent yet (`#sentCount`), so agy holds the conversation while Pi holds the session state.

1. agy calls a bridged tool; `bridge.ts` forwards `tools/call` to `#parkToolCall`, which parks the call and remembers the name and arguments.
2. agy's `mcp_pi_<name>` `tool_call` update arrives; `#handOverCalls` pairs it with the oldest parked call of that name, records agy's `toolCallId`, pushes Pi's `toolcall_*` events with the parked arguments and settles the Pi stream as `toolUse` (`host.ts`, `stream.ts`). Calls and notices are kept in agy's order in two queues (`#parked`, `#notices`), so every pair that is ready is handed over in the same stream: Pi runs them as one batch of parallel tool calls.
3. Pi runs the tool and makes its next stream call; `host.ts` finds the `toolResult` for the parked call by its `toolCallId` anywhere in the request. Text-only results are returned inline; image results return a pointer to the bridge call and are replayed with their text and image blocks in the follow-up ACP prompt.

Pi pairs a result with its call by id, never by position: a steering message drained after the tool batch arrives in that same request behind the result, and a batch can also carry results for calls this provider never made. So the result is matched by id, and anything Pi appended after it (steering text, images, another result, a tool-change note) is part of that request. Trailing content or a tool result containing images causes `turn()` to send a second `session/prompt` with the result and following blocks, then wait up to 5 seconds for the first prompt to settle before resolving the parked bridge call with its real result. If agy refuses the second prompt or the first prompt does not settle within the bound, `#cancelForSteering` drains the second prompt before `#restartTurn` uses the existing cancel-and-re-ask path. Text-only results with nothing behind them remain answered inline without a re-ask.

A stream call with no `toolResult` for a call agy handed over — Pi never ran it, because the turn that owned it ended first (an earlier error) — is not an error either: agy's call is answered with `NO_RESULT`, and the turn continues by cancelling agy's turn and re-asking with the pending text Pi did bring (`#restartTurn`). With nothing pending the stream ends as `stop`. A `session/prompt` result without a parked call settles as `stop`, `length` (`max_tokens`) or an error, and pending text and images are forwarded as ACP prompt blocks in transcript order with role labels (`host.ts`, `promptBlocks`). The `RESULT_FOLLOWS` and `NO_RESULT` answers are plain results (`isError: false`): they say the result is coming or that Pi has none, not that the call failed, so agy does not retry a call whose side effects already happened.

## Cancellation

Esc (the stream's abort signal) sends `session/cancel` for the ACP session, answers every call agy still holds ("Pi cancelled this turn"), bumps the prompt generation so the cancelled prompt settles nothing, settles the Pi turn as `aborted` at once, and resets the host after 5s (`CANCEL_TIMEOUT_MS` in `host.ts`): the agy process, bridge and ACP session are closed. The reset is skipped when a newer Pi stream call has already started (`#epoch`), so retyping inside those 5s keeps the turn's own session instead of losing it. The next turn after a reset starts a fresh agy session and replays the Pi transcript into it. A `cancelled` `stopReason` from agy settles the turn the same way; measured against agy 1.5.21, `session/cancel` answers the in-flight `session/prompt` with `stopReason: "cancelled"` in about 2 ms while a bridged `tools/call` is still open.

agy's permission requests and other server-to-client requests can carry string JSON-RPC ids; `acp.ts` answers both string and numeric ids, otherwise agy waits for a permission answer forever and the tool call never reaches the bridge.

## Known limits

- agy holds the conversation while its session lives: Pi sends only new messages. After a reset (Esc, a new conversation, a Pi restart) the first turn replays Pi's transcript as labelled text, so agy loses its own thinking and tool-step detail from earlier turns.
- When agy refuses a second prompt or does not settle the first prompt within the bound, the cancel-and-re-ask fallback still discards output produced between the tool result and cancellation.
- The model list is read at startup and on `/model refresh`; new agy families do not appear until then.
- There is no Google-credential path at all. Pi cannot sign in, refresh or prove the Google account; if agy is signed out, `/login google-antigravity` fails with the instruction to run `agy` first (`agy.ts`).
- The picker exposes only the Gemini pool and the Orchestrator variants; the Claude/GPT pool is deliberately absent.
- `PI_AGY_PATH` overrides the `agy` binary (`agy.ts`).

## Prior art

The tool-turn handoff (end the Pi message as `toolUse` when agy's MCP call arrives, resolve the parked call from the next stream's `toolResult`) follows the design of [teededung/pi-agy-provider](https://github.com/teededung/pi-agy-provider) (MIT) and oh-my-pi's `antigravity-cli` provider; the agent definition that switches agy's own tools off follows oh-my-pi's. Matching the result by `toolCallId` and steering with the tool result plus trailing messages follows oh-my-pi's `antigravity-cli` provider; its cancel-and-re-ask behavior remains the fallback here. No code was copied; this provider was written for Pi's own provider shape.
