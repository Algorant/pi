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
then ask him to run `/reload`. The project file loads only in a trusted project; if the tools still do not appear,
ask him to run `/trust` and never grant trust yourself. Never commit `.pi/mcp.json`: if `git check-ignore` does not
list it, add it to `.git/info/exclude`. Never plain **Enable** in `/mcp`: it writes the global `mcp.json`, switching
browse on for every session. Confirm it is on with `searchTools(…, { namespace: "mcp__browse" })`. When the browser
work is done, remove only the `browse` entry (or **Disable in this project**) and have him `/reload`.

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
not open. Set `keepOpen` only when the task says so. `herdra clean browse` catches what is missed.

## Local files

Read local files with Pi's own file tools, never `file://` URLs or the browser as a file reader. Uploads can use only absolute paths inside browse's file roots and are limited to 50 MB per call.

## Signed-in work, logins, challenges

- **Is Algorant logged in here?** Logins are global: one Default profile serves every project; "project" only
  means whether browse is enabled there. Check before signed-in work; first match wins:
  1. browse is not enabled in this project → stop and turn it on for this project as described at the top of this skill.
  2. The extension is not connected → follow *Check the connection first* (`~/.pi/agent/scripts/browse-chromium`).
  3. A read-only probe tab (`tabs new` with `readOnly`, your task `group`, then `snapshot`) shows an account
     marker (account menu, avatar, URL not a login page) → logged in: close the probe and go ahead; name the
     marker you saw in your report.
  4. It shows a sign-in page, 2FA or an interactive challenge → hand off to him once (steps below); when he clicks Continue, probe again
     and apply rules 3–5 to that result, with no second handoff.
  5. Anything else: the handoff ends `timeout`, `closed` or `cancelled`, the re-probe still shows no marker,
     or the page matches neither → close the probe and report `pending`
     "<site> sign-in · Algorant". Never retry in a loop.
  Never touch credentials, cookies, storage or page scripts (`evaluate`, `network`) to decide this.
- **Handing a sign-in over.** In order:
  1. **Proton Pass lookup:** he keeps his logins in Proton Pass (`pass-cli`, via the `utils` skill's Secrets section — value-free metadata only; never print, log or type a stored credential). If an item for the site exists, use `handoff(message)` naming the item: he fills it in the tab with one paste or his passkey, then clicks Continue. Say in chat first: "Proton Pass item <name> fills this; your passkey handles the rest."
  2. **Ask him whether an item exists at all** ("is Namecheap in your Proton Pass?") before ever instructing a from-scratch manual login. If it's not there, the ask is "create/save the item in Proton Pass and sign in once" — one ask, and the session persists afterwards until the site expires it.
- Never instruct him to "just log in" as the first step, and never walk him through typing credentials by hand when a stored login or passkey can fill it. `handoff(message)` only for sign-in, 2FA, captcha and passkey moments; he acts in that tab, then clicks Continue.
- The session he creates persists in that profile afterwards, until the site expires it or he clears it. Every
  new sign-in goes in the Default profile window, where the next agent looks for it.
- Never complete a payment, put credentials in a tool call, or echo cookie or storage values.
- When navigation reports a bot challenge, hand the interactive one over; never solve it or retry in a
  loop.
- Ask before touching an account that is not already approved for agent use.

## Leave his settings alone

Pairing, updates, tab behaviour, the relay and the extension belong to the user. Do not change them to
make a task easier. browse's own updater is off on purpose: `OPENCODE_BROWSER_AUTO_UPDATE=off` in
`~/.pi/agent/mcp.json`, because mise owns this install and `mise up` updates it, while browse's
self-updater would fight the package manager.

## Report

URL and behaviour tested, actions taken, observed result, console or network failures, screenshot
evidence when visuals mattered, any limit that leaves the result inconclusive, and the tabs you closed.
