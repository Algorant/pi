import { McpServer } from "@modelcontextprotocol/server";
import { serveStdio } from "@modelcontextprotocol/server/stdio";
import { registerMemoryTools } from "./tools.ts";

function createServer(): McpServer {
	const server = new McpServer({ name: "memory", version: "1.0.0" });
	registerMemoryTools(server);
	return server;
}

void serveStdio(createServer);
