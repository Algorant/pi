# Signed-in work and sign-in handoff

- **Is the operator signed in on the paired profile?** Check before signed-in work; first match wins:
  1. The account is not covered by the operator's explicit scope or established approval for agent use of that
     site/account (the task, his message or a recorded rule) → no probe and no handoff. A signed-in tab, a stored
     login or the profile's existing session is not approval. Ask the operator for that approval and stop. Never create an account. Work he already
     authorized needs no new approval.
  2. browse tools or connection are missing → no probe. Check [pairing](pairing.md) and report what is missing; do not change settings or pairing yourself.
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
     marker, or the page matches neither → close the probe and report that the <site> sign-in waits on the operator,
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
