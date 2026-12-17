// Shared Obsidian CLI client. It is the only way Pi tools reach an Obsidian vault.
//
// Observed CLI contract (Obsidian 1.13.7):
// - The exit code is 0 on failure; a failure prints a line starting with `Error:`.
// - `vault=<unknown>` silently targets the active vault, so the vault identity is verified first.
// - `content=` rewrites every backslash-n and backslash-t. Note text never travels through it:
//   writes go through `eval` with a base64 payload that is decoded inside the app.
// - `eval code=` rewrites those sequences too, so the evaluated code below contains no backslashes.
// - A single argument tops out near 128 KiB, so payloads are bounded and oversize content is rejected.
//
// - With Obsidian closed, an `obsidian` call starts the whole app inside itself and never returns.
//   The client therefore probes readiness first and, when the app is down, starts it as an
//   independent desktop app (`uwsm-app -- obsidian`) before the first operation.
//
// - The CLI crashes (Trace/breakpoint trap) without the graphical session environment, notably
//   DISPLAY, as in a bare SSH shell. When DISPLAY is unset the client takes the session variables
//   from the systemd user manager and runs the CLI through `env`; with none available it fails
//   naming DISPLAY.
// - Concurrent CLI invocations, including from other Pi processes, return each other's output, so
//   every call holds an exclusive per-user flock on a lock file in XDG_RUNTIME_DIR.
// - (Obsidian 1.14.4) The CLI returns as soon as its stdin reaches EOF, without waiting for a pending
//   async eval: with a closed stdin (as `pi.exec` gives) any eval slower than a tick prints nothing.
//   The client therefore spawns the CLI itself and keeps its stdin open until it exits (task-462).
//   The injected exec is used only for `systemctl`.
// - (Obsidian 1.14.4) A CLI call made with another HOME/config but the same XDG_RUNTIME_DIR unlinks the
//   running app's socket; the app keeps running unreachable. With the app running and no socket the
//   client fails asking for a restart instead of launching Obsidian again (task-461).
//
// The client is path-agnostic: callers own the vault-relative paths they pass.

import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, readdirSync, readFileSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export type ObsidianExecResult = { stdout: string; stderr: string; code: number; killed?: boolean };

export type ObsidianExec = (
	command: string,
	args: string[],
	options?: { signal?: AbortSignal; timeout?: number },
) => Promise<ObsidianExecResult>;

export type ObsidianClientOptions = {
	exec: ObsidianExec;
	vault: string;
	timeoutMs?: number;
	/** How long one call waits for the cross-process lock. Default 60 seconds. */
	lockWaitSeconds?: number;
};

export type VaultFile = { path: string; text: string };

export type SearchMatch = { file: string; matches: Array<{ line: number; text: string }> };

export const OBSIDIAN_COMMAND = "obsidian";
export const DEFAULT_TIMEOUT_MS = 10_000;
// Base64 payload bound: leaves headroom under the ~128 KiB argument limit for the wrapper code.
export const MAX_PAYLOAD_BASE64_CHARS = 120_000;
export const PROBE_TIMEOUT_MS = 3_000;
export const LAUNCH_TIMEOUT_MS = 30_000;
export const LAUNCH_POLL_MS = 500;
// Cross-process launch guard: one stamp beside the lock, so separate vault processes cannot
// each spawn `uwsm-app -- obsidian` while the app is starting or already up.
export const LAUNCH_STAMP_FILE = "pi-obsidian-cli.launch";
export const LAUNCH_BACKOFF_MS = 15_000;

export class ObsidianCliError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "ObsidianCliError";
	}
}

// Concurrent CLI invocations were observed to return corrupted output (a "Received CLI
// command [...]" echo in front of a truncated result). Calls run one at a time per process
// (the queue) and one at a time per user across processes (the flock).
export const LOCK_FILE = "pi-obsidian-cli.lock";
export const LOCK_WAIT_SECONDS = 60;
let queue: Promise<unknown> = Promise.resolve();

// The lock is held by a short-lived `flock` child that prints "locked" once it owns the file and
// then waits on stdin; closing stdin (or this process dying) releases it, so a lock is never stale.
function acquireLock(signal?: AbortSignal, waitSeconds = LOCK_WAIT_SECONDS): Promise<() => void> {
	const dir = process.env.XDG_RUNTIME_DIR;
	if (!dir) throw new ObsidianCliError("XDG_RUNTIME_DIR is not set, so the cross-process Obsidian CLI lock file cannot be created. Run Pi inside the user's login session.");
	const file = join(dir, LOCK_FILE);
	if (signal?.aborted) throw new ObsidianCliError("Obsidian command aborted.");
	return new Promise((resolve, reject) => {
		const child: ChildProcess = spawn("flock", ["-x", "-w", String(waitSeconds), file, "sh", "-c", "echo locked; exec cat"], { stdio: ["pipe", "pipe", "pipe"] });
		let settled = false;
		let stderr = "";
		const release = () => { child.stdin?.end(); };
		const finish = (action: () => void) => {
			if (settled) return;
			settled = true;
			signal?.removeEventListener("abort", onAbort);
			action();
		};
		const onAbort = () => finish(() => { child.kill(); reject(new ObsidianCliError("Obsidian command aborted.")); });
		signal?.addEventListener("abort", onAbort, { once: true });
		child.stderr?.on("data", (chunk) => { stderr += String(chunk); });
		child.stdout?.on("data", (chunk) => { if (String(chunk).includes("locked")) finish(() => resolve(release)); });
		child.on("error", (error: NodeJS.ErrnoException) => finish(() => reject(new ObsidianCliError(error.code === "ENOENT" ? "`flock` (util-linux) is not available, so Obsidian CLI calls cannot be serialized across Pi processes." : `Could not take the Obsidian CLI lock: ${error.message}`))));
		child.on("exit", (code) => finish(() => reject(new ObsidianCliError(code === 1 && !stderr.trim()
			? `Another process held the Obsidian CLI lock (${file}) for more than ${waitSeconds} s.`
			: `Could not take the Obsidian CLI lock (${file}, flock exit ${code}): ${stderr.trim()}`))));
	});
}

function serialized<T>(signal: AbortSignal | undefined, task: () => Promise<T>, waitSeconds?: number): Promise<T> {
	const locked = async () => {
		const release = await acquireLock(signal, waitSeconds);
		try {
			return await task();
		} finally {
			release();
		}
	};
	const next = queue.then(locked, locked);
	queue = next.catch(() => undefined);
	return next;
}

const SESSION_VARIABLES = ["DISPLAY", "WAYLAND_DISPLAY", "XDG_SESSION_TYPE", "XDG_CURRENT_DESKTOP", "DBUS_SESSION_BUS_ADDRESS"];

// Session variables to inject, read once per process. Empty when this process already has DISPLAY.
let sessionEnvironment: Promise<string[]> | undefined;

function sessionEnv(exec: ObsidianExec): Promise<string[]> {
	if (process.env.DISPLAY) return Promise.resolve([]);
	sessionEnvironment ??= readSessionEnv(exec);
	sessionEnvironment.catch(() => { sessionEnvironment = undefined; });
	return sessionEnvironment;
}

const NO_DISPLAY = "The Obsidian CLI needs the graphical session environment, but DISPLAY is not set in this process";

async function readSessionEnv(exec: ObsidianExec): Promise<string[]> {
	let result: ObsidianExecResult;
	try {
		result = await exec("systemctl", ["--user", "show-environment"], { timeout: PROBE_TIMEOUT_MS });
	} catch (error) {
		throw new ObsidianCliError(`${NO_DISPLAY} and the systemd user session could not be read (\`systemctl --user show-environment\`: ${String((error as Error)?.message ?? error)}). Run Pi from the desktop session, or export DISPLAY.`);
	}
	if (result.code !== 0) {
		throw new ObsidianCliError(`${NO_DISPLAY} and \`systemctl --user show-environment\` failed (exit ${result.code}): ${(result.stderr || result.stdout).trim()}. Run Pi from the desktop session, or export DISPLAY.`);
	}
	const found = new Map<string, string>();
	for (const line of result.stdout.split("\n")) {
		const at = line.indexOf("=");
		if (at > 0 && SESSION_VARIABLES.includes(line.slice(0, at))) found.set(line.slice(0, at), line.slice(at + 1));
	}
	if (!found.get("DISPLAY")) {
		throw new ObsidianCliError(`${NO_DISPLAY}, and the systemd user manager has none either. Obsidian runs in the desktop session: log in to it (or start it) and try again, or export DISPLAY.`);
	}
	return SESSION_VARIABLES.filter((name) => !process.env[name] && found.has(name)).map((name) => `${name}=${found.get(name)}`);
}

/** An eval that produced no output at all. The CLI does this for some calls that nevertheless ran (renameFile always does). */
export class ObsidianEmptyOutputError extends ObsidianCliError {
	constructor() {
		super("Unexpected Obsidian eval output: ");
		this.name = "ObsidianEmptyOutputError";
	}
}

/** Read-only check run after a mutating call returned empty output. `body` returns a JSON value; `check` returns undefined when the postcondition holds, else what is wrong. */
type Postcondition<V> = { body: string; payload?: unknown; check: (value: V) => string | undefined };

const NOT_AVAILABLE = `Obsidian CLI is not available. Install Obsidian with its CLI enabled (Settings → General → Command line interface), and keep the \`${OBSIDIAN_COMMAND}\` command on PATH.`;
const TIMEOUT_HINT = "Obsidian is not running or not responding. Start Obsidian with the vault open and try again.";

const LAUNCHER = "uwsm-app";

// One launch per process: concurrent callers join it, and Obsidian's own single-instance lock covers other processes.
let launching: Promise<void> | undefined;

// The CLI socket exists while Obsidian runs (a crash can leave it stale, so it is a necessary, not sufficient, signal).
// Calling the CLI with no socket would start the whole app inside the CLI process, so probes are skipped then.
function cliSocketAbsent(): boolean {
	const dir = process.env.XDG_RUNTIME_DIR;
	return Boolean(dir) && !existsSync(join(dir as string, ".obsidian-cli.sock"));
}

const SOCKET_MISSING = "Obsidian is running but its CLI socket is missing; restart Obsidian. (If it was started a moment ago, wait for it to finish starting and try again.)";

// Whether this user's Obsidian main process runs: Electron with an `…/obsidian/…app.asar` argument and no `--type=`
// (helpers carry `--type=`).
function obsidianAppRunning(): boolean {
	const uid = process.getuid?.();
	for (const entry of readdirSync("/proc")) {
		if (!/^\d+$/.test(entry)) continue;
		let args: string[];
		try {
			if (uid !== undefined && statSync(`/proc/${entry}`).uid !== uid) continue;
			args = readFileSync(`/proc/${entry}/cmdline`, "utf8").split("\0");
		} catch {
			continue; // the process exited while being read
		}
		if (args.some((arg) => /\/obsidian\/.*app\.asar$/i.test(arg)) && !args.some((arg) => arg.startsWith("--type="))) return true;
	}
	return false;
}

/**
 * Claim the one launch attempt allowed per LAUNCH_BACKOFF_MS across all processes. The stamp is
 * created with O_EXCL so two processes cannot both win; a fresh stamp refuses clearly instead
 * of launching again. The stamp is left in place until it ages out, so failed attempts also back off.
 */
function claimLaunchAttempt(): void {
	const dir = process.env.XDG_RUNTIME_DIR;
	if (!dir) return;
	const file = join(dir, LAUNCH_STAMP_FILE);
	for (let attempt = 0; attempt < 3; attempt++) {
		try {
			writeFileSync(file, String(Date.now()), { flag: "wx" });
			return;
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "EEXIST") {
				throw new ObsidianCliError(`Could not write the Obsidian launch stamp ${file}: ${error instanceof Error ? error.message : String(error)}`);
			}
			let at = 0;
			try { at = Number(readFileSync(file, "utf8").trim()) || statSync(file).mtimeMs; } catch { continue; }
			const age = Date.now() - at;
			if (age < LAUNCH_BACKOFF_MS) {
				const seconds = Math.max(0, Math.round(age / 1000));
				throw new ObsidianCliError(`Obsidian was launched ${seconds} s ago and its CLI is not ready yet; wait a moment and try again (at most one launch attempt per ${LAUNCH_BACKOFF_MS / 1000} s).`);
			}
			try { unlinkSync(file); } catch { /* another process removed or replaced it; the next create settles it */ }
		}
	}
	throw new ObsidianCliError(`Could not claim the Obsidian launch stamp ${file}; another process is launching Obsidian right now. Wait a moment and try again.`);
}

// Start Obsidian as its own systemd scope, fully detached so it outlives this process. Resolves once spawned;
// `failure()` reports a launcher that failed to start or exited nonzero.
async function startObsidian(env: string[]): Promise<{ failure: () => string | undefined }> {
	if (!(process.env.PATH ?? "").split(":").some((dir) => dir && existsSync(join(dir, OBSIDIAN_COMMAND)))) throw new ObsidianCliError(NOT_AVAILABLE);
	let failure: string | undefined;
	const child = spawn(LAUNCHER, ["--", OBSIDIAN_COMMAND], { detached: true, stdio: "ignore", env: { ...process.env, ...Object.fromEntries(env.map((entry) => [entry.slice(0, entry.indexOf("=")), entry.slice(entry.indexOf("=") + 1)])) } });
	child.on("exit", (code) => {
		if (code) failure = `\`${LAUNCHER} -- ${OBSIDIAN_COMMAND}\` exited with code ${code}.`;
	});
	await new Promise<void>((resolve, reject) => {
		child.once("spawn", resolve);
		child.once("error", reject);
	}).catch((error: NodeJS.ErrnoException) => {
		if (error?.code === "ENOENT") throw new ObsidianCliError(`\`${LAUNCHER}\` is not available, so Obsidian cannot be started automatically. Start Obsidian manually and try again.`);
		throw new ObsidianCliError(`Could not start Obsidian with \`${LAUNCHER}\`: ${String(error?.message ?? error)}`);
	});
	child.on("error", (error) => { failure = `\`${LAUNCHER}\` failed: ${error.message}`; });
	child.unref();
	return { failure: () => failure };
}

// Run one CLI process with stdin held open until it exits (see header: closing it makes the CLI skip pending evals).
// Resolves like an exec result; `killed` marks a timeout. A missing executable rejects with code ENOENT.
function spawnCli(command: string, args: string[], options: { signal?: AbortSignal; timeout: number }): Promise<ObsidianExecResult> {
	return new Promise((resolve, reject) => {
		const child = spawn(command, args, { stdio: ["pipe", "pipe", "pipe"] });
		let stdout = "";
		let stderr = "";
		let killed = false;
		const stop = () => { killed = true; child.kill(); };
		const timer = options.timeout > 0 ? setTimeout(stop, options.timeout) : undefined;
		const onAbort = () => child.kill();
		options.signal?.addEventListener("abort", onAbort, { once: true });
		child.stdout?.setEncoding("utf8").on("data", (chunk: string) => { stdout += chunk; });
		child.stderr?.setEncoding("utf8").on("data", (chunk: string) => { stderr += chunk; });
		const done = () => { if (timer) clearTimeout(timer); options.signal?.removeEventListener("abort", onAbort); child.stdin?.destroy(); };
		child.once("error", (error) => { done(); reject(error); });
		child.once("close", (code) => { done(); resolve({ stdout, stderr, code: code ?? 1, killed }); });
	});
}

/**
 * One step of a batched write unit (see `ObsidianClient.batch`). `createIfAbsent` leaves an existing file alone and
 * reports `existed`; `create` fails on an existing path; `replaceIfUnchanged` fails when the text moved on; `rename`
 * keeps links intact and fails on an existing target. Missing parent folders are created.
 */
export type BatchOp =
	| { op: "create"; path: string; text: string }
	| { op: "createIfAbsent"; path: string; text: string }
	| { op: "replaceIfUnchanged"; path: string; expected: string; next: string }
	| { op: "rename"; from: string; to: string };

/**
 * Outcome of one unit. `completed` counts its leading ops that took effect; `error` names why the rest did not.
 * `values` holds each completed op's result (`created`/`existed` for createIfAbsent), empty when it was reconstructed
 * by the follow-up check (`verified`). `unknown`: neither the call nor the check could establish what happened.
 */
export type BatchResult = { ok: boolean; completed: number; values: string[]; error?: string; verified?: boolean; unknown?: boolean };

export const BATCH_MAX_UNITS = 25;
// Per-eval share of the payload bound: the verify eval resends the same units, so each chunk is kept well below it.
const BATCH_CHUNK_BASE64_CHARS = 90_000;

const MK_PARENTS = `const mk=async(t)=>{${makeParents("t")}};`;
// Evaluated inside Obsidian; no backslashes (see header). Each unit's failure is caught and recorded, not thrown.
const BATCH_BODY = [
	MK_PARENTS,
	"const out=[];for(const u of p.units){const r={completed:0,values:[]};",
	"try{for(const o of u){",
	"if(o.op==='create'||o.op==='createIfAbsent'){",
	"if(app.vault.getAbstractFileByPath(o.path)){if(o.op==='create')throw new Error('File already exists: '+o.path);r.values.push('existed');}",
	"else{await mk(o.path);await app.vault.create(o.path,o.text);r.values.push('created');}}",
	"else if(o.op==='replaceIfUnchanged'){const f=app.vault.getFileByPath(o.path);if(!f)throw new Error('File not found: '+o.path);",
	"await app.vault.process(f,d=>{if(d!==o.expected)throw new Error('Note changed since it was read: '+o.path);return o.next;});r.values.push('replaced');}",
	"else if(o.op==='rename'){const f=app.vault.getFileByPath(o.from);if(!f)throw new Error('File not found: '+o.from);",
	"if(app.vault.getAbstractFileByPath(o.to))throw new Error('File already exists: '+o.to);await mk(o.to);await app.fileManager.renameFile(f,o.to);r.values.push('renamed');}",
	"else throw new Error('Unknown batch op: '+o.op);",
	"r.completed++;}}catch(e){r.error=String(e&&e.message||e);}",
	"out.push(r);}return out;",
].join("");
// Read-only: per unit, per op, whether its postcondition holds now. A file written by an op may since have been moved by a later rename of it in the same unit.
const VERIFY_BODY = [
	"const textOf=async(path)=>{const f=app.vault.getFileByPath(path);return f?await app.vault.read(f):null;};",
	"const out=[];for(const u of p.units){const r=[];for(let i=0;i<u.length;i++){const o=u[i];let ok=false;",
	"if(o.op==='rename')ok=app.vault.getFileByPath(o.to)!==null&&app.vault.getAbstractFileByPath(o.from)===null;",
	"else{const where=[o.path];for(const l of u.slice(i+1))if(l.op==='rename'&&l.from===where[where.length-1])where.push(l.to);",
	"for(const w of where){const t=await textOf(w);if(t!==null&&(o.op==='createIfAbsent'||t===(o.op==='create'?o.text:o.next)))ok=true;}}",
	"r.push(ok);}out.push(r);}return out;",
].join("");

const CREATE_GUARD = "if(app.vault.getAbstractFileByPath(p.path))throw new Error('File already exists: '+p.path);";
function makeParents(target: string): string {
	return [
		`const parts=${target}.split('/');parts.pop();let dir='';`,
		"for(const part of parts){dir=dir?dir+'/'+part:part;if(!app.vault.getAbstractFileByPath(dir))await app.vault.createFolder(dir);}",
	].join("");
}
const MAKE_PARENTS = makeParents("p.path");

function utf8Base64(value: unknown): string {
	return Buffer.from(JSON.stringify(value), "utf8").toString("base64");
}

// Wrapper evaluated inside Obsidian. It must not contain backslashes (see header).
// `p` is the decoded payload; the result is always one JSON object so strings,
// multiline text, and `undefined` stay unambiguous.
function evalProgram(body: string, payload: unknown): string {
	const encoded = utf8Base64(payload ?? null);
	if (encoded.length > MAX_PAYLOAD_BASE64_CHARS) {
		throw new ObsidianCliError(
			`Content is too large for the Obsidian CLI (${encoded.length} encoded characters; limit ${MAX_PAYLOAD_BASE64_CHARS}, about ${Math.floor((MAX_PAYLOAD_BASE64_CHARS * 3) / 4 / 1000)} KB of text). Split it into smaller notes.`,
		);
	}
	return [
		"(async()=>{try{",
		`const p=JSON.parse(new TextDecoder().decode(Uint8Array.from(atob("${encoded}"),c=>c.charCodeAt(0))));`,
		`const v=await(async()=>{${body}})();`,
		"return JSON.stringify({ok:true,v});",
		"}catch(e){return JSON.stringify({ok:false,error:String(e&&e.message||e)})}})()",
	].join("");
}

/** Postcondition: the file's text is exactly `text`. The payload carries the expected text, so only a boolean comes back. */
function textEquals(path: string, text: string): Postcondition<boolean> {
	return {
		body: "const f=app.vault.getFileByPath(p.path);return f?(await app.vault.read(f))===p.text:false;",
		payload: { path, text },
		check: (equal) => (equal ? undefined : `${path} does not hold the intended text`),
	};
}

/** A property to set on a note: `null` removes it. Numbers and booleans are written as their own type, strings as text. */
export type PropertyEdit = { name: string; value: string | number | boolean | null };
/** Raw frontmatter text afterwards for each property (`null` when absent). */
export type PropertyValues = Record<string, string | null>;
export type PropertyBatchResult = { path: string; ok: boolean; values: PropertyValues; error?: string };

/** Compare a raw frontmatter value with the value that was asked for. Obsidian quotes strings and types numbers, so the text is normalised first. */
function propertyMatches(raw: string | null, value: string | number | boolean): boolean {
	if (raw === null) return false;
	const text = raw.replace(/^"(.*)"$/su, "$1").replace(/^'(.*)'$/su, "$1");
	if (typeof value === "boolean") return text === String(value);
	if (typeof value === "number") return text !== "" && Number(text) === value;
	return text === value;
}

/** Name the first property that did not take, or undefined when every one did. */
function propertyProblem(edits: PropertyEdit[], values: PropertyValues): string | undefined {
	for (const edit of edits) {
		const raw = values[edit.name] ?? null;
		if (edit.value === null) {
			if (raw !== null) return `${edit.name} is still there (${raw})`;
		} else if (!propertyMatches(raw, edit.value)) {
			return `${edit.name} reads ${raw === null ? "absent" : JSON.stringify(raw)}, wanted ${JSON.stringify(edit.value)}`;
		}
	}
	return undefined;
}

// processFrontMatter is a silent no-op on a TFile whose extension is not md (a note created without the .md suffix is
// attached as plain text), so name that cause instead of reporting a property that "did not take".
const MARKDOWN_GUARD = "if(f.extension!=='md')throw new Error('Not a markdown note (extension is '+JSON.stringify(f.extension)+'): '+p.path+' — rename it with the .md suffix in Obsidian, then retry.');";

// Runs inside Obsidian; no backslashes (see header). Sets or removes each property through processFrontMatter.
const SET_PROPERTIES_BODY = [
	"const f=app.vault.getFileByPath(p.path);if(!f)throw new Error('File not found: '+p.path);",
	MARKDOWN_GUARD,
	"await app.fileManager.processFrontMatter(f,fm=>{for(const e of p.edits){",
	"if(e.value===null)delete fm[e.name];else fm[e.name]=e.value;}});",
	"const t=await app.vault.read(f);const lines=t.split(String.fromCharCode(10));const set={};",
	"if(lines[0]==='---'){for(let i=1;i<lines.length&&lines[i]!=='---';i++){const at=lines[i].indexOf(':');if(at>0)set[lines[i].slice(0,at)]=lines[i].slice(at+1).trim();}}",
	"const out={};for(const e of p.edits)out[e.name]=Object.prototype.hasOwnProperty.call(set,e.name)?set[e.name]:null;return out;",
].join("");

// Read-only: the same values read straight from the note's text.
const READ_PROPERTIES_BODY = [
	"const out=[];for(const u of p.units){const out1={};const f=app.vault.getFileByPath(u.path);",
	"if(!f){out.push(null);continue;}",
	"const t=await app.vault.read(f);const lines=t.split(String.fromCharCode(10));const set={};",
	"if(lines[0]==='---'){for(let i=1;i<lines.length&&lines[i]!=='---';i++){const at=lines[i].indexOf(':');if(at>0)set[lines[i].slice(0,at)]=lines[i].slice(at+1).trim();}}",
	"for(const e of u.edits)out1[e.name]=Object.prototype.hasOwnProperty.call(set,e.name)?set[e.name]:null;out.push(out1);}return out;",
].join("");

// One eval for a whole batch: each unit's failure is caught and recorded, never thrown.
const SET_PROPERTIES_BATCH_BODY = [
	"const out=[];for(const u of p.units){const r={values:{}};",
	"try{const f=app.vault.getFileByPath(u.path);if(!f)throw new Error('File not found: '+u.path);",
	"if(f.extension!=='md')throw new Error('Not a markdown note (extension is '+JSON.stringify(f.extension)+'): '+u.path+' — rename it with the .md suffix in Obsidian, then retry.');",
	"await app.fileManager.processFrontMatter(f,fm=>{for(const e of u.edits){",
	"if(e.value===null)delete fm[e.name];else fm[e.name]=e.value;}});",
	"const t=await app.vault.read(f);const lines=t.split(String.fromCharCode(10));const set={};",
	"if(lines[0]==='---'){for(let i=1;i<lines.length&&lines[i]!=='---';i++){const at=lines[i].indexOf(':');if(at>0)set[lines[i].slice(0,at)]=lines[i].slice(at+1).trim();}}",
	"for(const e of u.edits)r.values[e.name]=Object.prototype.hasOwnProperty.call(set,e.name)?set[e.name]:null;",
	"}catch(e){r.error=String(e&&e.message||e);}out.push(r);}return out;",
].join("");

/** Local facts about why a call would fail, with the next step for each. */
export type VaultCheck = { check: string; ok: boolean; detail: string; next?: string };
export type VaultDiagnosis = { vault: string; checks: VaultCheck[]; usable: boolean };

/** Position and inode of the shared lock file. */
function lockFacts(): { file: string; heldBy: number | null } | null {
	const dir = process.env.XDG_RUNTIME_DIR;
	if (!dir) return null;
	const file = join(dir, LOCK_FILE);
	if (!existsSync(file)) return { file, heldBy: null };
	let inode: number;
	try { inode = statSync(file).ino; } catch { return { file, heldBy: null }; }
	try {
		for (const line of readFileSync("/proc/locks", "utf8").split("\n")) {
			const parts = line.trim().split(/\s+/u);
			if (parts.length < 6 || !parts.includes("FLOCK")) continue;
			const target = parts[5];
			if (target.endsWith(`:${inode}`)) return { file, heldBy: Number(parts[4]) };
		}
	} catch { /* /proc/locks is best-effort; null means "not held as far as we can see" */ }
	return { file, heldBy: null };
}

export class ObsidianClient {
	private verified: Promise<void> | undefined;

	private readonly options: ObsidianClientOptions;
	constructor(options: ObsidianClientOptions) {
		this.options = options;
		if (!options.vault || !options.vault.trim()) throw new ObsidianCliError("Obsidian vault name is not configured.");
	}

	get vault(): string {
		return this.options.vault;
	}

	/** One serialized CLI invocation, run through `env` with the session variables when this process lacks DISPLAY. */
	private async cli(args: string[], options: { signal?: AbortSignal; timeout: number }): Promise<ObsidianExecResult> {
		const env = await sessionEnv(this.options.exec);
		const result = await serialized(options.signal, () => (env.length
			? spawnCli("env", [...env, OBSIDIAN_COMMAND, ...args], options)
			: spawnCli(OBSIDIAN_COMMAND, args, options)), this.options.lockWaitSeconds);
		if (env.length && result.code === 127 && (result.stderr ?? "").includes(OBSIDIAN_COMMAND)) throw new ObsidianCliError(NOT_AVAILABLE);
		return result;
	}

	/** Run one CLI command against the configured vault; returns stdout. Throws on any failure. */
	async run(args: string[], signal?: AbortSignal): Promise<string> {
		if (signal?.aborted) throw new ObsidianCliError("Obsidian command aborted.");
		const timeout = this.options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
		let result: ObsidianExecResult;
		try {
			result = await this.cli([...args, `vault=${this.options.vault}`], { signal, timeout });
		} catch (error) {
			if (signal?.aborted) throw new ObsidianCliError("Obsidian command aborted.");
			const err = error as { code?: unknown; message?: unknown };
			if (err?.code === "ENOENT") throw new ObsidianCliError(NOT_AVAILABLE);
			throw new ObsidianCliError(`Obsidian CLI failed: ${String(err?.message ?? error)}`);
		}
		if (signal?.aborted) throw new ObsidianCliError("Obsidian command aborted.");
		if (result.killed) throw new ObsidianCliError(`Obsidian CLI timed out after ${timeout} ms. ${TIMEOUT_HINT}`);
		const stdout = result.stdout ?? "";
		if (result.code !== 0) {
			const detail = (result.stderr || stdout).trim();
			throw new ObsidianCliError(detail ? `Obsidian CLI failed (exit ${result.code}): ${detail}` : `Obsidian CLI failed (exit ${result.code}). ${NOT_AVAILABLE}`);
		}
		if (stdout.startsWith("Error:")) throw new ObsidianCliError(`Obsidian CLI ${stdout.trim()}`);
		return stdout;
	}

	/** Whether Obsidian answers the CLI within the probe timeout. Never calls the CLI when its socket is absent. */
	private async probe(signal?: AbortSignal): Promise<boolean> {
		if (cliSocketAbsent()) return false;
		try {
			const result = await this.cli(["vault", "info=name"], { signal, timeout: PROBE_TIMEOUT_MS });
			return !result.killed;
		} catch (error) {
			if ((error as { code?: unknown })?.code === "ENOENT") throw new ObsidianCliError(NOT_AVAILABLE);
			throw error;
		}
	}

	/** Make sure Obsidian is running, starting it detached in a graphical session when it is not. */
	private async ensureRunning(signal?: AbortSignal): Promise<void> {
		if (await this.probe(signal)) return;
		// While this process is launching Obsidian the app runs before its socket exists: join that launch.
		if (launching) { await launching; return; }
		// Never launch another instance when the app is already running: a slow or timed-out
		// probe (busy app under load) is not evidence that Obsidian is closed.
		if (obsidianAppRunning()) {
			if (cliSocketAbsent()) throw new ObsidianCliError(SOCKET_MISSING);
			throw new ObsidianCliError(`Obsidian is running but its CLI did not answer within ${PROBE_TIMEOUT_MS} ms; it may be busy. Try again in a moment.`);
		}
		launching ??= this.launch().finally(() => { launching = undefined; });
		await launching;
	}

	private async launch(): Promise<void> {
		if (await this.probe()) return; // another caller's launch finished after our probe
		if (obsidianAppRunning()) {
			if (cliSocketAbsent()) throw new ObsidianCliError(SOCKET_MISSING);
			throw new ObsidianCliError(`Obsidian is running but its CLI did not answer within ${PROBE_TIMEOUT_MS} ms; it may be busy. Try again in a moment.`);
		}
		claimLaunchAttempt();
		const started = await startObsidian(await sessionEnv(this.options.exec));
		const deadline = Date.now() + LAUNCH_TIMEOUT_MS;
		while (Date.now() < deadline) {
			await new Promise((resolve) => setTimeout(resolve, LAUNCH_POLL_MS));
			const failure = started.failure();
			if (failure) throw new ObsidianCliError(`Obsidian could not be started: ${failure}`);
			if (await this.probe()) return;
		}
		throw new ObsidianCliError(`Obsidian was started but the CLI was not ready within ${LAUNCH_TIMEOUT_MS / 1000} s. Check that its command line interface is enabled and try again.`);
	}

	/**
	 * Confirm the CLI resolves the configured vault. An unknown name silently targets the active
	 * vault, so this must pass before any other operation. Cached for the life of this client;
	 * create one client per tool call.
	 */
	verifyVault(signal?: AbortSignal): Promise<void> {
		this.verified ??= this.ensureRunning(signal).then(() => this.run(["vault", "info=name"], signal)).then(
			(out) => {
				const name = out.replace(/\r?\n$/, "");
				if (name !== this.options.vault) {
					throw new ObsidianCliError(`Obsidian vault "${this.options.vault}" was not found (the CLI resolved "${name}"). Check pi-memory.vault in settings and that the vault is open in Obsidian.`);
				}
			},
		);
		this.verified.catch(() => { this.verified = undefined; });
		return this.verified;
	}

	/** Evaluate `body` inside Obsidian (it may use `app` and the decoded payload `p`); returns its JSON-serializable value. */
	async evalJson<T = unknown>(body: string, payload?: unknown, signal?: AbortSignal): Promise<T> {
		await this.verifyVault(signal);
		const out = await this.run(["eval", `code=${evalProgram(body, payload)}`], signal);
		const text = out.trim();
		if (!text) throw new ObsidianEmptyOutputError();
		if (!text.startsWith("=> ")) throw new ObsidianCliError(`Unexpected Obsidian eval output: ${text.slice(0, 200)}`);
		let parsed: { ok: boolean; v?: T; error?: string };
		try {
			parsed = JSON.parse(text.slice(3));
		} catch {
			throw new ObsidianCliError(`Unparseable Obsidian eval output: ${text.slice(0, 200)}`);
		}
		if (!parsed.ok) throw new ObsidianCliError(parsed.error || "Obsidian eval failed.");
		return parsed.v as T;
	}

	/**
	 * Run a mutating eval. When it returns empty output the call may still have run, so the postcondition is
	 * checked with one read-only eval: the call succeeds only if it holds. Any other failure is unchanged.
	 */
	private async mutate<V>(operation: string, body: string, payload: unknown, post: Postcondition<V>, signal?: AbortSignal): Promise<void> {
		try {
			await this.evalJson(body, payload, signal);
			return;
		} catch (error) {
			if (!(error instanceof ObsidianEmptyOutputError)) throw error;
		}
		let problem: string | undefined;
		try {
			problem = post.check(await this.evalJson<V>(post.body, post.payload, signal));
		} catch (error) {
			throw new ObsidianCliError(`Obsidian ${operation} returned empty output and its result could not be verified: ${error instanceof Error ? error.message : String(error)}`);
		}
		if (problem) throw new ObsidianCliError(`Obsidian ${operation} returned empty output and did not take effect: ${problem}`);
	}

	/** Entry type at a vault-relative path. */
	stat(path: string, signal?: AbortSignal): Promise<"file" | "folder" | null> {
		return this.evalJson<"file" | "folder" | null>(
			"const f=app.vault.getAbstractFileByPath(p.path);return f?(f.children?'folder':'file'):null;",
			{ path },
			signal,
		);
	}

	/** Exact text of a vault file. Throws if it does not exist. */
	read(path: string, signal?: AbortSignal): Promise<string> {
		return this.evalJson<string>(
			"const f=app.vault.getFileByPath(p.path);if(!f)throw new Error('File not found: '+p.path);return await app.vault.read(f);",
			{ path },
			signal,
		);
	}

	/** Create a new file, creating missing parent folders. Throws if the path exists. */
	async create(path: string, text: string, signal?: AbortSignal): Promise<void> {
		await this.mutate(
			`create ${path}`,
			`${CREATE_GUARD}${MAKE_PARENTS}await app.vault.create(p.path,p.text);`,
			{ path, text },
			{ body: "return app.vault.getFileByPath(p.path)!==null;", payload: { path }, check: (exists: boolean) => (exists ? undefined : `${path} does not exist`) },
			signal,
		);
	}

	/** Rename or move a file with app.fileManager.renameFile, which keeps links to it intact. Creates missing parent folders of the target. Throws if the target exists. */
	async rename(from: string, to: string, signal?: AbortSignal): Promise<void> {
		await this.mutate(
			`rename ${from} → ${to}`,
			[
				"const f=app.vault.getFileByPath(p.from);if(!f)throw new Error('File not found: '+p.from);",
				"if(app.vault.getAbstractFileByPath(p.to))throw new Error('File already exists: '+p.to);",
				makeParents("p.to"),
				"await app.fileManager.renameFile(f,p.to);",
			].join(""),
			{ from, to },
			{
				body: "return {to:app.vault.getFileByPath(p.to)!==null,from:app.vault.getAbstractFileByPath(p.from)!==null};",
				payload: { from, to },
				check: (v: { to: boolean; from: boolean }) => (v.to && !v.from ? undefined : !v.to ? `${to} does not exist` : `${from} still exists`),
			},
			signal,
		);
	}

	/** Remove a file with app.fileManager.trashFile, which follows Obsidian's "Deleted files" setting (system trash by default). Throws if it does not exist. */
	async trash(path: string, signal?: AbortSignal): Promise<void> {
		await this.mutate(
			`trash ${path}`,
			"const f=app.vault.getFileByPath(p.path);if(!f)throw new Error('File not found: '+p.path);await app.fileManager.trashFile(f);",
			{ path },
			{ body: "return app.vault.getAbstractFileByPath(p.path)!==null;", payload: { path }, check: (exists: boolean) => (exists ? `${path} still exists` : undefined) },
			signal,
		);
	}

	/** Replace the whole text of a file atomically (app.vault.process), only if it still equals `expected`. */
	async replaceIfUnchanged(path: string, expected: string, next: string, signal?: AbortSignal): Promise<void> {
		await this.mutate(
			`replace ${path}`,
			"const f=app.vault.getFileByPath(p.path);if(!f)throw new Error('File not found: '+p.path);await app.vault.process(f,d=>{if(d!==p.expected)throw new Error('Note changed since it was read: '+p.path);return p.next;});",
			{ path, expected, next },
			textEquals(path, next),
			signal,
		);
	}

	/**
	 * Run write units in as few Obsidian calls as possible: every unit is a short list of ops executed in order
	 * inside one eval. A failing op ends only its own unit; later units still run. Every unit gets a result, never
	 * silence: when the eval returns nothing or breaks, one read-only eval checks what each unit left behind, and a
	 * unit whose outcome cannot be established is reported `unknown`, never as success. Calls are chunked under the
	 * payload bound and BATCH_MAX_UNITS so each eval stays short.
	 */
	async batch(units: BatchOp[][], signal?: AbortSignal): Promise<BatchResult[]> {
		const results: BatchResult[] = [];
		let chunk: BatchOp[][] = [];
		let size = 0;
		const flush = async () => {
			if (chunk.length) results.push(...(await this.batchChunk(chunk, signal)));
			chunk = [];
			size = 0;
		};
		for (const unit of units) {
			const weight = Math.ceil((Buffer.byteLength(JSON.stringify(unit), "utf8") * 4) / 3);
			if (weight > MAX_PAYLOAD_BASE64_CHARS - 2_000) {
				throw new ObsidianCliError(`A batched write is too large for the Obsidian CLI (about ${Math.floor((weight * 3) / 4 / 1000)} KB; limit about ${Math.floor((MAX_PAYLOAD_BASE64_CHARS * 3) / 4 / 1000)} KB). Split it into smaller notes.`);
			}
			if (chunk.length && (chunk.length >= BATCH_MAX_UNITS || size + weight > BATCH_CHUNK_BASE64_CHARS)) await flush();
			chunk.push(unit);
			size += weight;
		}
		await flush();
		return results;
	}

	private async batchChunk(units: BatchOp[][], signal?: AbortSignal): Promise<BatchResult[]> {
		let problem: string;
		try {
			const raw = await this.evalJson<Array<{ completed: number; values: string[]; error?: string }>>(BATCH_BODY, { units }, signal);
			return raw.map((r, i) => ({ ok: !r.error && r.completed === units[i].length, completed: r.completed, values: r.values, error: r.error }));
		} catch (error) {
			if (signal?.aborted) throw error;
			problem = error instanceof Error ? error.message : String(error);
		}
		// The eval returned nothing or failed as a whole: it may still have run, so look at the result.
		let state: boolean[][];
		try {
			state = await this.evalJson<boolean[][]>(VERIFY_BODY, { units }, signal);
		} catch (error) {
			if (signal?.aborted) throw error;
			const why = `Obsidian outcome unknown (${problem}; the follow-up check also failed: ${error instanceof Error ? error.message : String(error)})`;
			return units.map((unit) => ({ ok: false, completed: 0, values: [], error: why, unknown: true }));
		}
		return units.map((unit, i) => {
			const completed = state[i].findIndex((done) => !done);
			const done = completed < 0 ? unit.length : completed;
			return done === unit.length
				? { ok: true, completed: done, values: [], verified: true }
				: { ok: false, completed: done, values: [], error: `${problem}; the follow-up check found ${done} of ${unit.length} step(s) in effect`, verified: true };
		});
	}

	/** One eval: the text of each existing path (null when missing) and every markdown file path under `folder`. */
	listAndRead(folder: string, paths: string[], signal?: AbortSignal): Promise<{ files: string[]; texts: Array<string | null> }> {
		return this.evalJson(
			[
				"const prefix=p.folder+'/';",
				"const files=app.vault.getMarkdownFiles().filter(f=>f.path.startsWith(prefix)).map(f=>f.path).sort();",
				"const texts=[];for(const path of p.paths){const f=app.vault.getFileByPath(path);texts.push(f?await app.vault.read(f):null);}",
				"return {files,texts};",
			].join(""),
			{ folder, paths },
			signal,
		);
	}

	/** One eval: `frontmatterValues` for `folder` plus the exact text of `path` (null when it does not exist). */
	async frontmatterValuesAndText(folder: string, key: string, path: string, signal?: AbortSignal): Promise<{ values: Array<{ path: string; value: string | null }>; text: string | null }> {
		return this.evalJson(
			[
				"const prefix=p.folder+'/';const values=[];",
				"for(const f of app.vault.getMarkdownFiles()){if(!f.path.startsWith(prefix)||f.path.indexOf('/',prefix.length)>=0)continue;",
				"const lines=(await app.vault.read(f)).split(String.fromCharCode(10));let value=null;",
				"if(lines[0]==='---'){for(let i=1;i<lines.length&&lines[i]!=='---';i++){if(lines[i].startsWith(p.key+':')){value=lines[i].slice(p.key.length+1).trim();break;}}}",
				"values.push({path:f.path,value});}",
				"const g=app.vault.getFileByPath(p.path);return {values,text:g?await app.vault.read(g):null};",
			].join(""),
			{ folder, key, path },
			signal,
		);
	}

	/** Raw value of a top-level frontmatter key (null when absent) for every markdown file directly inside `folder`. Reads file text, not the metadata cache. */
	frontmatterValues(folder: string, key: string, signal?: AbortSignal): Promise<Array<{ path: string; value: string | null }>> {
		return this.evalJson(
			[
				"const prefix=p.folder+'/';const out=[];",
				"for(const f of app.vault.getMarkdownFiles()){if(!f.path.startsWith(prefix)||f.path.indexOf('/',prefix.length)>=0)continue;",
				"const lines=(await app.vault.read(f)).split(String.fromCharCode(10));let value=null;",
				"if(lines[0]==='---'){for(let i=1;i<lines.length&&lines[i]!=='---';i++){if(lines[i].startsWith(p.key+':')){value=lines[i].slice(p.key.length+1).trim();break;}}}",
				"out.push({path:f.path,value});}return out;",
			].join(""),
			{ folder, key },
			signal,
		);
	}

	/**
	 * Set, change or remove properties on one note through app.fileManager.processFrontMatter, then read them back.
	 * Returns each property's raw text afterwards and throws naming the first one that did not take. A CLI call that
	 * prints nothing is verified with one read-only eval before it is reported as a failure.
	 */
	async setProperties(path: string, edits: PropertyEdit[], signal?: AbortSignal): Promise<PropertyValues> {
		let values: PropertyValues | undefined;
		try {
			values = await this.evalJson<PropertyValues>(SET_PROPERTIES_BODY, { path, edits }, signal);
		} catch (error) {
			if (!(error instanceof ObsidianEmptyOutputError)) throw error;
		}
		if (!values) {
			let checked: Array<PropertyValues | null>;
			try {
				checked = await this.evalJson<Array<PropertyValues | null>>(READ_PROPERTIES_BODY, { units: [{ path, edits }] }, signal);
			} catch (error) {
				throw new ObsidianCliError(`Obsidian returned empty output while setting ${path}, and its result could not be read back: ${error instanceof Error ? error.message : String(error)}`);
			}
			if (!checked[0]) throw new ObsidianCliError(`Obsidian returned empty output while setting ${path}: the note does not exist.`);
			values = checked[0];
		}
		const problem = propertyProblem(edits, values);
		if (problem) throw new ObsidianCliError(`Properties on ${path} did not take: ${problem}`);
		return values;
	}

	/**
	 * Set properties on many notes in one eval (at most BATCH_MAX_UNITS units). Every unit gets a result, never
	 * silence: when the eval returns nothing or fails as a whole, one read-only eval checks every unit, and a unit
	 * whose outcome cannot be established is reported with its error, never as success.
	 */
	async setPropertiesBatch(units: Array<{ path: string; edits: PropertyEdit[] }>, signal?: AbortSignal): Promise<PropertyBatchResult[]> {
		if (units.length > BATCH_MAX_UNITS) throw new ObsidianCliError(`${units.length} notes in one batch; the limit is ${BATCH_MAX_UNITS}. Split the batch.`);
		const weight = utf8Base64({ units }).length;
		if (weight > MAX_PAYLOAD_BASE64_CHARS) throw new ObsidianCliError(`A batch of ${units.length} notes is too large for the Obsidian CLI (about ${Math.floor((weight * 3) / 4 / 1000)} KB; limit about ${Math.floor((MAX_PAYLOAD_BASE64_CHARS * 3) / 4 / 1000)} KB). Split the batch.`);
		let problem: string | undefined;
		try {
			const raw = await this.evalJson<Array<{ values: PropertyValues; error?: string }>>(SET_PROPERTIES_BATCH_BODY, { units }, signal);
			return units.map((unit, i) => {
				const r = raw[i];
				const failure = r?.error ?? (r ? propertyProblem(unit.edits, r.values) : "no result");
				return { path: unit.path, ok: !failure, values: r?.values ?? {}, ...(failure ? { error: failure } : {}) };
			});
		} catch (error) {
			if (signal?.aborted) throw error;
			problem = error instanceof Error ? error.message : String(error);
		}
		let checked: Array<PropertyValues | null>;
		try {
			checked = await this.evalJson<Array<PropertyValues | null>>(READ_PROPERTIES_BODY, { units }, signal);
		} catch (error) {
			const why = `Obsidian outcome unknown (${problem}; the follow-up read also failed: ${error instanceof Error ? error.message : String(error)})`;
			return units.map((unit) => ({ path: unit.path, ok: false, values: {}, error: why }));
		}
		return units.map((unit, i) => {
			const values = checked[i];
			if (!values) return { path: unit.path, ok: false, values: {}, error: `File not found: ${unit.path}` };
			const failure = propertyProblem(unit.edits, values) ?? problem;
			return { path: unit.path, ok: !failure, values, ...(failure ? { error: failure } : {}) };
		});
	}

	/**
	 * Why a call would fail, without changing anything: the session variables the CLI needs, its socket, whether the app
	 * runs, who holds the shared lock, and whether the configured vault is the one the CLI resolves.
	 */
	async diagnose(signal?: AbortSignal): Promise<VaultDiagnosis> {
		const checks: VaultCheck[] = [];
		const dir = process.env.XDG_RUNTIME_DIR;
		checks.push(dir
			? { check: "runtime directory", ok: true, detail: dir }
			: { check: "runtime directory", ok: false, detail: "XDG_RUNTIME_DIR is not set", next: "Run inside the user's login session (not a bare root shell), or set XDG_RUNTIME_DIR=/run/user/$(id -u)." });
		const session = process.env.DISPLAY ? [] : await sessionEnv(this.options.exec).catch(() => null);
		checks.push(session === null
			? { check: "graphical session", ok: false, detail: "DISPLAY is not set and the systemd user manager has none", next: "Run from the desktop session, or export DISPLAY from a terminal inside it." }
			: { check: "graphical session", ok: true, detail: session.length ? `DISPLAY taken from the systemd user manager (${session.join(" ")})` : "DISPLAY is set in this process" });
		const socket = !cliSocketAbsent();
		const running = obsidianAppRunning();
		checks.push(socket
			? { check: "CLI socket", ok: true, detail: "present" }
			: running
				? { check: "CLI socket", ok: false, detail: "the app runs but its socket is missing", next: "Restart Obsidian; a second config using the same runtime directory can unlink the socket while the app keeps running." }
				: { check: "CLI socket", ok: false, detail: "absent and the app does not run", next: "Start Obsidian with the vault open; this client starts it when a desktop session is available." });
		const lock = lockFacts();
		checks.push(lock
			? lock.heldBy === null
				? { check: "shared lock", ok: true, detail: `${lock.file} (free)` }
				: { check: "shared lock", ok: false, detail: `held by pid ${lock.heldBy}`, next: `That process is inside a vault call: wait for it, or check what it is (ps -p ${lock.heldBy} -o pid,etime,args).` }
			: { check: "shared lock", ok: false, detail: "XDG_RUNTIME_DIR is not set", next: "Same as the runtime directory above." });
		let resolved: string | null = null;
		if (socket) {
			try {
				const out = await this.run(["vault", "info=name"], signal);
				resolved = out.replace(/\r?\n$/u, "");
			} catch (error) {
				checks.push({ check: "vault", ok: false, detail: error instanceof Error ? error.message : String(error), next: "Check that Obsidian is responsive and its command line interface is enabled (Settings - General)." });
			}
		}
		if (resolved !== null) {
			checks.push(resolved === this.vault
				? { check: "vault", ok: true, detail: `the CLI resolves ${resolved}` }
				: { check: "vault", ok: false, detail: `wanted ${this.vault}, the CLI resolves ${resolved}`, next: `Open ${this.vault} in Obsidian, or set the vault name to ${resolved}.` });
		}
		return { vault: this.vault, checks, usable: checks.every((entry) => entry.ok) };
	}

	/** Replace the whole text of an existing file. Throws if it is missing. */
	async overwrite(path: string, text: string, signal?: AbortSignal): Promise<void> {
		await this.mutate(
			`overwrite ${path}`,
			"const f=app.vault.getFileByPath(p.path);if(!f)throw new Error('File not found: '+p.path);await app.vault.modify(f,p.text);",
			{ path, text },
			textEquals(path, text),
			signal,
		);
	}

	/** Replace exactly one occurrence of `oldText` atomically (app.vault.process). Throws on zero or several matches. */
	async replaceOnce(path: string, oldText: string, newText: string, signal?: AbortSignal): Promise<void> {
		await this.evalJson(
			[
				"const f=app.vault.getFileByPath(p.path);if(!f)throw new Error('File not found: '+p.path);",
				"if(!p.oldText)throw new Error('oldText must not be empty');",
				"await app.vault.process(f,d=>{let n=0,i=d.indexOf(p.oldText);let at=-1;",
				"while(i>=0){n++;at=i;i=d.indexOf(p.oldText,i+p.oldText.length);}",
				"if(n===0)throw new Error('oldText was not found in '+p.path);",
				"if(n>1)throw new Error('oldText matches '+n+' places in '+p.path+'; make it unique');",
				"return d.slice(0,at)+p.newText+d.slice(at+p.oldText.length);});",
			].join(""),
			{ path, oldText, newText },
			signal,
		);
	}

	/** Markdown files under a vault folder (recursive), sorted by path, with their text when requested. */
	async listMarkdown(folder: string, withText: boolean, signal?: AbortSignal): Promise<VaultFile[]> {
		return this.evalJson<VaultFile[]>(
			[
				"const prefix=p.folder+'/';",
				"const files=app.vault.getMarkdownFiles().filter(f=>f.path.startsWith(prefix)).sort((a,b)=>a.path<b.path?-1:a.path>b.path?1:0);",
				"const out=[];for(const f of files)out.push({path:f.path,text:p.withText?await app.vault.read(f):''});return out;",
			].join(""),
			{ folder, withText },
			signal,
		);
	}

	/** `search:context` (Obsidian query syntax) limited to a vault folder. */
	async searchContext(query: string, folder: string, limit: number, signal?: AbortSignal): Promise<SearchMatch[]> {
		await this.verifyVault(signal);
		const out = await this.run(["search:context", `query=${query}`, `path=${folder}`, "format=json", `limit=${limit}`], signal);
		const text = out.trim();
		if (!text || text === "No matches found.") return [];
		try {
			return JSON.parse(text) as SearchMatch[];
		} catch {
			throw new ObsidianCliError(`Unparseable Obsidian search output: ${text.slice(0, 200)}`);
		}
	}
}

export function createObsidianClient(options: ObsidianClientOptions): ObsidianClient {
	return new ObsidianClient(options);
}
