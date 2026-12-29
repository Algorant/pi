# Search

Global Pi registers the direct `search` tool through
[`extensions/pi-search/index.ts`](../extensions/pi-search/index.ts); no search MCP entry is needed in Pi.
The same server can be used as a stdio MCP server by other clients.

From this directory, install the locked dependencies once per checkout
and after lock changes:

```sh
bun install --frozen-lockfile
```

Runtime: Bun and ripgrep (`rg`) on PATH, plus this directory's Bun-managed
native FFF package and MCP SDK. The native package must support the host.
The extension launches `bun run <checkout>/search/server.ts --worker`
from the session cwd; a separate MCP client should run
`bun run <checkout>/search/server.ts` without `--worker`.
