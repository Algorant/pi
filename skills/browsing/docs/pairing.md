# Browse setup and pairing

Browse must already be available. Keep it connected to the intended Chromium profile; do not create a second profile or browser. Start with `status` and read its state and `nextStep`; follow the [connection check](../SKILL.md#check-the-connection-first) for a disconnected browser.

If the extension is unpaired or the server is missing, name the missing component and stop. The operator completes first-time setup in the existing intended profile: open Extensions → browse → Options → **Pair with a code**, run `browse pair` in their own terminal, then enter the printed code in Options and click Connect. Updates are installed via mise, not the browse updater. Do not collect the pairing code in chat or copy a profile into scratch. Recheck `status` once after the operator confirms.
