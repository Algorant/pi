# Antigravity Neon candidate

This is a candidate, not a production-ready provider or sandbox. It discovers Neon, Hydrogen, and Carbon families from `agy models` in the existing `pi-providers` extension (offline starts skip discovery; a failed lookup is reported without a hard-coded fallback). Each family appears once in Pi, with the advertised agy effort levels mapped to Pi's thinking levels and sent through ACP's `thought_level` config. Its Antigravity quota row reads the Gemini pool from agy's idle statusLine (no prompt/model turn) after a completed Antigravity turn, at most once a minute. The statusLine process runs with the isolated `PI_CODING_AGENT_DIR/antigravity` workspace and `useG1Credits: false`, reads agy's existing signed-in account, and publishes through the shared limits cache to `~/.pi/cache/limits-published-google-antigravity.json` (then emits `pi-providers:published-limits`); Claude/GPT quota buckets are excluded. Each Pi session gets one `agy acp` process and one ACP session; subsequent turns reuse it while Pi's system prompt and tool set remain unchanged. The first prompt sends Pi's session instructions and the latest non-empty plain-text user message; later prompts send only the latest user message. If the instructions or tools change, the provider closes that ACP process/session and starts a fresh one on the next prompt; prior conversation history is not carried into the new ACP session. A per-session token-gated MCP server binds only to `127.0.0.1` on an ephemeral port and exposes Pi's current tools. agy's MCP calls park until Pi runs each tool and returns its result by call id. Descriptions are capped at 4 KB; longer descriptions are included in full in the first instructions prompt. Pi tool image results are represented only by text because this candidate does not forward image payloads. ACP permission requests for `mcp_pi_` tools are allowed once; every other permission request is rejected. This does **not** block agy's built-in file reads when they do not request permission, and grants no tool isolation or sandbox guarantee.

`useG1Credits: false` is written under the isolated `PI_CODING_AGENT_DIR/antigravity/antigravity-cli/settings.json` before starting `agy`; this candidate uses the plan quota only. It does not extract or copy credentials. The configured Neon sign-in must already be available to agy through its normal credential mechanism. Pi requires a provider key marker for model selection; the fixed non-secret `agy-acp` marker is not sent to agy or used as authentication.

## Owner exercise

This verifies an actual Pi tool call without making a Neon request from development work. The target is outside the empty AGY workspace. Run from this checkout:

```sh
scratch="$(mktemp -d /tmp/pi-antigravity-mcp.XXXXXX)"
chmod 700 "$scratch"
mkdir -m 700 "$scratch/pi-agent" "$scratch/work" "$scratch/data"
printf '%s\n' 'Pi read tool proof: NEON-PI-READ-517.' > "$scratch/data/pi-tool-target.txt"
printf 'Ask Neon: Use Pi\x27s read tool to read %s and tell me the proof string.\n' "$scratch/data/pi-tool-target.txt"
extension="$PWD/agent/extensions/pi-providers/index.ts"
cd "$scratch/work"
test ! -e AGENTS.md && test ! -e GEMINI.md && test ! -e .pi/AGENTS.md && test ! -e .pi/GEMINI.md
PI_CODING_AGENT_DIR="$scratch/pi-agent" pi \
  --model google-antigravity/gemini-4-neon \
  --no-mcp --no-skills --no-prompt-templates --no-context-files --no-themes --no-extensions \
  -e "$extension"
```

Use the exact prompt printed by the setup command. Check Neon returns `NEON-PI-READ-517`. The `read` tool must appear in Pi's tool call transcript; an answer without the Pi tool call is not a pass. Exit Pi normally (Ctrl-D).

The metadata-only evidence log is `$scratch/pi-agent/antigravity/candidate-proof.jsonl`; it contains tool names, call ids, timestamps and `isError`, never arguments, prompts, results or credentials. Verify each `tool-parked` has a matching `tool-resumed` with the same tool and call id and `isError:false`; also expect `teardown-requested` and `process-exited`. Keep the scratch directory until evidence is reviewed; remove only this generated directory afterwards with `rm -rf -- "$scratch"`. This uses a real Neon request and may consume plan quota. No provider selection is changed in Herdra or other live Pi settings.
