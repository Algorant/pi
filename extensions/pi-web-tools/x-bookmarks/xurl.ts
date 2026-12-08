import os from "node:os";
import path from "node:path";

// Read-only X access through xurl. Every call is launched as
//   fnox --non-interactive -c <manifest> exec -- xurl <args>
// (argv, no shell) so xurl receives its app credentials from the operator's value-free fnox manifest.
// There is no bare-xurl path or login. Credential values never pass through this code.

export type XurlExec = (
	command: string,
	args: string[],
	options?: { signal?: AbortSignal; timeout?: number },
) => Promise<{ stdout: string; stderr: string; code: number; killed?: boolean }>;

export type XurlErrorKind = "operator" | "auth" | "rate-limit" | "timeout" | "aborted" | "api";
export type XurlOperation = "whoami" | "bookmarks page" | "thread lookup";

export class XurlError extends Error {
	readonly kind: XurlErrorKind;
	readonly transient: boolean;

	constructor(kind: XurlErrorKind, message: string, transient = false) {
		super(message);
		this.kind = kind;
		this.transient = transient;
		this.name = "XurlError";
	}
}

export const XURL_TIMEOUT_MS = 30_000;
const MANIFEST_RELATIVE = [".config", "fnox", "manifests", "xurl.toml"];

const OPERATOR_HINT = "operator action: restore pass-cli access and the xurl fnox manifest (~/.config/fnox/manifests/xurl.toml); bare xurl was not used.";
const AUTH_HINT = "X rejected the OAuth2 session or it is unusable. No login was attempted; operator: re-authenticate xurl (see the utils skill, Secrets).";

export function xurlManifestPath(): string {
	return path.join(os.homedir(), ...MANIFEST_RELATIVE);
}

export function xurlLaunch(args: string[]): { command: string; args: string[] } {
	return { command: "fnox", args: ["--non-interactive", "-c", xurlManifestPath(), "exec", "--", "xurl", ...args] };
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
	return [body?.title, body?.detail, body?.code, ...errors.flatMap((item) => {
		const error = problemFields(item);
		return [error?.title, error?.detail, error?.message, error?.code];
	})];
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
	if (status === 429) return new XurlError("rate-limit", `${prefix} failed (HTTP 429); resume after the rate limit clears.${suffix}`);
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

async function runXurl(exec: XurlExec, args: string[], operation: XurlOperation, signal?: AbortSignal): Promise<Record<string, unknown>> {
	for (let attempt = 0; ; attempt++) {
		if (signal?.aborted) throw new XurlError("aborted", `X ${operation} aborted; HTTP status unavailable.`);
		const launch = xurlLaunch(args);
		let result: Awaited<ReturnType<XurlExec>>;
		try {
			result = await exec(launch.command, launch.args, { signal, timeout: XURL_TIMEOUT_MS });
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
			if (failure.transient) {
				throw new XurlError(failure.kind, `${failure.message}; one retry exhausted. Resume this active sync after the transient X service/transport issue clears.`);
			}
			throw failure;
		}
		return parsed;
	}
}

export async function whoami(exec: XurlExec, signal?: AbortSignal): Promise<{ id: string; username: string }> {
	const body = (await runXurl(exec, ["whoami"], "whoami", signal)) as { data?: { id?: unknown; username?: unknown } };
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
export async function bookmarksPage(exec: XurlExec, userId: string, maxResults: number, paginationToken: string | undefined, signal?: AbortSignal): Promise<BookmarksPage> {
	if (!/^\d+$/.test(userId)) throw new XurlError("api", "Invalid X user id.");
	const query = [
		`max_results=${maxResults}`,
		paginationToken ? `pagination_token=${encodeURIComponent(paginationToken)}` : "",
		`tweet.fields=${TWEET_FIELDS}`,
		`expansions=${EXPANSIONS}`,
		`user.fields=${USER_FIELDS}`,
		`media.fields=${MEDIA_FIELDS}`,
	].filter(Boolean).join("&");
	const body = (await runXurl(exec, ["-X", "GET", `/2/users/${userId}/bookmarks?${query}`], "bookmarks page", signal)) as Record<string, any>;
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
export async function conversationPage(exec: XurlExec, conversationId: string, handle: string, signal?: AbortSignal): Promise<BookmarksPage> {
	if (!/^\d+$/.test(conversationId)) throw new XurlError("api", "Invalid X conversation id.");
	if (!/^[A-Za-z0-9_]{1,15}$/.test(handle)) throw new XurlError("api", "Invalid X handle.");
	const query = [
		`query=${encodeURIComponent(`conversation_id:${conversationId} from:${handle}`)}`,
		`max_results=${CONVERSATION_PAGE_SIZE}`,
		"tweet.fields=created_at,author_id,referenced_tweets,note_tweet,entities,attachments",
		"expansions=attachments.media_keys",
		`media.fields=${MEDIA_FIELDS}`,
	].join("&");
	const body = (await runXurl(exec, ["-X", "GET", `/2/tweets/search/all?${query}`], "thread lookup", signal)) as Record<string, any>;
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
