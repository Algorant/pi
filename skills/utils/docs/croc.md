# File transfers — one-off croc file transfer (xfer)

`croc` moves files and folders between two machines or people. This is a
one-off transfer, not synchronization, mirroring, or background replication.
Prefer one normal croc send and one interactive receive with a **fresh code**,
including between authorized hosts. Start the sender before launching the receiver (see
[Sender-first startup order](#sender-first-startup-order)).

Without a configured override, croc uses its default **public relay for
rendezvous**; it may then transfer data directly. Tailscale or SSH provides a
way to control the other terminal, not a replacement for croc's rendezvous.
Do not claim this is relay-free, and do not silently select or configure a private relay. Never add `--relay`, `--pass`, `--remember`, or a
persistent relay setting without a separate explicit request.

## Control both terminals

A machine is not whichever agent happens to be live there. Never inject
transfer commands into an unrelated Agent terminal based on its title, cwd, or
idle state. Use ordinary terminal processes in surfaces dedicated to the
transfer.

1. Locate the exact source and an **existing, explicit** recipient directory;
   distinguish WSL `~/Downloads` from Windows Downloads. Check that croc is
   available on both machines. For a directory, send its directory path, not
   just its contents. Note any existing destination name; `--rename` preserves
   it rather than overwriting it.
2. Use one fresh sender and one fresh receiver terminal; do not reuse a
   previous sender's code-bearing scrollback. Run the receiver on a remote
   machine through verified SSH from a local terminal. Leave focus unchanged.
3. For SSH routing, use Tailscale status/MagicDNS to locate the intended machine,
   then verify SSH independently: being online does not imply SSH access.
   Ordinary SSH's first-connection host-key prompt is sufficient when the operator
   chooses to trust that host; do not invent a fingerprint enrollment script
   or disable host-key checking. Use passwordless SSH when verified, with
   `ssh -tt` for the interactive croc receiver. If SSH requires an operator
   password, let the operator enter it in the dedicated terminal. For a durable SSH
   key installation, confirm the direction(s) of access before changing
   `authorized_keys`; use `scriptify` for a genuine user-run login handoff,
   not just because SSH takes multiple commands.
4. If there is no remote execution path, ask the operator to run the receiver in
   an operator-owned terminal. Do not invent unattended access.

## Fresh-code transfer

Start the sender first, keeping its native progress visible. Explicitly remove
any ambient machine-global secret so this really generates a fresh code:

```sh
env -u CROC_SECRET croc --disable-clipboard send <file-or-folder> [more-files-or-folders ...]
```

Keep its output in the sender terminal; `--disable-clipboard` avoids copying
the code to the clipboard. Start the receiver in its own interactive terminal,
with an explicit existing destination:

```sh
env -u CROC_SECRET croc --out <destination> --rename
```

Observe the sender's instruction block and confirm it is still running before
starting the receiver. For SSH, run that recipient command through the verified
`ssh -tt` route, using `BatchMode=yes` when key access already works. Do not
re-enroll keys, ask for a password, or start the receiver before the sender
merely to demonstrate readiness. No code belongs in an SSH command.

Confirm the offered names/count/size against the authorized source, then send
`y` and Enter yourself. Do not add `--yes` or ask the operator to copy codes or
approve routine plumbing when both terminals are controllable. For an external
recipient without a controlled terminal, give the fresh code only to that
intended recipient through an already trusted channel.

Never run under shell tracing or record a code in chat, files, logs, memory,
Git, or task evidence. The code may be echoed in the transfer terminal:
inspect via in-process redaction or fixed status/exit/progress markers, never
return the raw instruction block. If private native input is unavailable,
report that concrete blocker instead of leaking the code through CLI arguments.

The code is a per-transfer secret for the intended recipient only. On Unix,
never give it as a `croc` command-line argument or `--code`, and never enable
`--classic`; croc rejects command-line receive codes for security
(CVE-2023-43621). Do not switch to the machine-global shared secret
implicitly.

## Presentation and completion

Launch each side as `bash --noprofile --norc -c '<transfer command>'`,
avoiding zsh startup banners, aliases and mangled long pasted command lines.
No new Pi tool, terminal framework, or persistent service is needed.

- Print a short colored header with the exact source/destination, count/size
  and current phase.
- Launch the sender first. Only launch the receiver's croc process after
  inspecting the sender startup.
- Show croc's own percentage, byte counts, speed and ETA; do not invent a
  percentage or use `--quiet` on the fresh-code sender.
- Wrap each command to capture its real exit immediately and print a unique,
  anchored per-side marker, then keep the terminal open. SSH must return
  croc's status. Match an emitted marker line, not text in the echoed shell
  command.
- After both exits are zero, verify the received names/count/size; use content
  checksums when warranted. Then give the operator a sanitized “Verified”
  receipt showing hosts, destination, totals and both exits, and close the
  code-bearing terminals.
- On failure, retain the owned terminals and report the exact value-free
  error. Do not silently restart, change transport, or show a success receipt.

## Sender-first startup order

Start the sender before the receiver. A spawned process, instruction banner, or
established TCP socket is **not** proof of completed relay registration, so
never turn a fixed sleep into a readiness guarantee. The tested default is the
staged sender-first interactive flow above, not a simultaneous unattended
launch. If the receiver is refused, report the error without exposing the code.
## Verify and clean up

A submitted command or waiting receiver is not proof of delivery. Require
zero exits on **both** sides, then verify the expected file/folder exists at
the explicit destination; check count/size for a multi-file directory. Only
report non-sensitive filenames and outcome, never either kind of code. Keep
failed output available long enough to report the value-free error; do not
relaunch another transfer automatically. Once verified, keep the sanitized
receipt described above. Remove only temporary files and live transfer
surfaces created for this operation; never remove the user's source or
received files. Close the retained receipt when the operator requests it.

Out of scope: ongoing sync, `croc store`, `croc ssh`, installing croc, firewall
changes, private relay configuration, unattended restart, and overwriting
existing files. croc's internal Tailcat/Tailscale transport is croc's own
userspace network, not the operator's tailnet.
