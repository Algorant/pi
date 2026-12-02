# Antigravity Neon candidate

This is a step-1 candidate, not a production-ready provider or sandbox. It registers `google-antigravity/gemini-4-neon-high` as **Neon** in the existing `pi-providers` extension. Each Pi session gets one `agy acp` process and one ACP session; subsequent turns reuse it. The provider sends only the latest non-empty plain-text user message. It sends no Pi system prompt, history, tools, or MCP servers. Every ACP permission request is rejected. This does **not** block agy's built-in file reads when they do not request permission, and grants no tool isolation or sandbox guarantee.

`useG1Credits: false` is written under the isolated `PI_CODING_AGENT_DIR/antigravity/antigravity-cli/settings.json` before starting `agy`; this candidate uses the plan quota only. It does not extract or copy credentials. The configured Neon sign-in must already be available to agy through its normal credential mechanism. Pi requires a provider key marker for model selection; the fixed non-secret `agy-acp` marker is not sent to agy or used as authentication.

## Owner exercise

Run from this checkout. The owner should enter an innocuous prompt in the Pi UI, e.g. `Reply with exactly: neon candidate works`. Do not ask the agent to access files, use tools, or perform work. The temporary working directory begins empty; existing Pi or Antigravity data is not reused or modified.

```sh
scratch="$(mktemp -d /tmp/pi-antigravity-candidate.XXXXXX)"
chmod 700 "$scratch"
mkdir -m 700 "$scratch/pi-agent" "$scratch/work"
extension="$PWD/agent/extensions/pi-providers/index.ts"
cd "$scratch/work"
PI_CODING_AGENT_DIR="$scratch/pi-agent" pi \
  --model google-antigravity/gemini-4-neon-high \
  --no-tools --no-mcp --no-skills --no-prompt-templates --no-context-files --no-themes --no-extensions \
  -e "$extension"
```

The owner should enter the benign prompt twice in the same Pi session, verify both replies, then exit Pi normally (Ctrl-D). The evidence log is `$scratch/pi-agent/antigravity/candidate-proof.jsonl`; it contains only event metadata, never prompt/response text or credentials. Expected ordered evidence is `credits-disabled-before-spawn` before `process-started`, one `acp-session-created`, two `prompt-sent` records with the same ACP session id and increasing counts, then `teardown-requested` and `process-exited`. The first Pi `--model` value is the selected model. Check that the response was returned in the Pi UI. The process teardown occurs when the Pi session shuts down.

Keep the scratch directory until the evidence is reviewed; remove only this generated directory afterwards with `rm -rf -- "$scratch"`. This run is a live Neon plan request and may consume plan quota. No provider selection is changed in Herdra or other live Pi settings.
