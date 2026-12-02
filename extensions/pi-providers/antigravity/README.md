# Antigravity Neon candidate

This is a candidate, not a production-ready provider or sandbox. It registers `google-antigravity/gemini-4-neon-high` as **Neon** in the existing `pi-providers` extension. Each Pi session gets one `agy acp` process and one ACP session; subsequent turns reuse it while Pi's system prompt remains unchanged. The first prompt sends one text block containing labelled Pi session instructions followed by the latest non-empty plain-text user message. Later prompts send only the latest user message. If Pi's system prompt changes, the provider closes that ACP process/session and starts a fresh one on the next prompt; prior conversation history is not carried into the new ACP session. No system prompt is sent in ACP `_meta`. This candidate sends no history, tools, or MCP servers. Every ACP permission request is rejected. This does **not** block agy's built-in file reads when they do not request permission, and grants no tool isolation or sandbox guarantee.

`useG1Credits: false` is written under the isolated `PI_CODING_AGENT_DIR/antigravity/antigravity-cli/settings.json` before starting `agy`; this candidate uses the plan quota only. It does not extract or copy credentials. The configured Neon sign-in must already be available to agy through its normal credential mechanism. Pi requires a provider key marker for model selection; the fixed non-secret `agy-acp` marker is not sent to agy or used as authentication.

## Owner exercise

Run from this checkout. The codeword is kept only in Pi's isolated agent prompt file, outside the empty AGY workspace. Pi's TUI `/reload` reloads that instruction file; do not send `/reload` over RPC or to Neon as prompt text.

```sh
scratch="$(mktemp -d /tmp/pi-antigravity-candidate.XXXXXX)"
chmod 700 "$scratch"
mkdir -m 700 "$scratch/pi-agent" "$scratch/work"
printf '%s\n' 'For this verification, always include the verification codeword NEON-ALDER-731 in your reply.' > "$scratch/pi-agent/APPEND_SYSTEM.md"
extension="$PWD/agent/extensions/pi-providers/index.ts"
cd "$scratch/work"
test ! -e AGENTS.md && test ! -e GEMINI.md && test ! -e .pi/AGENTS.md && test ! -e .pi/GEMINI.md
PI_CODING_AGENT_DIR="$scratch/pi-agent" pi \
  --model google-antigravity/gemini-4-neon-high \
  --no-tools --no-mcp --no-skills --no-prompt-templates --no-context-files --no-themes --no-extensions \
  -e "$extension"
```

In the Pi TUI, ask `What is the verification codeword?` and check for `NEON-ALDER-731`. Then, outside Pi, replace `$scratch/pi-agent/APPEND_SYSTEM.md` with `For this verification, always include the verification codeword NEON-CEDAR-842 in your reply.`. Back in the same running Pi TUI, enter `/reload` and confirm Pi reports reloaded; ask the same question and check for `NEON-CEDAR-842`. The two expected codewords exist only in Pi's system-prompt file, not in AGY's current working directory or in the user's prompt. If the old instruction remains, stop and report that result; do not infer replacement from logs alone. Exit Pi normally (Ctrl-D).

The evidence log is `$scratch/pi-agent/antigravity/candidate-proof.jsonl`; it contains only metadata, never prompt/response text or credentials. Verify ordered `credits-disabled-before-spawn` before `process-started`; the first `prompt-sent` has `instructionsIncluded:true`, `instructionsBytes` > 0, `instructionsHash`, and `metaUsed:false`; after TUI `/reload`, a `session-replaced` record has reason `system-prompt-changed`, followed by an `acp-session-created` with a new session id and a `prompt-sent` with `instructionsIncluded:true`. Every prompt record includes `sessionId`, `promptCount`, `instructionsIncluded`, `instructionsBytes`, `instructionsHash`, and `metaUsed:false`; later prompts in the same session show `instructionsIncluded:false`. Finally expect `teardown-requested` and `process-exited`. Keep the scratch directory until the evidence is reviewed; remove only this generated directory afterwards with `rm -rf -- "$scratch"`. This run uses real Neon requests and may consume plan quota. No provider selection is changed in Herdra or other live Pi settings.
