---
name: browsing
description: "Driving the browser for agent web work: scripted pages, local apps and signed-in sites through browse (the operator's paired Chromium). Never a second browser window, never Playwright/Puppeteer/Selenium directly."
---

# Browsing

Where browse is connected, use it for scripted pages, local apps, screenshots, and signed-in sites.

## browse

Tools are `tools.mcp__browse__status`, `tools.mcp__browse__tabs` and `tools.mcp__browse__execute` inside codemode. Check each result's `isError`; a resolved call is not a success.

### One browser, never another
Use the operator's paired Chromium profile. Do not create another profile, launch a separate browser, move or reset profile state, or change pairing or settings. Use browse rather than direct Playwright, Puppeteer or Selenium.

### Check the connection first
Browse and codemode must already be connected. Call `status` and read `nextStep`/state. If disconnected, use the paired host's configured launcher, or ask the operator to reopen the paired browser. If unpaired, see [pairing](docs/pairing.md).

### Work on a page
`execute` runs one async function body with a Playwright-style `page` plus `browse.<tool>(…)`. Tabs are the handle: without `tab`, `page.goto(url)` opens a new background tab and the result names its id (`tab: <id>`); pass that id as `tab` next time. Reuse one tab per flow.

1. `page.goto(url)`; read the returned URL, title and status.
2. Script with the page API: `page.evaluate`, `locator`/`getByRole`/`getByText`/`frameLocator`, `click`/`fill`/`press`/`selectOption`, `waitForSelector`/`waitForURL`/`waitForFunction`/`waitForLoadState`, `screenshot` (page or element), `setViewportSize`, `reload`, `title`, `url`, `close`. Wait for text, URL or a selector instead of guessing a delay.
3. Local apps (`localhost`/`127.0.0.1`) use the same page API; wait for the app to render before asserting.
4. For network or console evidence, start capture before the action (`browse.network({tab, action: "start"})`, `browse.console(...)`) and stop after; console capture can trip bot checks, so stop it. Verify from page state, not a "dispatched" message.
5. Take a screenshot when layout or visuals are the question.

### Tabs and sign-in
Use `tabs` to list, name, group and close. Close the tabs you opened and preserve every tab you did not open; touch a lent tab only as lent. If you opened Chromium and no other tabs need it, close the browser normally when authorized. Leave a previously open browser or a tab awaiting operator sign-in open. Read local files with Pi's file tools, never `file://` URLs. Uploads use only absolute paths inside browse's file roots.

Read [sign-in and handoff](docs/sign-in.md) before signed-in work, and [pairing](docs/pairing.md) if setup is missing. Never create accounts, complete payments, or expose credentials, cookies or storage values. Never use `pass-cli` or `fnox` for browser sign-in.

## Report
Say what URL or behaviour was tested, actions taken, observed result, console or network failures, screenshot evidence, limits, and the tabs you closed. Separate observed from inferred; if a page fails, check URL and status first, then console and network, before calling it a site defect.
