---
name: browsing
description: "Driving the browser for agent web work: the user's real Chromium through browse. Use for pages that ordinary web search or fetch cannot settle, signed-in sites, and visual or interaction checks. Never a second browser window, never Playwright/Puppeteer/Selenium directly."
---

# Browsing

One browser product: **browse**, driving the user's real Chromium through its paired extension. On desktop there
is exactly **one** browse profile: Chromium's **Default** profile (`~/.config/chromium`, paired as
`chromium-desktop`, holds his Proton Pass and every agent sign-in). Algorant does not browse in Chromium himself
(Zen is his browser), so Default *is* the agent browser. There is no separate agent profile: never launch Chromium
with `--user-data-dir` for browse work (an unknown dir silently creates an empty, unpaired profile), and never pair a
second profile. `~/.config/chromium` and `~/.local/share/browse` are protected: never delete, move or reset them
(Algorant, 2026-12-13, task-1003). Pairing ties the extension to the local relay; it does not create a profile.
Never open a second visible window of one profile, never run a browser besides his paired Chromium, and never install or drive Playwright, Puppeteer or Selenium. Web search and
`fetch_content` stay separate; use browse when a page needs JavaScript, interaction, real layout or a
signed-in session.

browse is **off by default** (`"enabled": false` in `~/.pi/agent/mcp.json`), so no `mcp__browse__*` tools exist
until it is turned on for the current project only. Ask Algorant to pick `/mcp` → browse → **Enable in this project**
(it edits the project's `.pi/mcp.json` in place and applies at once), or add the entry yourself: merge
`"browse": {"enabled": true}` under `mcpServers` in the working directory's `.pi/mcp.json`, keeping any other servers,
then reload that Pi yourself. For project-only changes, a current revision can skip the fleet reload: use the forced
`/reload` procedure in `~/.pi/agent/extensions/pi-herdr/README.md` and verify tool discovery, or report the blocker.
The project file loads only in a trusted project; if the tools still do not appear,
ask him to trust this project only (never suggest blanket trust) and never grant trust yourself. Never commit `.pi/mcp.json`: if `git check-ignore` does not
list it, add it to `.git/info/exclude`. Never plain **Enable** in `/mcp`: it writes the global `mcp.json`, switching
browse on for every session. Confirm it is on with `searchTools(…, { namespace: "mcp__browse" })`. When the browser
work is done, remove only the `browse` entry (or **Disable in this project**), reload that Pi yourself and verify the tools are gone.

Its tools are codemode-deferred: call `tools.mcp__browse__status`, `tools.mcp__browse__execute` and
`tools.mcp__browse__tabs` from a `codemode` script, finding them with
`searchTools(…, { namespace: "mcp__browse" })` and checking `describeTool` when unsure. Check each
result's `isError`; a script continues after an MCP error, so a resolved call is not a success.

## Check the connection first

Call `status` and read `nextStep`.

- Connected: go on.
- Relay up, extension **unpaired**: tell the user to open Extensions → browse → Options → **Pair with a code**, run `browse pair` in their own terminal, then enter the printed code in Options and click Connect. You never read, relay or store that code.
- Paired but browser disconnected: on workstation run `~/.pi/agent/scripts/browse-chromium` yourself — never ask Algorant to open Chromium, and never ask browse or him for permission to. It is the only launcher: it starts Default on workspace 3 without taking focus when it is not already running, then exits 0 only once browse reports connected (`--check` checks without launching). Work only after it exits 0; if it fails, report its output and stop, without asking him to open the browser. On another browse host use that host's own focus-preserving launcher for its paired profile; if it has none, report that as the blocker.

  If relay or extension is missing, report it and stop. Never switch accounts mid-task, and never reinstall.

## Work on a page

`execute` runs one script with a Playwright-style `page` plus `browse.<tool>(…)` for the other tools.
Tabs are the handle: without `tab`, `page.goto(url)` opens a new background tab and the result names
its id; pass that id as `tab` next time. If more than one browser is connected, choose the intended browser explicitly with `tabs`'s `browser` option when opening the tab.

1. `page.goto(url)`; read the returned URL, title and status.
2. `snapshot()` for an outline with refs; act through `ref("e12")` or a role/CSS selector with the
   documented `page`/`locator` methods (`click`, `fill`, `press`, `hover`, `dragTo`, `setInputFiles`,
   …).
3. Take a fresh `snapshot()` when the page changed or the refs you need went stale — not after every
   keystroke.
4. When you need network or console evidence, start capture before the action being checked (`browse.network({tab, action: "start"})` or `browse.console({tab, action: "start"})`) and end it afterward (`action: "stop"` returns the network exchanges; console uses `read`, then `stop`). Console capture is detectable by bot checks; stop it when done. Verify from page state: fresh snapshot text, a bounded `evaluate`, the resulting URL and title, `network` for the request, the console for errors. A call reporting "dispatched" is not a result.
5. `page.screenshot()` when layout or visuals are the question; wait for text, URL or a selector instead
   of guessing a delay.

Separate what you observed from what you did. If a page fails, check URL and status first, then console
and network, before calling it a site defect.

## Tabs

Use `tabs` to list, name, group and close. Prefer one tab per flow and reuse it. Preserve every tab you
did not open; touch an existing tab only when the user explicitly lends it to you for this task, and
give it back rather than closing it. Close the tabs you opened and name them in the report.

**Tab hygiene.** Open every tab with `group` set to `<board>-task-<N>` (for example `home-task-32`). Before you
report done, close your own group with `tabs` (`action: "close"`, that `group`). Never close a lent tab or one you did
not open. Set `keepOpen` only when the task says so. `~/Projects/herdra/bin/herdra clean browse` catches what is missed.

## Local files

Read local files with Pi's own file tools, never `file://` URLs or the browser as a file reader. Uploads can use only absolute paths inside browse's file roots and are limited to 50 MB per call.

## Signed-in work, logins, challenges

- **Is Algorant logged in here?** Logins are global: one Default profile serves every project; "project" only
  means whether browse is enabled there. Check before signed-in work; first match wins:
  1. The account is not covered by Algorant's explicit scope or established approval for agent use of that
     site/account (the task, his message or a recorded rule) → no probe and no handoff. A signed-in tab, a stored
     login or the profile's existing session is not approval. Route the question through your normal owner
     channel and report `pending` "<site> account approval · Algorant". Never create an account. Work he already
     authorized needs no new approval.
  2. browse is not enabled in this project, or its tools or connection are missing → stop and state exactly what is
     missing; no probe. Fix only what is yours: enable it project-only as described at the top of this skill, or run
     `~/.pi/agent/scripts/browse-chromium` (*Check the connection first*). Report `pending` only for what waits on
     Algorant (pairing code, enable pick, project `/trust`); any other failure is a blocker, not pending.
  3. Open a read-only probe with its URL in one call, `tabs` `{action: "new", url, readOnly: true, group}`: a
     read-only tab can take snapshots and screenshots and read page information, but refuses clicks, typing, uploads
     and navigation, so it cannot be steered to another URL. Take a `snapshot`. It counts as logged in only on
     affirmative evidence of an authenticated page: an account or profile menu, a sign-out control or account
     settings link, or authenticated-only content. Not enough on its own: a generic avatar or icon, an account
     picker or saved-account chip on a login page, the URL (a URL that is merely not a login page is not proof), or
     a user name visible without signing in. A sign-in wall, 2FA or challenge in the page, or in navigation's
     `challenge` field, overrides any apparent marker. Logged in: close the probe and go ahead; name the marker
     type only (for example "account menu"), never the identity or email.
  4. A sign-in page, 2FA or an interactive challenge (including `challenge` in the navigation result) → one
     handoff (below). When he clicks Continue, re-probe once (a new snapshot of the same tab, or one fresh
     read-only probe at the site URL) and apply only rule 3 or 5 to that result, never rule 4 again.
  5. Anything else: the handoff ends `timeout`, `closed` or `cancelled`, the re-probe still shows no affirmative
     marker, or the page matches neither → close the probe and report `pending` "<site> sign-in · Algorant",
     naming the reason (no marker, timeout, closed, cancelled, challenge unresolved). Never retry in a loop.
  Never touch credentials, cookies, storage or page scripts (`evaluate`, `network`) to decide this.
- **Handing a sign-in over.** One handoff, with no question to him first and no assumption that a stored login or
  passkey exists. Say in chat first, naming the site: "Finish the <site> sign-in or check in the tab, then click
  Continue." The one way to call it: inside `execute`, `browse.handoff({tab, message})` with the probe tab and that same
  sentence, default timeout, in a `try`/`catch`. The outcome is `continued`, `timeout`, `closed` or `cancelled`,
  either returned or raised as an error naming it. `timeout`, `closed` and `cancelled` (returned or caught) go to
  rule 5. `continued` is not proof: re-check once (rule 4). A refusal or any other tool failure is a blocker: report
  it, with no second attempt. He acts in that tab, then clicks Continue. Use it only for sign-in, 2FA, captcha and
  passkey moments; never walk him through typing credentials by hand. **Limit:** browse's documentation does not
  say whether `handoff` is accepted on a `readOnly` tab. Call it on the probe; if browse refuses it, stop and
  report that limit as a blocker. Never open or switch to a writable tab, or interact with the page yourself, to
  get around it.
- **Proton Pass is his, not the agent's.** For browse sign-ins never run `pass-cli` or `fnox`, look up or list items,
  name an item, or ask him whether one exists or to create or save one. Secret rules live only in the `utils`
  skill's Secrets section (item creation is an operator action there); this skill adds none.
- The session he creates persists in that profile afterwards, until the site expires it or he clears it. Every
  new sign-in goes in the Default profile window, where the next agent looks for it.
- Never complete a payment, put credentials in a tool call, or echo cookie or storage values.
- A bot challenge reported by navigation takes rule 4's single handoff; never solve it or retry in a loop.

## Leave his settings alone

Pairing, updates, tab behaviour, the relay and the extension belong to the user. Do not change them to
make a task easier. browse's own updater is off on purpose: `OPENCODE_BROWSER_AUTO_UPDATE=off` in
`~/.pi/agent/mcp.json`, because mise owns this install and `mise up` updates it, while browse's
self-updater would fight the package manager.

## Report

URL and behaviour tested, actions taken, observed result, console or network failures, screenshot
evidence when visuals mattered, any limit that leaves the result inconclusive, for a sign-in check the marker type or the pending reason (never identity or email), and the tabs you closed.
