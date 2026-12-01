import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { lstat, mkdir, readdir, readFile, readlink, rm, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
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
const SESSION_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;
const STALE_GRACE_MS = 5 * 60 * 1000;

function sessionDirectories(): { brain: string; conversations: string; annotations: string; logs: string } {
	const root = join(agyHome(), "antigravity-cli");
	return {
		brain: join(root, "brain"),
		conversations: join(root, "conversations"),
		annotations: join(root, "annotations"),
		logs: join(root, "log"),
	};
}

/** agy's ACP process for this exact gemini home, keyed by any conversation DB it holds open. */
async function liveAgySessions(): Promise<Set<string> | undefined> {
	const directories = sessionDirectories();
	const live = new Set<string>();
	let pids: string[];
	try {
		pids = await readdir("/proc");
	} catch {
		return undefined;
	}
	for (const entry of pids) {
		if (!/^\d+$/u.test(entry)) continue;
		const processDirectory = join("/proc", entry);
		let args: string[];
		try {
			args = (await readFile(join(processDirectory, "cmdline"), "utf8")).split("\0").filter(Boolean);
		} catch {
			continue;
		}
		const geminiDirIndex = args.indexOf("--gemini-dir");
		if (args[1] !== "acp" || geminiDirIndex < 0 || resolve(args[geminiDirIndex + 1] ?? "") !== resolve(agyHome())) continue;
		let descriptors: string[];
		try {
			descriptors = await readdir(join(processDirectory, "fd"));
		} catch {
			continue;
		}
		for (const descriptor of descriptors) {
			let target: string;
			try {
				target = await readlink(join(processDirectory, "fd", descriptor));
			} catch {
				continue;
			}
			const prefix = `${resolve(directories.conversations)}/`;
			if (!target.startsWith(prefix)) continue;
			const file = target.slice(prefix.length);
			const match = file.match(/^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.db(?:-(?:wal|shm))?$/iu);
			if (match) live.add(match[1].toLowerCase());
		}
	}
	return live;
}

async function annotationPaths(id: string): Promise<string[]> {
	const directory = sessionDirectories().annotations;
	try {
		return (await readdir(directory))
			.filter((name) => name === id || (name.startsWith(`${id}.`) && /^[0-9a-f-]{36}(?:\.[a-z0-9]+)?$/iu.test(name)))
			.map((name) => join(directory, name));
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
		throw error;
	}
}

async function sessionIds(): Promise<Set<string>> {
	const directories = sessionDirectories();
	const ids = new Set<string>();
	for (const [directory, pattern] of [
		[directories.brain, SESSION_ID],
		[directories.conversations, /^[0-9a-f-]{36}\.db(?:-(?:wal|shm))?$/iu],
	] as const) {
		try {
			for (const name of await readdir(directory)) {
				if (!pattern.test(name)) continue;
				const id = directory === directories.brain ? name : name.replace(/\.db(?:-(?:wal|shm))?$/iu, "");
				if (SESSION_ID.test(id)) ids.add(id.toLowerCase());
			}
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
		}
	}
	try {
		for (const name of await readdir(directories.annotations)) {
			const id = name.slice(0, 36);
			if (SESSION_ID.test(id) && (name === id || (name.startsWith(`${id}.`) && /^[0-9a-f-]{36}(?:\.[a-z0-9]+)?$/iu.test(name)))) ids.add(id.toLowerCase());
		}
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
	}
	return ids;
}

async function newestSessionModification(id: string): Promise<number> {
	const directories = sessionDirectories();
	const brain = join(directories.brain, id);
	const paths = [
		join(directories.conversations, `${id}.db`),
		join(directories.conversations, `${id}.db-wal`),
		join(directories.conversations, `${id}.db-shm`),
		...(await annotationPaths(id)),
	];
	let newest = 0;
	const inspect = async (path: string, recurse: boolean): Promise<void> => {
		try {
			const info = await lstat(path);
			newest = Math.max(newest, info.mtimeMs);
			if (recurse && info.isDirectory()) {
				for (const entry of await readdir(path)) await inspect(join(path, entry), true);
			}
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
		}
	};
	await inspect(brain, true);
	for (const path of paths) await inspect(path, false);
	return newest;
}

/** Remove only one validated ACP session's scratch files, and only its exact process log. */
export async function removeSessionArtifacts(id: string, pid?: number): Promise<void> {
	if (!SESSION_ID.test(id)) throw new Error(`Invalid Antigravity session id: ${id}`);
	const directories = sessionDirectories();
	const normalizedId = id.toLowerCase();
	await Promise.all([
		rm(join(directories.brain, normalizedId), { recursive: true, force: true }),
		rm(join(directories.conversations, `${normalizedId}.db`), { force: true }),
		rm(join(directories.conversations, `${normalizedId}.db-wal`), { force: true }),
		rm(join(directories.conversations, `${normalizedId}.db-shm`), { force: true }),
		...((await annotationPaths(normalizedId)).map((path) => rm(path, { force: true }))),
	]);
	if (pid && Number.isSafeInteger(pid) && pid > 0) {
		let logs: string[] = [];
		try {
			logs = await readdir(directories.logs);
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
		}
		const exactLog = new RegExp(`^acp-server-.+-${pid}\\.log$`, "u");
		await Promise.all(logs.filter((name) => exactLog.test(name)).map((name) => rm(join(directories.logs, name), { force: true })));
	}
}

/** Remove old UUID-scoped session files only when no matching live agy ACP holds its DB open. */
async function sweepStaleSessions(): Promise<void> {
	const directories = sessionDirectories();
	const [ids, live] = await Promise.all([sessionIds(), liveAgySessions()]);
	const stale = new Set<string>();
	for (const id of ids) {
		if (!live || live.has(id)) continue;
		const newest = await newestSessionModification(id);
		if (!newest || Date.now() - newest < STALE_GRACE_MS) continue;
		await removeSessionArtifacts(id);
		stale.add(id);
	}
	// An ACP log is stale only when its PID is gone and its contents identify a
	// UUID-scoped session that this sweep has already classified as stale.
	let logs: string[] = [];
	try {
		logs = await readdir(directories.logs);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
	}
	for (const name of logs) {
		const match = name.match(/^acp-server-.+-(\d+)\.log$/u);
		if (!match) continue;
		const path = join(directories.logs, name);
		if (Date.now() - (await stat(path)).mtimeMs < STALE_GRACE_MS || stale.size === 0) continue;
		try {
			process.kill(Number(match[1]), 0);
			continue;
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "ESRCH") continue;
		}
		const contents = await readFile(path, "utf8");
		if ([...stale].some((id) => contents.includes(id))) await rm(path, { force: true });
	}
}

/** Write agy's settings and sweep stale session artifacts before an ACP process starts. */
export async function ensureAgyHome(): Promise<void> {
	const settingsDirectory = join(agyHome(), "antigravity-cli");
	await mkdir(settingsDirectory, { recursive: true, mode: 0o700 });
	await writeFile(join(settingsDirectory, "settings.json"), `${JSON.stringify(AGY_SETTINGS, null, 2)}\n`, { mode: 0o600 });
	await sweepStaleSessions();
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
		excludeDefaultComponents: true,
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
