# Weekly lens: choices to rules

What Algorant decided or corrected in his own words, and whether each choice already lives in a rule or skill line. Part of the weekly review (`weekly.md`); use its window, coverage table and report.

## Sources

- His direct messages in Pi sessions (user-role entries; separate them from pasted text, agent relays and assistant paraphrase).
- Every ask on every board: `~/Projects/herdra/bin/herdra --json board` for the board list, then per board `tandem list --scope all --tag ask --type task -j` and `tandem show -j task-N`. Read every dated `## Feedback` entry and its resolution, not only `lastAnswer`. Deduplicate by board, task and question id.
- Withdrawn questions, treated separately (a withdrawal is not his choice).
- Existing guidance to compare against: the global and project `AGENTS.md`, `tandem rules list -j` per board, `herdra nits`.

## Method

1. **Rebuild episodes.** For each choice keep the preceding proposal, his original text, the immediate reply, any later correction and the outcome. A copied instruction counts once; one long message may hold several choices.
2. **Read the words, not the button.** Record trigger · exact choice · exception · source and date · existing rule · likely owner.
3. **Challenge.** A second reader looks for a counterexample, a later superseding instruction, or a repeat copy. Drop what doesn't survive.
4. **Sort each lead:** a direction worth drafting, an existing rule to check for use, a mechanism to investigate, or local context to leave with its project.

## Examples (week of Dec 14–21, 2026)

- All 17 "keep planning" replies across 10 asks carried written feedback; reading only the button would have lost the reason every time.
- Dec 17: "switch only Herdra at the limit", then a minute later "easy overrides; manual is fine for now". The limit and its end time both had to reach the handoff. A Dec 15 worker brief kept "show spend in the widget, not the footer" intact: a good example to preserve.
- Dec 18 03:12 UTC: a Quiet Mode preview click was saved as pick B; he then said he was only previewing and later chose A. A recorded selection is not automatically his choice.
- Dec 17–18: he asked twice for real progress and remaining work, not "still working".
- Two Obsidian ratings decisions (Dec 15) were already rules always-5 and always-6 on that board: check the view, don't add a rule.

## What we found historically

- 2026-12-21 (first run, 555 dated replies and 176 closures on 184 asks across 26 boards): scope limits lost in handoffs; previews mistaken for picks; status words instead of progress; visuals that didn't prove the point; withdrawals caused by absent owners rather than preference. Outcome: report bounced once for having one visual; Algorant then asked for one combined plain-English debrief.

## Do

- Quote his words when they decide something; date them.
- Compare with existing rules before proposing wording; a rule that already says enough needs a usage check, not a second paragraph.
- Keep project-specific choices with that project's owner.

## Don't

- Don't infer taste from a click, an idle card or an old Yes.
- Don't revive work he declined or deferred.
- Don't turn a "for now" into a permanent default.
- Don't propose a mandatory form for ordinary unqualified requests.
