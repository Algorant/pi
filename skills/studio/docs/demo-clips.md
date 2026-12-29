# Demo clips from screen recordings

## When to use
Use this workflow for short demo clips cut from a screen recording. Judge the cut by whether a first-time viewer can follow it, not by file size, format or duration.

## How
Start with a clean, full-resolution recording made for the demo. Edit at 1× speed and trim waits rather than speeding up the footage. Give each function its own short section: show the starting window, trigger the shortcut, show the visible result, then hold on where it lands. Each section runs until its result is visible and has landed, however long that takes; there is no per-function or total length target. Do not turn the demo into a montage. Draw real keycaps on a solid panel, readable at 800 px README width, and add one line saying what to watch. If two functions look alike, separate them with a full-width title. Deliver per [*Media fidelity*](style.md#media-fidelity): H.264 MP4 at source resolution and frame rate, check the destination's current attachment limit.

## Rules that matter
**Section ledger before any handoff.** Write a "what this teaches" table, one row per labelled section (each caption, keycap or title): *claim* (the label text); *ground truth* (the feature's own config, docs or source, or the operator's words; never your own description); *span* (source timestamps); *frames show* (what frames from that span visibly show, written from the frames before reading the label); *match* (yes/no); *ends when* (the visible event the section holds until). A row without ground truth, or with match "no", is a draft: fix the cut or the label, or ask; a draft label never reaches the operator. The reviewer checks every row against frames extracted from that section and notes the result in the row. The ledger travels with the handoff. If a ledger-checked clip is still caught mislabelled, the next review adds a blind describer: a read-only helper given each section's frames with no labels or brief.

Before handoff, inspect frames scaled to README width and watch the full cut. For a repository-hosted preview, reference it with a path relative to the README (for example, `./assets/demo.mp4`) and verify that path resolves on the branch; this is not a GitHub attachment-player embed. For a GitHub video attachment, put the bare uploaded URL on its own line or in a table cell so GitHub renders the player. Do not hand-write a video tag: it can leave only a redirect link. Preview the README on a branch before merge and confirm the GitHub attachment player's source is `private-user-images`. An HTTP 200 response or an encode-spec check is not visual review.

Use Verdigris's [showcase-clips recipe](https://github.com/Algorant/verdigris/blob/main/docs/showcase-clips.md) for the exact commands; do not copy them here.
