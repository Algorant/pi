import { spawn } from "node:child_process";
import { KetchCancelledError } from "./ketch-support";

// Internal stdio MCP client for Ketch's `search` tool, and nothing else. Pi's MCP support (mcp.json,
// pi.registerMcpServer) can only register a server whose tools Pi then exposes to scripts and the system
// prompt; this extension must not add such tools. Pi exposes no client API and ships no MCP SDK, so the
// handful of JSON-RPC messages a single call needs are spoken directly. One short-lived `ketch mcp serve`
// process per search: no daemon, nothing to reconnect.
//
// Success is Ketch's structured output only: `{ backend, errors, results, warnings }`, with a non-empty
// `backend`. Ketch reports `backend` (the provider that actually answered) and `errors` (each provider that
// failed before it) only when the operator config leaves the backend to `backend=auto` with a
// `search_order`; a response without it is an operator configuration error, never parsed from MCP text.

const PROTOCOL_VERSION = "2025-06-18";
const STDERR_LIMIT = 8_192;
const ERROR_TEXT_LIMIT = 400;
// Same bound as the CLI path's execFile maxBuffer: no more than this in one line or in total.
const MAX_STDOUT_BYTES = 10 * 1024 * 1024;
// After SIGTERM, a child that has not exited by now is killed.
const KILL_GRACE_MS = 2_000;

export const MISSING_BACKEND = "ketch search returned no `backend`, so the provider that answered is unknown. The operator must set `ketch config set backend auto` (with `ketch config set search_order brave,exa`); Pi does not select a provider.";

export type KetchSearchOutput = {
	backend: string;
	errors: Record<string, string>;
	results: Array<Record<string, unknown>>;
	warnings: string[];
};

type CallResult = { content?: Array<{ type?: string; text?: string }>; structuredContent?: unknown; isError?: boolean };
type JsonRpcMessage = { id?: number; result?: unknown; error?: { code?: number; message?: string } };

function boundedText(value: unknown, max = ERROR_TEXT_LIMIT): string {
	const text = String(value ?? "").replace(/\s+/g, " ").trim();
	return text.length <= max ? text : `${text.slice(0, max - 1)}…`;
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function checkInitialize(result: unknown): void {
	if (!isRecord(result) || typeof result.protocolVersion !== "string" || !result.protocolVersion || !isRecord(result.serverInfo) || result.serverInfo.name !== "ketch") {
		throw new Error("ketch mcp serve did not complete the MCP initialize handshake");
	}
}

function parseOutput(result: CallResult): KetchSearchOutput {
	const out = result.structuredContent;
	if (!isRecord(out)) throw new Error("ketch search returned no structured result");
	if (typeof out.backend !== "string" || !out.backend.trim()) throw new Error(MISSING_BACKEND);
	const rawResults = out.results ?? [];
	if (!Array.isArray(rawResults) || !rawResults.every(item => isRecord(item) && typeof item.url === "string" && item.url && typeof item.title === "string")) {
		throw new Error("ketch search returned results in an unexpected shape");
	}
	const errors: Record<string, string> = {};
	if (out.errors !== undefined && out.errors !== null) {
		if (!isRecord(out.errors)) throw new Error("ketch search returned errors in an unexpected shape");
		for (const [provider, message] of Object.entries(out.errors)) errors[provider] = boundedText(message);
	}
	const warnings = out.warnings ?? [];
	if (!Array.isArray(warnings)) throw new Error("ketch search returned warnings in an unexpected shape");
	return { backend: out.backend.trim(), errors, results: rawResults as Array<Record<string, unknown>>, warnings: warnings.map(String) };
}

export function ketchMcpSearch(query: string, limit: number, signal?: AbortSignal, timeoutMs = 60_000): Promise<KetchSearchOutput> {
	return new Promise((resolve, reject) => {
		const child = spawn("ketch", ["mcp", "serve"], { stdio: ["pipe", "pipe", "pipe"] });
		child.stdout.setEncoding("utf8");
		child.stderr.setEncoding("utf8");
		let settled = false;
		let initialized = false;
		let pending = "";
		let received = 0;
		let stderr = "";
		let killTimer: NodeJS.Timeout | undefined;

		const finish = (outcome: () => void) => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			signal?.removeEventListener("abort", abort);
			child.stdin.destroy();
			child.kill("SIGTERM");
			if (child.exitCode === null && child.signalCode === null) {
				killTimer = setTimeout(() => child.kill("SIGKILL"), KILL_GRACE_MS);
				killTimer.unref();
				child.once("close", () => clearTimeout(killTimer));
			}
			outcome();
		};
		const fail = (err: unknown) => finish(() => reject(err));
		const abort = () => fail(new KetchCancelledError("ketch command cancelled"));
		const timer = setTimeout(() => fail(new Error(`ketch search timed out after ${timeoutMs}ms`)), timeoutMs);
		const send = (message: object) => {
			if (!settled) child.stdin.write(`${JSON.stringify(message)}\n`);
		};

		const handle = (message: JsonRpcMessage) => {
			if (message.error) {
				fail(new Error(boundedText(message.error.message ?? "ketch mcp request failed", 1_000)));
			} else if (message.id === 1) {
				checkInitialize(message.result);
				initialized = true;
				send({ jsonrpc: "2.0", method: "notifications/initialized" });
				send({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "search", arguments: { query, limit } } });
			} else if (message.id === 2) {
				if (!initialized) throw new Error("ketch mcp serve answered before the MCP initialize handshake");
				if (!isRecord(message.result)) throw new Error("ketch mcp search returned no result");
				const result = message.result as CallResult;
				if (result.isError) {
					const text = result.content?.find(block => block.type === "text")?.text;
					throw new Error(boundedText(text ?? "ketch mcp search failed", 1_000));
				}
				const output = parseOutput(result);
				finish(() => resolve(output));
			}
		};

		child.stdout.on("data", (chunk: string) => {
			if (settled) return;
			received += chunk.length;
			pending += chunk;
			if (received > MAX_STDOUT_BYTES || pending.length > MAX_STDOUT_BYTES) {
				fail(new Error(`ketch mcp serve output exceeded ${MAX_STDOUT_BYTES} characters`));
				return;
			}
			let newline: number;
			while (!settled && (newline = pending.indexOf("\n")) >= 0) {
				const line = pending.slice(0, newline).trim();
				pending = pending.slice(newline + 1);
				if (!line) continue;
				try {
					handle(JSON.parse(line));
				} catch (err) {
					fail(err);
				}
			}
		});
		child.stderr.on("data", (chunk: string) => {
			if (stderr.length < STDERR_LIMIT) stderr += chunk;
		});
		// A closed pipe (EPIPE) or spawn failure arrives as an error event; it must settle the call, not crash Pi.
		child.stdin.on("error", fail);
		child.stdout.on("error", fail);
		child.stderr.on("error", fail);
		child.on("error", fail);
		child.on("close", code => fail(new Error(boundedText(stderr, 1_000) || `ketch mcp serve exited with code ${code}`)));

		if (signal?.aborted) {
			abort();
			return;
		}
		signal?.addEventListener("abort", abort, { once: true });
		send({
			jsonrpc: "2.0",
			id: 1,
			method: "initialize",
			params: { protocolVersion: PROTOCOL_VERSION, capabilities: {}, clientInfo: { name: "pi-web-tools", version: "1" } },
		});
	});
}
