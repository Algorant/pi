import { randomBytes, timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";

const MAX_BODY_BYTES = 32 * 1024 * 1024;
const MCP_PROTOCOL_VERSION = "2025-06-18";
export const BRIDGE_TOKEN_HEADER = "x-pi-bridge-token";

export type McpTool = { name: string; description: string; inputSchema: unknown };

export type McpContent = { type: "text"; text: string } | { type: "image"; data: string; mimeType: string };

export type McpToolOutput = { content: McpContent[]; isError?: boolean };

export type ToolCallHandler = (name: string, args: Record<string, unknown>) => Promise<McpToolOutput>;

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Loopback MCP server (streamable HTTP, JSON responses) exposing Pi's tools to agy.
 * Every request must carry the bridge token; a `tools/call` stays open until Pi
 * has executed the tool and handed back its result.
 */
export class ToolBridge {
	readonly #server: Server;
	readonly #tools: ReadonlyMap<string, McpTool>;
	readonly #onCall: ToolCallHandler;
	readonly token = randomBytes(24).toString("base64url");
	#port = 0;
	#closed = false;

	constructor(tools: readonly McpTool[], onCall: ToolCallHandler) {
		this.#tools = new Map(tools.map((tool) => [tool.name, tool]));
		if (this.#tools.size !== tools.length) throw new Error("Duplicate Pi tool name in the Antigravity bridge");
		this.#onCall = onCall;
		this.#server = createServer((request, response) => this.#handle(request, response));
	}

	get toolNames(): string[] {
		return [...this.#tools.keys()];
	}

	get url(): string {
		return `http://127.0.0.1:${this.#port}/mcp`;
	}

	async listen(): Promise<void> {
		await new Promise<void>((resolve, reject) => {
			this.#server.once("error", reject);
			this.#server.listen(0, "127.0.0.1", () => {
				this.#server.off("error", reject);
				resolve();
			});
		});
		const address = this.#server.address();
		if (typeof address !== "object" || address === null) throw new Error("Antigravity tool bridge did not bind");
		this.#port = address.port;
	}

	#authorized(request: IncomingMessage): boolean {
		const presented = request.headers[BRIDGE_TOKEN_HEADER];
		if (typeof presented !== "string") return false;
		const expected = Buffer.from(this.token);
		const actual = Buffer.from(presented);
		return actual.length === expected.length && timingSafeEqual(actual, expected);
	}

	#handle(request: IncomingMessage, response: ServerResponse): void {
		if (this.#closed) {
			response.writeHead(503).end();
			return;
		}
		if (request.url !== "/mcp") {
			response.writeHead(404).end();
			return;
		}
		if (!this.#authorized(request)) {
			response.writeHead(401).end();
			return;
		}
		if (request.method !== "POST") {
			// No server-initiated stream: every answer is a JSON response to its POST.
			response.writeHead(405).end();
			return;
		}
		let body = "";
		let size = 0;
		request.setEncoding("utf8");
		request.on("data", (chunk: string) => {
			size += Buffer.byteLength(chunk);
			if (size > MAX_BODY_BYTES) {
				response.writeHead(413).end();
				request.destroy();
				return;
			}
			body += chunk;
		});
		request.on("end", () => {
			let message: unknown;
			try {
				message = JSON.parse(body);
			} catch {
				response.writeHead(400).end();
				return;
			}
			if (!isRecord(message) || message.jsonrpc !== "2.0") {
				response.writeHead(400).end();
				return;
			}
			const id = message.id;
			if (typeof id !== "number" && typeof id !== "string") {
				// Notifications get no JSON-RPC answer.
				response.writeHead(202).end();
				return;
			}
			void this.#answer(message, id).then((reply) => {
				if (response.writableEnded) return;
				response.writeHead(200, { "Content-Type": "application/json" });
				response.end(JSON.stringify({ jsonrpc: "2.0", id, ...reply }));
			});
		});
	}

	async #answer(message: Record<string, unknown>, id: number | string): Promise<Record<string, unknown>> {
		const params = isRecord(message.params) ? message.params : {};
		switch (message.method) {
			case "server/discover":
				return { result: { protocolVersion: MCP_PROTOCOL_VERSION, serverCapabilities: { tools: {} }, serverInfo: { name: "pi", version: "1" } } };
			case "initialize":
				return { result: { protocolVersion: MCP_PROTOCOL_VERSION, capabilities: { tools: {} }, serverInfo: { name: "pi", version: "1" } } };
			case "ping":
				return { result: {} };
			case "tools/list":
				return { result: { tools: [...this.#tools.values()] } };
			case "tools/call": {
				const name = typeof params.name === "string" ? params.name : "";
				if (!this.#tools.has(name)) return { error: { code: -32602, message: `Unknown Pi tool: ${name.slice(0, 80)}` } };
				const args = isRecord(params.arguments) ? { ...params.arguments } : {};
				// agy adds its own progress label to every call; Pi's tools do not take it.
				delete args.toolSummary;
				try {
					return { result: await this.#onCall(name, args) };
				} catch {
					return { result: { content: [{ type: "text", text: "Pi tool call was cancelled" }], isError: true } };
				}
			}
			default:
				return { error: { code: -32601, message: `Method not found (request ${String(id).slice(0, 40)})` } };
		}
	}

	close(): void {
		if (this.#closed) return;
		this.#closed = true;
		this.#server.closeAllConnections();
		this.#server.close();
	}
}
