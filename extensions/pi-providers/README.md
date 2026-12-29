# pi-providers

Provider handling for Anthropic (OAuth request shaping), OpenAI and Google Antigravity (Gemini through `agy`), plus quota readings written to `~/.local/state/tern-usage/quota.json` when a session starts. There is no `/limits` command and no sign-in flow here.

This source includes usage readers for Anthropic, OpenAI, Antigravity, xAI, Fireworks, OpenCode Go and Radius. Availability depends on the provider, plan and existing local sign-in. The OpenAI meter expects the separate limits-owned Codex OAuth store at `~/.local/state/pi-limits/codex-auth.json`; this extension neither provisions it nor substitutes Pi inference login. With no such store that meter is unavailable. The sample does not include the old sign-in tool. Antigravity requires the locally authenticated `agy` CLI and a configured compaction model you can access. Several usage endpoints are provider-specific or unofficial and are not stable integration promises.

`cache-rewrite-warning.ts` warns once per run when repeated calls rewrite most of a long prompt cache.

## Gemini compaction summary

Gemini chats are summarised by another model, chosen in `settings.json`:

```json
"pi-providers": { "antigravity": { "compactionModel": "provider/id", "compactionThinking": "high" } }
```

`compactionCommand` (an array; it prints `{"model": "provider/id", "thinking": "level"}`) wins over `compactionModel`. With neither, the default is `fireworks/accounts/fireworks/routers/deepseek-v4p1-flash-1214-ultrafast` at `high`. Any failure cancels the compaction.
