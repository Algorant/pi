import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

// Read-only X access through xurl. One sync runs under ONE launch (argv, no shell):
//   fnox --non-interactive -c <manifest> exec -- node xurl-runner.mjs
// so xurl receives its app credentials from the operator's value-free fnox manifest, once per run instead of
// once per call. The runner executes each allowed read-only xurl call it is sent over stdin and answers on
// stdout (protocol: xurl-runner.mjs); calls are sequential. There is no bare-xurl path or login. Credential
// values exist only in fnox's child (the runner and its xurl children) and never pass through this code.

export type XurlResult = { stdout: string; stderr: string; code: number; killed?: boolean };

/** One credentialed xurl runner. `call` runs one xurl argv and resolves with its result; calls must not overlap. */
export type XurlSession = { call(args: string[]): Promise<XurlResult> };

export type XurlErrorKind = "operator" | "auth" | "rate-limit" | "timeout" | "aborted" | "api";
export type XurlOperation = "whoami" | "bookmarks page" | "thread lookup";

export class XurlError extends Error {
	readonly kind: XurlErrorKind;
	readonly transient: boolean;
	readonly retryAfterMs?: number;

	constructor(kind: XurlErrorKind, message: string, transient = false, retryAfterMs?: number) {
		super(message);
		this.kind = kind;
		this.transient = transient;
		this.retryAfterMs = retryAfterMs;
		this.name = "XurlError";
	}
}

export const XURL_TIMEOUT_MS = 30_000;
const SEARCH_ALL_MIN_INTERVAL_MS = 1000;
const SHORT_RATE_LIMIT_MAX_WAIT_MS = 5000;
const RATE_LIMIT_RETRY_BUFFER_MS = 100;
let lastSearchAllAt = 0;
const MANIFEST_RELATIVE = [".config", "fnox", "manifests", "xurl.toml"];

const OPERATOR_HINT = "operator action: restore pass-cli access and the xurl fnox manifest (~/.config/fnox/manifests/xurl.toml); bare xurl was not used.";
const AUTH_HINT = "X rejected the OAuth2 session or it is unusable. No login was attempted; operator: re-authenticate xurl (see the utils skill, Secrets).";

export function xurlManifestPath(): string {
	return path.join(os.homedir(), ...MANIFEST_RELATIVE);
}

const RUNNER = fileURLToPath(new URL("./xurl-runner.mjs", import.meta.url));
const MAX_LAUNCH_STDERR = 8192;

/** The fnox child and its runner for one run. Started on the first call; ended by `close`, abort, or host exit. */
class FnoxSession implements XurlSession {
	private child: ChildProcessWithoutNullStreams | undefined;
	private exited: Promise<void> = Promise.resolve();
	private pending: { id: number; resolve: (result: XurlResult) => void; reject: (error: Error) => void } | undefined;
	// Once the child is gone (spawn error, fnox failure, runner death) every call fails the same way.
	private dead: { error: Error } | { result: XurlResult } | undefined;
	private nextId = 0;
	private out = "";
	private err = "";
	private readonly signal: AbortSignal | undefined;
	private readonly onAbort = () => {
		this.child?.kill("SIGTERM");
	};

	constructor(signal: AbortSignal | undefined) {
		this.signal = signal;
		signal?.addEventListener("abort", this.onAbort, { once: true });
	}

	call(args: string[]): Promise<XurlResult> {
		if (this.pending) return Promise.reject(new Error("xurl calls must not overlap"));
		if (!this.child && !this.dead) this.start();
		if (this.dead) return "error" in this.dead ? Promise.reject(this.dead.error) : Promise.resolve(this.dead.result);
		const child = this.child!;
		const id = ++this.nextId;
		return new Promise<XurlResult>((resolve, reject) => {
			this.pending = { id, resolve, reject };
			child.stdin.write(`${JSON.stringify({ id, args, timeout: XURL_TIMEOUT_MS })}\n`);
		});
	}

	/** End the run: EOF makes the runner exit, then fnox exits; resolves on the child's `close`. */
	async close(): Promise<void> {
		this.signal?.removeEventListener("abort", this.onAbort);
		this.child?.stdin.end();
		await this.exited;
	}

	private start(): void {
		const child = spawn("fnox", ["--non-interactive", "-c", xurlManifestPath(), "exec", "--", "node", RUNNER], { stdio: ["pipe", "pipe", "pipe"] });
		this.child = child;
		let finished!: () => void;
		this.exited = new Promise<void>((resolve) => {
			finished = resolve;
		});
		child.stdin.on("error", () => {});
		child.stderr.setEncoding("utf8");
		child.stderr.on("data", (chunk: string) => {
			if (this.err.length < MAX_LAUNCH_STDERR) this.err = (this.err + chunk).slice(0, MAX_LAUNCH_STDERR);
		});
		child.stdout.setEncoding("utf8");
		child.stdout.on("data", (chunk: string) => {
			this.out += chunk;
			for (let newline = this.out.indexOf("\n"); newline !== -1; newline = this.out.indexOf("\n")) {
				const line = this.out.slice(0, newline);
				this.out = this.out.slice(newline + 1);
				this.answer(line);
			}
		});
		child.once("error", (error) => {
			this.fail({ error });
			if (child.pid === undefined) finished();
		});
		child.once("close", (code) => {
			this.fail({ result: { stdout: "", stderr: this.err, code: code || 1 } });
			finished();
		});
	}

	private answer(line: string): void {
		const pending = this.pending;
		if (!pending) return;
		this.pending = undefined;
		try {
			const reply = JSON.parse(line) as Partial<XurlResult> & { id?: unknown };
			if (reply.id !== pending.id || typeof reply.code !== "number") throw new Error("unexpected reply");
			pending.resolve({ stdout: String(reply.stdout ?? ""), stderr: String(reply.stderr ?? ""), code: reply.code, killed: reply.killed === true });
		} catch {
			pending.resolve({ stdout: "", stderr: "xurl runner protocol error", code: 1 });
		}
	}

	private fail(dead: { error: Error } | { result: XurlResult }): void {
		this.dead ??= dead;
		const pending = this.pending;
		this.pending = undefined;
		if (!pending) return;
		if ("error" in dead) pending.reject(dead.error);
		else pending.resolve(dead.result);
	}
}

/**
 * Run `use` with one credentialed xurl runner. The fnox child starts on the first call and always ends with
 * the run: normally by EOF on its stdin, on abort by SIGTERM (fnox forwards it to the runner), and if Pi dies
 * its stdin closes and the runner exits on its own.
 */
export async function withXurlSession<T>(signal: AbortSignal | undefined, use: (session: XurlSession) => Promise<T>): Promise<T> {
	const session = new FnoxSession(signal);
	try {
		return await use(session);
	} finally {
		await session.close();
	}
}

/** Redact headers, tokens, URLs and controls before a bounded diagnostic is shown. */
export function diagnostic(text: string): string {
	return text
		.replace(/\u001b\[[0-9;]*m/g, "")
		.replace(/\b(authorization|proxy-authorization)["']?\s*:\s*[^\r\n,;]*/gi, "$1: <redacted>")
		.replace(/\b(x-api-key|cookie|set-cookie)\s*:\s*[^\r\n]*/gi, "$1: <redacted>")
		.replace(/\bbearer\s+[^\s,;]+/gi, "Bearer <redacted>")
		.replace(/\b(access[_-]?token|refresh[_-]?token|client[_-]?secret|api[_-]?key|password)\s*[:=]\s*(?:"[^"]*"|'[^']*'|[^\s,;]+)/gi, "$1=<redacted>")
		.replace(/https?:\/\/[^\s"'<>]+/gi, "<url>")
		.replace(/[\u0000-\u001f\u007f-\u009f]/g, " ")
		.replace(/[A-Za-z0-9_\-.]{24,}/g, "<redacted>")
		.replace(/\s+/g, " ")
		.trim()
		.slice(0, 200);
}

function problemFields(body: unknown): Record<string, unknown> | undefined {
	if (!body || typeof body !== "object" || Array.isArray(body)) return undefined;
	return body as Record<string, unknown>;
}

function httpStatus(value: unknown): number | undefined {
	const status = typeof value === "number" ? value : typeof value === "string" && /^\d{3}$/.test(value) ? Number(value) : NaN;
	return Number.isInteger(status) && status >= 100 && status <= 599 ? status : undefined;
}

function explicitStatus(body: Record<string, unknown> | undefined, ...diagnostics: string[]): number | undefined {
	const bodyStatus = httpStatus(body?.status);
	if (bodyStatus !== undefined) return bodyStatus;
	for (const text of diagnostics) {
		const match = text.match(/(?:^|\n)\s*(?:Error:\s*)?HTTP(?:\s+error|\s+status)\s*[:=]?\s*(\d{3})\b/i);
		const status = match ? httpStatus(match[1]) : undefined;
		if (status !== undefined) return status;
	}
	return undefined;
}

function problemParts(body: Record<string, unknown> | undefined): unknown[] {
	const errors = Array.isArray(body?.errors) ? body.errors.slice(0, 3) : [];
	return [body?.title, body?.detail, body?.message, body?.code, ...errors.flatMap((item) => {
		const error = problemFields(item);
		return [error?.title, error?.detail, error?.message, error?.code];
	})];
}

/** Milliseconds until a 429 says its limit resets, from X's absolute or relative wording or a reset header. */
function rateLimitResetMs(body: Record<string, unknown> | undefined, stderr: string, stdout: string): number | undefined {
	const text = [...problemParts(body), body?.message, stderr, stdout]
		.filter((value): value is string => typeof value === "string")
		.join(" ");
	const now = Date.now();
	const candidates: number[] = [];
	for (const match of text.matchAll(/resets?\s+at\s+(\d{4}-\d{2}-\d{2}T[0-9:.]+(?:Z|[+-]\d{2}:?\d{2}))/gi)) {
		const at = Date.parse(match[1]);
		if (Number.isFinite(at)) candidates.push(Math.max(0, at - now));
	}
	for (const match of text.matchAll(/\bin\s+(\d+(?:\.\d+)?)\s*(seconds?|secs?|s|minutes?|mins?|m)\b/gi)) {
		const amount = Number(match[1]);
		if (!Number.isFinite(amount)) continue;
		candidates.push(match[2].toLowerCase().startsWith("m") ? amount * 60_000 : amount * 1000);
	}
	for (const match of text.matchAll(/x-rate-limit-reset\s*[:=]\s*(\d{10,13})/gi)) {
		const raw = Number(match[1]);
		candidates.push(Math.max(0, (match[1].length <= 10 ? raw * 1000 : raw) - now));
	}
	return candidates.length ? Math.max(...candidates) : undefined;
}

function safeDiagnosticSummary(text: string): string {
	const status = explicitStatus(undefined, text);
	if (status !== undefined) return `xurl reported HTTP ${status}`;
	if (/NoAuthMethod/i.test(text)) return "xurl reported NoAuthMethod";
	if (/RefreshTokenError/i.test(text)) return "xurl reported RefreshTokenError";
	if (/Auth Error/i.test(text)) return "xurl reported an authentication error";
	if (OPERATOR_PROBLEM.test(text)) return "fnox/pass-cli operator diagnostic";
	if (TRANSIENT_TRANSPORT.test(text)) return "transient transport diagnostic";
	if (/^\s*(?:Error:\s*)?request failed\s*$/i.test(text)) return "xurl request failed";
	return "";
}

function safeProblem(body: Record<string, unknown> | undefined, stderr: string, stdout: string): string {
	const errors = Array.isArray(body?.errors) ? body.errors.slice(0, 3) : [];
	const errorParts = errors.flatMap((item) => {
		const error = problemFields(item);
		return [error?.title, error?.detail, error?.message, error?.code];
	});
	const values = [body?.title, body?.detail, body?.code, ...errorParts]
		.filter((value): value is string | number => typeof value === "string" || typeof value === "number")
		.map((value) => diagnostic(String(value)))
		.filter(Boolean);
	if (body) {
		const stderrSummary = safeDiagnosticSummary(stderr);
		if (stderrSummary) values.push(stderrSummary);
	} else {
		const summary = safeDiagnosticSummary(stderr) || safeDiagnosticSummary(stdout);
		if (summary) values.push(summary);
	}
	const unique = [...new Set(values)].slice(0, 6);
	if (!unique.length) return "no safe detail";
	const combined = unique.join("; ");
	return combined.length > 450 ? `${combined.slice(0, 447)}...` : combined;
}

const TRANSIENT_HTTP_STATUSES = new Set([500, 502, 503, 504]);
const TRANSIENT_TRANSPORT = /\b(ECONNRESET|ETIMEDOUT|EAI_AGAIN|temporary network failure|connection reset)\b/i;
const OPERATOR_PROBLEM = /fnox::|\bfnox\b|pass-cli|proton/i;
const AUTH_PROBLEM = /NoAuthMethod|RefreshTokenError|Auth Error|unauthori[sz]ed|expired|invalid[_ ]token/i;

function contains(pattern: RegExp, ...sources: string[]): boolean {
	return sources.some((source) => pattern.test(source));
}

/** Classify explicit status first, then bounded structured or plain diagnostics; never concatenate streams. */
function classifyFailure(body: Record<string, unknown> | undefined, stderr: string, stdout: string, operation: XurlOperation): XurlError {
	const status = explicitStatus(body, stderr, body ? "" : stdout);
	const fields = safeProblem(body, stderr, stdout);
	const suffix = fields ? ` (${fields})` : "";
	const prefix = `X ${operation}`;
	if (status === 429) {
		return new XurlError("rate-limit", `${prefix} failed (HTTP 429); resume after the rate limit clears.${suffix}`, false, rateLimitResetMs(body, stderr, stdout));
	}
	if (status === 401) return new XurlError("auth", `${prefix} failed (HTTP 401); ${AUTH_HINT}${suffix}`);
	if (status === 403) return new XurlError("api", `${prefix} failed (HTTP 403 access denied); stop for operator review.${suffix}`);
	if (status !== undefined) {
		if (TRANSIENT_HTTP_STATUSES.has(status)) return new XurlError("api", `${prefix} failed (HTTP ${status})${suffix}`, true);
		return new XurlError("api", `${prefix} failed (HTTP ${status}); resolve this response before resuming.${suffix}`);
	}
	const structured = problemParts(body).filter((value): value is string => typeof value === "string");
	if (contains(OPERATOR_PROBLEM, stderr, stdout, ...structured)) {
		return new XurlError("operator", `${prefix} failed without an HTTP status; ${OPERATOR_HINT}${suffix}`);
	}
	if (contains(AUTH_PROBLEM, stderr, stdout, ...structured)) {
		return new XurlError("auth", `${prefix} failed without an HTTP status; ${AUTH_HINT}${suffix}`);
	}
	if (contains(TRANSIENT_TRANSPORT, stderr, ...(body ? [] : [stdout]))) {
		return new XurlError("api", `${prefix} failed with a transient transport error (HTTP status unavailable)${suffix}`, true);
	}
	return new XurlError("api", `${prefix} failed (HTTP status unavailable); inspect the sanitized xurl/operator diagnostic and resolve the cause before resuming.${suffix}`);
}

function hasResponse(body: Record<string, unknown>): boolean {
	return body.data !== undefined || body.meta !== undefined;
}

function isSearchAll(args: string[]): boolean {
	return args[0] === "-X" && args[1] === "GET" && /^\/2\/tweets\/search\/all(?:\?|$)/.test(args[2] ?? "");
}

function pause(ms: number, signal?: AbortSignal): Promise<void> {
	if (ms <= 0 || signal?.aborted) return Promise.resolve();
	return new Promise((resolve) => {
		const onAbort = () => {
			clearTimeout(timer);
			resolve();
		};
		const timer = setTimeout(() => {
			signal?.removeEventListener("abort", onAbort);
			resolve();
		}, ms);
		signal?.addEventListener("abort", onAbort, { once: true });
	});
}

async function runXurl(session: XurlSession, args: string[], operation: XurlOperation, signal?: AbortSignal): Promise<Record<string, unknown>> {
	const searchAll = isSearchAll(args);
	for (let attempt = 0; ; attempt++) {
		if (signal?.aborted) throw new XurlError("aborted", `X ${operation} aborted; HTTP status unavailable.`);
		if (searchAll) {
			const wait = SEARCH_ALL_MIN_INTERVAL_MS - (Date.now() - lastSearchAllAt);
			if (wait > 0) await pause(wait, signal);
			if (signal?.aborted) throw new XurlError("aborted", `X ${operation} aborted; HTTP status unavailable.`);
			lastSearchAllAt = Date.now();
		}
		let result: XurlResult;
		try {
			result = await session.call(args);
		} catch (error) {
			if (signal?.aborted) throw new XurlError("aborted", `X ${operation} aborted; HTTP status unavailable.`);
			const err = error as { code?: unknown };
			if (err?.code === "ENOENT") throw new XurlError("operator", `fnox is not installed or not on PATH. ${OPERATOR_HINT}`);
			throw new XurlError("api", `Could not run X ${operation}; HTTP status unavailable. Resolve the local execution issue before resuming.`);
		}
		if (signal?.aborted) throw new XurlError("aborted", `X ${operation} aborted; HTTP status unavailable.`);
		const stderr = result.stderr ?? "";
		const stdout = result.stdout ?? "";
		let parsed: Record<string, unknown> | undefined;
		try {
			parsed = problemFields(JSON.parse(stdout.trim()));
		} catch {
			parsed = undefined;
		}
		if (result.killed) {
			const status = explicitStatus(parsed, stderr, parsed ? "" : stdout);
			throw new XurlError("timeout", `X ${operation} timed out after ${XURL_TIMEOUT_MS} ms (HTTP ${status ?? "status unavailable"}); resolve the timeout before resuming.`);
		}
		const errorOnly = parsed !== undefined && !hasResponse(parsed);
		if (result.code !== 0 || !parsed || errorOnly) {
			const failure = classifyFailure(parsed, stderr, stdout, operation);
			if (attempt === 0 && failure.transient) continue;
			if (attempt === 0 && failure.kind === "rate-limit" && failure.retryAfterMs !== undefined && failure.retryAfterMs <= SHORT_RATE_LIMIT_MAX_WAIT_MS) {
				await pause(failure.retryAfterMs + RATE_LIMIT_RETRY_BUFFER_MS, signal);
				continue;
			}
			if (failure.transient) {
				throw new XurlError(failure.kind, `${failure.message}; one retry exhausted. Resume this active sync after the transient X service/transport issue clears.`);
			}
			throw failure;
		}
		return parsed;
	}
}

export async function whoami(session: XurlSession, signal?: AbortSignal): Promise<{ id: string; username: string }> {
	const body = (await runXurl(session, ["whoami"], "whoami", signal)) as { data?: { id?: unknown; username?: unknown } };
	const id = body.data?.id;
	if (typeof id !== "string" || !/^\d+$/.test(id)) throw new XurlError("api", "xurl whoami returned no user id.");
	return { id, username: String(body.data?.username ?? "") };
}

export const TWEET_FIELDS = "created_at,conversation_id,entities,note_tweet,referenced_tweets,lang,attachments,article,public_metrics";
export const EXPANSIONS = "author_id,attachments.media_keys,referenced_tweets.id,referenced_tweets.id.author_id,referenced_tweets.id.attachments.media_keys,article.cover_media";
export const USER_FIELDS = "username,name,profile_image_url,description,entities";
export const MEDIA_FIELDS = "type,url,preview_image_url,alt_text";

export type Includes = { tweets?: unknown[]; users?: unknown[]; media?: unknown[] };

export type BookmarksPage = {
	data: unknown[];
	includes: Includes;
	meta?: Record<string, unknown>;
	errors?: unknown[];
	nextToken?: string;
};

/** One bookmarks page (newest first). Explicit GET; never a write endpoint. */
export async function bookmarksPage(session: XurlSession, userId: string, maxResults: number, paginationToken: string | undefined, signal?: AbortSignal): Promise<BookmarksPage> {
	if (!/^\d+$/.test(userId)) throw new XurlError("api", "Invalid X user id.");
	const query = [
		`max_results=${maxResults}`,
		paginationToken ? `pagination_token=${encodeURIComponent(paginationToken)}` : "",
		`tweet.fields=${TWEET_FIELDS}`,
		`expansions=${EXPANSIONS}`,
		`user.fields=${USER_FIELDS}`,
		`media.fields=${MEDIA_FIELDS}`,
	].filter(Boolean).join("&");
	const body = (await runXurl(session, ["-X", "GET", `/2/users/${userId}/bookmarks?${query}`], "bookmarks page", signal)) as Record<string, any>;
	return {
		data: Array.isArray(body.data) ? body.data : [],
		includes: body.includes && typeof body.includes === "object" ? body.includes : {},
		meta: body.meta && typeof body.meta === "object" ? body.meta : undefined,
		errors: Array.isArray(body.errors) ? body.errors : undefined,
		nextToken: typeof body.meta?.next_token === "string" ? body.meta.next_token : undefined,
	};
}

const CONVERSATION_PAGE_SIZE = 100;

/**
 * One full-archive search page for the author's own posts in one conversation (`conversation_id:<id> from:<handle>`).
 * Recent search only covers about 7 days, so this reads search/all. Explicit GET; one request per thread.
 */
export async function conversationPage(session: XurlSession, conversationId: string, handle: string, signal?: AbortSignal): Promise<BookmarksPage> {
	if (!/^\d+$/.test(conversationId)) throw new XurlError("api", "Invalid X conversation id.");
	if (!/^[A-Za-z0-9_]{1,15}$/.test(handle)) throw new XurlError("api", "Invalid X handle.");
	const query = [
		`query=${encodeURIComponent(`conversation_id:${conversationId} from:${handle}`)}`,
		`max_results=${CONVERSATION_PAGE_SIZE}`,
		"tweet.fields=created_at,author_id,referenced_tweets,note_tweet,entities,attachments",
		"expansions=attachments.media_keys",
		`media.fields=${MEDIA_FIELDS}`,
	].join("&");
	const body = (await runXurl(session, ["-X", "GET", `/2/tweets/search/all?${query}`], "thread lookup", signal)) as Record<string, any>;
	// Observed: search/all returns a next_token even when the page is not full (its next page only repeats the
	// oldest post), so more posts exist only when this page is full.
	const full = Number(body.meta?.result_count) >= CONVERSATION_PAGE_SIZE;
	return {
		data: Array.isArray(body.data) ? body.data : [],
		includes: body.includes && typeof body.includes === "object" ? body.includes : {},
		meta: body.meta && typeof body.meta === "object" ? body.meta : undefined,
		errors: Array.isArray(body.errors) ? body.errors : undefined,
		nextToken: full && typeof body.meta?.next_token === "string" ? body.meta.next_token : undefined,
	};
}
