This is my current [pi](https://github.com/earendil-works/pi) setup.

It's got extensions, skills, and associated tools that I integrate with my main workflow.

## How to use this repo

Do not clone or try to install anything from here.
Instead: point your agent at this repo, or at one part of it, and ask it to build that piece in your own setup.
It's a showroom, not an installer.

## Core setup

- **[pi](https://github.com/earendil-works/pi)** — the agent harness
- **[tandem](https://github.com/Algorant/tandem)** — my agent task management system, written in blood.
- **[obsidian](https://obsidian.md/)** — where my pi memory goes
- **[ketch](https://github.com/Algorant/ketch)** — web search and research

## Pi in Herdr

- **[herdr](https://github.com/herdrdev/herdr-app)** — the agentic terminal app for this setup. It's divided into two parts: the frontend app (herdr) and the 'core' (hc).
- **[herdra](https://github.com/Algorant/herdra)** — my orchestration protocol for this setup. I talk to one agent, and it delegates to the fleet.

## Pi in Tern

- **[lanTern](https://github.com/Algorant/lanTern)** — my Pi workspace in Tern.
- **Board** — see what my agents are working on and who's handling it.
- **Review** — see results and make decisions alongside the conversation.

## Extensions

These are part of my setup; not all of their support files are included here.

- **pi-agency** — records failed tool calls without saving their arguments or output
- **pi-images** — shrinks images sent to the model and leaves images from completed runs out of later requests, without changing the originals
- **pi-memory** — my simple memory system, which goes to my Obsidian vault
- **pi-providers** — all things related to various providers and my settings for them
- **pi-search** — local file and content search with surrounding lines
- **pi-todos** — a small todo list for the current session, shown in that Pi's own pane
- **pi-ui** — my custom UI tweaks: quota bars in the footer and a box around decisions
- **pi-web-tools** — syncs, reads, and curates my X bookmarks in Obsidian

## Skills

- **audit** — WIP, what I reference when I want to review something or give it another pass
- **browsing** — the browser an agent uses: my real Chromium through browse
- **memory** — companion skill to pi-memory
- **scriptify** — skill for turning requests into reviewed scripts when I need to run something myself
- **studio** — house style for diagrams, drawings, video, and other artifacts, using tools like Excalidraw and Pele
- **tandem** — skill for working with Tandem v2 tasks, reviews, and Inbox messages
- **utils** — catch-all skill for common agentic utilities: secrets, worktrees, and how I prefer CLIs to work
- **xurl** — skill to use xurl, a CLI for X/Twitter

## Dependencies

[pi](https://github.com/earendil-works/pi) · [herdr](https://github.com/herdrdev/herdr-app) · [fnox](https://github.com/jdx/fnox) · [ketch](https://github.com/Algorant/ketch) · [obsidian](https://obsidian.md/) · [worktrunk](https://github.com/max-sixty/worktrunk) · [xurl](https://github.com/xdevplatform/xurl)

## Theme

[Verdigris](https://github.com/Algorant/omarchy-verdigris-theme)

## License

[MIT](LICENSE)
