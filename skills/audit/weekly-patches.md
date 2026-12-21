# Weekly lens: repeated patches and architecture

Where the same boundary needed fixing more than once, which suggests a missing shared piece. Part of the weekly review (`weekly.md`).

## Sources

- Each project's git history on its integration branch: record branch and tip at the cutoff; read non-merge commits by committer time; don't count unmerged worktrees as landed.
- Tandem Board and Logs (`tandem list --scope all --type task --json`, `tandem show`) for asks, earlier feedback, holds and declines.
- Pi sessions for the conversation around each fix (what broke, who noticed, what came next).
- Local roots: `~/Projects`, `~/.pi`, `~/.algOS`, including projects with no commits this week.

## Method

1. **Group touches by responsibility**, not by file: the same parser, contract or rule edited in several places, or one symptom closed twice.
2. **Count independent episodes:** a separate trigger, task or recurrence after a verified change. Retries in one session are one episode. A quoted failure in a transcript is not a fresh event.
3. **Find the cause:** test each lead against a counterexample, the responsible source lines and the release actually running.
4. **Check existing work and sibling lenses** before proposing anything; link an open task instead of duplicating it.
5. **Label:** unexpected harm → investigate even once; current failure with a bounded fix → draft a fix; repeats with uncertain cause → investigate (name the two explanations and the one check that separates them); single episode or working guard → watch list.

## Examples (week of Dec 14–21, 2026)

- Review cards are parsed twice (the checker in `bin/lib/review-note.ts` and the window): 8 of 12 rule edits touched both; a path containing spaces needed matching fixes in each.
- Herdra owning its own review could produce an "owner is gone, reassign" warning (`bin/lib/answer.ts`): a bounded wording fix.
- Two separate 3dp jobs asked the vault tool for help and each wrote a real note while reporting success: harm, so investigate even once.
- Three vault scripts build their target flags separately after one migration; forgetting one could pick the wrong vault.
- Finance account labels are assembled in two layers; earlier edits removed a repeated suffix.

## What we found historically

- 2026-12-21 (first run): 1 small fix, 12 investigations and 16 watch items, four already owned elsewhere. Algorant found the coded menu hard to read and asked for plain English; one bounce asked for a repeatable framework, not only findings. The checklist was saved as memory note `runbooks/weekly-architecture-review.md`, now replaced by this skill.

## Do

- Show the concrete repeated change (commits, files) beside the proposed shared piece.
- Prefer deleting a duplicate path over adding a guard (audit's rule: a fix removes at least as much as it adds).
- Route each lead to its owning project's manager; 3D printing goes to 3dp.

## Don't

- Don't call an ordinary styling pass or a new feature a repeated patch.
- Don't reproduce a harmful action live to prove it.
- Don't add counts from different windows or hosts.
- Don't count a merge as rollout; check the running release.
