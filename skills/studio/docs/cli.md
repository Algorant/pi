# CLI design and integration

Before any layout is written, compare hierarchy and readability against a real dark terminal output: aligned columns, muted metadata, bright primary labels and subtle Verdigris roles.

The one standard for the operator's command-line tools. Install the latest version, through mise where the project uses it; pin only when the operator approves. New CLIs follow it by default. For an existing CLI, these stay as they are unless that project's own task changes them: whether `--json` exists and where the flag goes, the error text on stderr, and the exit codes. Scripts and hooks may depend on them. A project's rules keep only its own facts: the command name, how to install it, and its e2e.

**Probe safely.** Before running `cmd --help` or a bogus flag, read the argument parsing. Confirm that both exit before any side effect. If that is unclear, read the source instead of running the command.

Machine checks:

1. `cmd --help` and `-h` exit 0, print to stdout and run nothing.
2. stdout holds data only. Hints, warnings and errors go to stderr.
3. Exit codes: 0 ok, 1 failed, 2 usage error. A project defines 3 and above for its own meanings.
4. An unknown flag gives a one-line error and a `--help` hint, exits nonzero and runs nothing.
5. `--json`, where offered, prints only JSON on stdout and only ever adds fields. Errors in JSON form are optional.
6. Color only on a TTY. None with `NO_COLOR` or `TERM=dumb`, or when piped.
7. On PATH through one documented install. Nothing internal is exposed on PATH.

Terminal presentation (render it on a dark terminal):

8. Hierarchy: a usage line, then the commands in groups, then 2–4 examples. The most common command comes first.
9. Alignment: the description columns line up, and nothing breaks mid-word at 80 or 60 columns (`COLUMNS=60`, a narrow SSH pane).
10. Plain pipes: `cmd --help | cat` and `NO_COLOR=1` still read clearly. Color carries no meaning on its own.

Quick check: `cmd --help | cat; cmd --bogus; echo $?; cmd <read> --json | jq .`, run only after the safety read above.

Free to vary: language and framework, how commands are grouped, whether `--json` is global or per verb, and how errors look in JSON mode.
