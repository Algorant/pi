import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import type { OAuthCredentials, OAuthLoginCallbacks } from "@earendil-works/pi-ai";
import { AGENT_NAME, MCP_SERVER_NAME } from "./identity.ts";

/**
 * Pi never holds a Google credential: agy owns the sign-in in its own store and
 * performs every Google call. Pi's credential record only marks the provider as
 * usable locally, so this marker is not a secret and is never sent anywhere.
 */
export const AGY_OWNS_AUTH = "agy-owns-auth";
const MARKER_EXPIRY = 8.6e15;

export function agyBinary(): string {
	return process.env.PI_AGY_PATH || "agy";
}

/**
 * agy's home for Pi's sessions (its --gemini-dir): the agent definition, agy's
 * settings and its conversations live here. The Google sign-in stays in agy's
 * own keyring; nothing in this directory is a credential.
 */
export function agyHome(): string {
	return join(homedir(), ".pi", "agent", "antigravity", "gemini");
}

/** agy's settings for Pi's sessions: AI Credits (G1 credits and overages) forced off. */
export const AGY_SETTINGS = { useG1Credits: false } as const;

/** One bounded agy invocation that only asks it about its own account. */
export function runAgy(args: readonly string[], timeoutMs: number): Promise<{ code: number; stdout: string; stderr: string }> {
	return new Promise((resolve, reject) => {
		const child = spawn(agyBinary(), args, { cwd: homedir(), stdio: ["ignore", "pipe", "pipe"] });
		let stdout = "";
		let stderr = "";
		const timer = setTimeout(() => child.kill("SIGKILL"), timeoutMs);
		child.stdout.setEncoding("utf8");
		child.stderr.setEncoding("utf8");
		child.stdout.on("data", (chunk: string) => {
			if (stdout.length < 1_000_000) stdout += chunk;
		});
		child.stderr.on("data", (chunk: string) => {
			if (stderr.length < 100_000) stderr += chunk;
		});
		child.once("error", (error) => {
			clearTimeout(timer);
			reject(error);
		});
		child.once("close", (code) => {
			clearTimeout(timer);
			resolve({ code: code ?? 1, stdout, stderr });
		});
	});
}

/**
 * "Logging in" confirms that agy itself is signed in. Pi stores no Google token,
 * reads no agy store, and adds no second account.
 */
export async function login(callbacks: OAuthLoginCallbacks): Promise<OAuthCredentials> {
	callbacks.onProgress?.("Checking the Antigravity CLI sign-in");
	const run = await runAgy(["models"], 60_000);
	if (callbacks.signal?.aborted) throw new Error("Login cancelled");
	if (run.code !== 0 || !run.stdout.includes("gemini-")) {
		throw new Error("The Antigravity CLI is not signed in. Run `agy`, sign in with your Google account, then run /login google-antigravity again.");
	}
	return { access: AGY_OWNS_AUTH, refresh: AGY_OWNS_AUTH, expires: MARKER_EXPIRY };
}

/** The marker never expires in practice; a refresh only re-confirms agy's sign-in. */
export async function refreshToken(credentials: OAuthCredentials, signal: AbortSignal): Promise<OAuthCredentials> {
	signal.throwIfAborted();
	return { ...credentials, access: AGY_OWNS_AUTH, refresh: AGY_OWNS_AUTH, expires: MARKER_EXPIRY };
}

export function resolveApiKey(credentials: OAuthCredentials): string {
	if (!credentials.access) throw new Error("Antigravity is not set up; run /login google-antigravity");
	return AGY_OWNS_AUTH;
}

/** Write agy's settings for Pi's sessions; agy's ACP boot reads `<gemini-dir>/antigravity-cli/settings.json`. */
export async function ensureAgyHome(): Promise<void> {
	const settingsDirectory = join(agyHome(), "antigravity-cli");
	await mkdir(settingsDirectory, { recursive: true, mode: 0o700 });
	await writeFile(join(settingsDirectory, "settings.json"), `${JSON.stringify(AGY_SETTINGS, null, 2)}\n`, { mode: 0o600 });
}

export type BridgeServer = { url: string; token: string; tokenHeader: string; tools: readonly string[] };

/**
 * One agent definition per agy process: agy's own tools are off (`tools: []`) and the
 * Pi bridge's tools are declared eager, so agy offers them as direct tool declarations.
 */
export async function writeSessionAgent(bridge: BridgeServer): Promise<string> {
	const name = `${AGENT_NAME}-${process.pid}-${randomUUID().slice(0, 8)}`;
	const directory = join(agyHome(), "config", "agents", name);
	await mkdir(directory, { recursive: true, mode: 0o700 });
	const definition = {
		name,
		description: "Pi coding agent: every tool runs in Pi.",
		mainAgent: true,
		subagent: false,
		inheritCustomizations: false,
		tools: [],
		mcpServers: [{
			name: MCP_SERVER_NAME,
			url: bridge.url,
			serverUrl: bridge.url,
			headers: { [bridge.tokenHeader]: bridge.token },
			tools: Object.fromEntries(bridge.tools.map((tool) => [tool, { eager: true }])),
		}],
	};
	await writeFile(join(directory, "agent.md"), `---\n${JSON.stringify(definition, null, 2)}\n---\n\nUse the Pi tools for all work.\n`, { mode: 0o600 });
	return name;
}

export async function removeSessionAgent(name: string): Promise<void> {
	await rm(join(agyHome(), "config", "agents", name), { recursive: true, force: true });
}
