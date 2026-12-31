This is my current [pi](https://github.com/earendil-works/pi) setup.

It's got extensions, skills, and associated tools that I integrate with my main workflow.

![A dark Pi terminal showing the box around a Decision with three lettered options and the footer with two quota bars.](extensions/pi-ui/showcase.png)

## How to use this repo

Do not clone or try to install anything from here.
Instead: point your agent at this repo, or at one part of it, and ask it to build that piece in your own setup.
It's a showroom, not an installer.

## Extensions

- **[pi-providers](extensions/pi-providers/README.md)** — How much of each plan I have used, read when Pi starts
- **[pi-search](extensions/pi-search/README.md)** — Pi finds files and lines, with the code around each hit
- **[pi-todos](extensions/pi-todos/README.md)** — A small todo list for the current session
- **[pi-ui](extensions/pi-ui/README.md)** — My small changes to how Pi looks in the terminal
- **[pi-web-tools](extensions/pi-web-tools/README.md)** — My X bookmarks, saved as notes in Obsidian

## Skills

- **[audit](skills/audit/README.md)** — A second look at a project's code that changes nothing
- **[browsing](skills/browsing/README.md)** — Pi drives my real Chromium through browse, signed in as me
- **[memory](skills/memory/README.md)** — The skill half of [memory](memory/README.md): it tells Pi what is worth keeping
- **[scriptify](skills/scriptify/README.md)** — One reviewed script for the steps only I can run
- **[studio](skills/studio/README.md)** — My design standards for CLIs, reports, pages and UI, plus diagrams, documents, clips and video
- **[tandem](skills/tandem/README.md)** — My task board for people and agents, and how Pi works it
- **[utils](skills/utils/README.md)** — Everyday tools Pi uses the way I do
- **[xurl](skills/xurl/README.md)** — The skill half of [pi-web-tools](extensions/pi-web-tools/README.md): it tells Pi how to read X and save my bookmarks as notes

## MCP

- **[browse](mcp/browse/README.md)** — Local stdio MCP server, called from codemode: drives my real Chromium for tabs, page scripting and signed-in sites
- **[Ketch](mcp/ketch/README.md)** — Local stdio MCP server, called from codemode: web research with search, page scraping, docs and code search, crawling and tagged bookmarks
- **[memory](memory/README.md)** — One shared local stdio MCP server, called from codemode: Pi remembers things across chats, as notes in my Obsidian vault, and can search, read, write and edit them

## Dependencies

- **[pi](https://github.com/earendil-works/pi)** — the agent harness that loads these extensions and skills and connects to the MCP servers
- **[Obsidian](https://obsidian.md/)** — the vault where memory and bookmark notes live
- **[Ketch](https://github.com/Algorant/ketch)** — the web research MCP server for search, scraping, docs, code and bookmarks
- **browse** — the local Chromium driver behind the browsing skill and browse MCP server

**Related projects:** **Tandem** is a separate task-board app used by the tandem skill; **[Verdigris](https://github.com/Algorant/omarchy-verdigris-theme)** is a separate dark theme whose palette Studio uses.

## License

[MIT](LICENSE)
