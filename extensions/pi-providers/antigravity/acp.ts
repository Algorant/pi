import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { agyBinary, agyHome } from "./agy.ts";
import { MCP_SERVER_NAME, SYSTEM_APPENDIX } from "./identity.ts";

const START_TIMEOUT_MS = 90_000;

export type AcpToolCall = {
	toolCallId?: string;
	name?: string;
	args?: Record<string, unknown>;
	title?: string;
	status?: string;
};

export type AcpUpdate = {
	sessionId: string;
	update: Record<string, unknown> & { sessionUpdate?: string };
};

export type AcpPermissionRequest = {
	sessionId: string;
	toolCall?: AcpToolCall;
	options?: Array<{ optionId?: string; kind?: string; name?: string }>;
};

export type AcpStartOptions = {
	cwd: string;
	/** agy agent definition that declares the bridge and switches agy's own tools off. */
	agent: string;
	/** Pi's tool bridge, already listening on loopback. */
	mcp: { url: string; token: string; tokenHeader: string };
	onUpdate(update: AcpUpdate): void;
	onPermission(request: AcpPermissionRequest): Promise<{ optionId: string } | "cancelled">;
	signal?: AbortSignal;
};

type Pending = { resolve(value: unknown): void; reject(error: Error): void; timer?: ReturnType<typeof setTimeout> };

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * One ACP connection to `agy acp`. Newline-delimited JSON-RPC over stdio: requests carry
 * ids, notifications carry none, and agy asks back for tool permission.
 */
export class AcpClient {
	readonly #child: ChildProcessWithoutNullStreams;
	readonly #pending = new Map<number, Pending>();
	readonly #options: AcpStartOptions;
	#nextId = 1;
	#buffer = "";
	#closed = false;
	readonly exited: Promise<number>;

	get pid(): number {
		return this.#child.pid ?? 0;
	}

	private constructor(child: ChildProcessWithoutNullStreams, options: AcpStartOptions) {
		this.#child = child;
		this.#options = options;
		child.stdout.setEncoding("utf8");
		child.stdout.on("data", (chunk: string) => this.#read(chunk));
		child.stderr.resume();
		child.stdin.on("error", () => undefined);
		this.exited = new Promise((resolve) => {
			child.once("close", (code) => {
				this.#failAll(new Error(`Antigravity exited with code ${code ?? 1}`));
				resolve(code ?? 1);
			});
		});
	}

	static async start(options: AcpStartOptions): Promise<AcpClient> {
		// agy signals its own process group when it manages tool subprocesses, so it
		// runs in a group of its own instead of Pi's.
		const child = spawn(agyBinary(), ["acp", "--gemini-dir", agyHome(), "--agent", options.agent], {
			cwd: options.cwd,
			stdio: ["pipe", "pipe", "pipe"],
			detached: true,
		}) as ChildProcessWithoutNullStreams;
		const client = new AcpClient(child, options);
		try {
			await client.request("initialize", {
				protocolVersion: 1,
				clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
				clientInfo: { name: "pi", title: "Pi coding agent", version: "1" },
			}, START_TIMEOUT_MS);
			return client;
		} catch (error) {
			client.close();
			throw error;
		}
	}

	#read(chunk: string): void {
		this.#buffer += chunk;
		for (let index = this.#buffer.indexOf("\n"); index >= 0; index = this.#buffer.indexOf("\n")) {
			const line = this.#buffer.slice(0, index).trim();
			this.#buffer = this.#buffer.slice(index + 1);
			if (!line) continue;
			let message: unknown;
			try {
				message = JSON.parse(line);
			} catch {
				continue;
			}
			if (isRecord(message)) this.#dispatch(message);
		}
	}

	#dispatch(message: Record<string, unknown>): void {
		const id = message.id;
		if (typeof id === "number" && typeof message.method !== "string") {
			const pending = this.#pending.get(id);
			if (!pending) return;
			this.#pending.delete(id);
			if (pending.timer) clearTimeout(pending.timer);
			const error = message.error;
			if (isRecord(error)) {
				const text = typeof error.message === "string" ? error.message : "Antigravity request failed";
				pending.reject(new Error(text));
			} else {
				pending.resolve(message.result);
			}
			return;
		}
		const method = message.method;
		const params = isRecord(message.params) ? message.params : {};
		if (method === "session/update") {
			this.#options.onUpdate(params as AcpUpdate);
			return;
		}
		if (method === "session/request_permission") {
			void this.#answerPermission(id, params as AcpPermissionRequest);
		}
	}

	async #answerPermission(id: unknown, request: AcpPermissionRequest): Promise<void> {
		if (typeof id !== "number" && typeof id !== "string") return;
		let outcome: unknown;
		try {
			const answer = await this.#options.onPermission(request);
			outcome = answer === "cancelled" ? { outcome: "cancelled" } : { outcome: "selected", optionId: answer.optionId };
		} catch {
			outcome = { outcome: "cancelled" };
		}
		this.#write({ jsonrpc: "2.0", id, result: { outcome } });
	}

	#write(message: unknown): void {
		if (this.#closed) return;
		try {
			this.#child.stdin.write(`${JSON.stringify(message)}\n`);
		} catch {
			// A closed pipe means the process is gone; the exit handler settles callers.
		}
	}

	request(method: string, params: unknown, timeoutMs?: number): Promise<unknown> {
		if (this.#closed) return Promise.reject(new Error("Antigravity connection is closed"));
		const id = this.#nextId++;
		return new Promise((resolve, reject) => {
			const pending: Pending = { resolve, reject };
			if (timeoutMs !== undefined) {
				pending.timer = setTimeout(() => {
					this.#pending.delete(id);
					reject(new Error(`Antigravity did not answer ${method} within ${Math.round(timeoutMs / 1000)}s`));
				}, timeoutMs);
			}
			this.#pending.set(id, pending);
			this.#write({ jsonrpc: "2.0", id, method, params });
		});
	}

	notify(method: string, params: unknown): void {
		this.#write({ jsonrpc: "2.0", method, params });
	}

	/** Start a session whose only tools are the Pi bridge's. */
	async newSession(cwd: string, toolsDescription: string): Promise<Record<string, unknown>> {
		const { url, token, tokenHeader } = this.#options.mcp;
		const result = await this.request("session/new", {
			cwd,
			mcpServers: [{ type: "http", name: MCP_SERVER_NAME, url, headers: [{ name: tokenHeader, value: token }] }],
			_meta: { antigravity: { systemPrompt: { append: `${SYSTEM_APPENDIX}\n\n${toolsDescription}` } } },
		}, START_TIMEOUT_MS);
		if (!isRecord(result) || typeof result.sessionId !== "string") {
			throw new Error("Antigravity did not start a session");
		}
		return result;
	}

	#failAll(error: Error): void {
		for (const pending of this.#pending.values()) {
			if (pending.timer) clearTimeout(pending.timer);
			pending.reject(error);
		}
		this.#pending.clear();
	}

	close(): void {
		if (this.#closed) return;
		this.#closed = true;
		this.#failAll(new Error("Antigravity connection closed"));
		this.#child.kill("SIGKILL");
	}
}
