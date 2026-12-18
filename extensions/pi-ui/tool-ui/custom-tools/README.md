# Tool UI custom-tool helpers

Owner extensions keep ownership of their tools. This directory only exports shared TUI render helpers that match the `pi-ui/tool-ui` design language.

## Rule of ownership

- The owner extension still calls `pi.registerTool()`.
- The owner extension still owns schemas, prompt snippets/guidelines, execution, model-facing `content`, and `details`.
- Helpers here only provide `renderShell`, `renderCall`, and `renderResult` (or functions used by those slots).
- Do not centrally re-register another extension's tools from `pi-ui`.

## Usage pattern

For a small owner extension in `agent/extensions/foo/index.ts`:

```ts
import { createFooRenderer } from "../pi-ui/tool-ui/custom-tools/foo";

pi.registerTool({
  name: "foo",
  parameters: FooParams,
  ...createFooRenderer(),
  async execute(...) {
    // unchanged behavior/model-facing result
  },
});
```

## Current helpers

- `dispatch.ts` — pi-herdr `dendra_start`, `manus_start` and `ceph_start` cards: one line when collapsed (`⇢ <kind> <label> (<name>, <terminal>) · <where>`, the label from the result or, before it, the start path's own default, plus `see details` for a request-close/tab-rename problem or unchecked machines), the resolved model on every card (`· <model> · <thinking> · default|override`, from `details.selection`; a refusal shows the requested pair and that nothing was substituted), the boxed launch fields (optional Task/Task-free, needsAlgorant, worktree/shared isolation, model line, cwd, branch, space/tab, first message, return route, closed request; labels and brief when expanded; saved results still show the retired researcher Fable and Worker benchmark lines) otherwise, and the boxed refusal on error.
- `hc-scriptify.ts` — model-only local Scriptify adopted-pane card: the job's label (hc name and terminal in parentheses), actual native terminal, input boundary and inbox outcome; no live-status mirror.
- `hc-report.ts` — native HC child `report` card: question/final, parent/child identity, waiting/kept/closing/failure state; long report path and expanded native session path. Owned/registered by pi-herdr, not the durable inbox.
- `agent-inbox.ts` — `agent_send` card and the delivered `pi-agent-message` transcript card used by the `pi-agency` inbox. Peers are named by `peerName` from `agent/scripts/whois.ts` (the envelope's whois label, `@machine` when remote). Both collapse to one mirrored line (`\uf003 kind → recipient · 12% · m4f1a2c9 · <first line>  +N lines`; `\uf003 kind ← sender · 47% · m4f1a2c9 ↩ m3c9d0e1 · <first line>  +N lines`, where the percent is the sender's context usage when it sent the message and the ids come from the inbox envelope), with the one-cell Nerd Font envelope followed by one space, the kind coloured (blocked ochre, result fern, request dim) and the envelope ochre when the message needs Algorant (blocked, or a request to Herdra), fern otherwise, and show the full boxed card only when expanded (ctrl+o) or, for `agent_send`, on failure.
- `inbox-overlay.ts` — the `/inbox` overlay drawn for the `pi-agency` inbox: Open / Recent / Thread tabs over the transcript, arrow keys, Enter opens a thread, `c` closes a message with a note, Esc leaves. pi-agency supplies the data and the close action.
- `ask-me.ts` — boxed `ask_me` call/result card used by `pi-ask-me` without changing the popup dialog UI.
- `tandem.ts` — boxed Tandem workspace/task/accord/log/rule/decision/Papercut/search cards used by `pi-tandem` tools.
- `sideshow.ts` — two helpers: `sideshowExplanationRow` lets the codemode card summarize a nested `sideshow_publish_post`, `sideshow_update_post`, `sideshow_add_surface` or `sideshow_edit_surface` row whose parsed arguments carry an `explanation` surface (`issue N · how N · solution N`, over-limit fields red as `N/600`, and the known `Explanation refused` diagnostic even collapsed); `createSideshowReadRenderer(kind)` supplies the boxed cards for `sideshow_find`, `sideshow_get_post` (compact/full) and `sideshow_asset`, collapsed to query/count, post/surface summary or asset path and expanded to hits, post details/surfaces or asset details, with the error section on failure.
- `todos.ts` — `manage_todo_list` card used by `pi-todos`: one line when collapsed (`✓ todos · wrote 5 · 2 in progress · 1 next · 1 waiting · 1 done`), the shared glyph list when expanded, and a failed write in an error section.
- `handoff.ts` — pi-herdr `handoff` card: `⇢ handoff · recorded · applies at the next idle boundary` with the carry-over's first line (Markdown heading/list markers stripped) as its body; the carry-over itself line by line and wrapped, with the request id, character count and recorded time, only when expanded, and a refusal in the error section.
- `web-tools.ts` — boxed ketch cards used by `pi-web-tools` tools.

When adding a new helper, keep the collapsed view compact, use dot-separated metadata, and reserve expanded mode for diagnostics/previews that would be noisy by default.
