import { spawn } from "node:child_process";
import { existsSync, watch } from "node:fs";
import { appendFile, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { getAgentDir, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { PUBLISHED_LIMITS_EVENT, publishLimits, readPublishedLimits, registerPublishedLimitsRefresher, type ProviderLimits, type PublishedLimits } from "../quota/quota-service.ts";

const NAMESPACE = "google-antigravity";
const LABEL = "Google Antigravity";
const MODEL_PREFIX = "gemini-";
const MAX_INPUT_BYTES = 64 * 1024;
const STATUS_TIMEOUT_MS = 6_000;
const STATUS_KEYS = new Map([["gemini-5h", "5h"], ["gemini-weekly", "Week"]]);

function parseReset(value: unknown, observedAt: number): string | undefined {
	if (typeof value === "string" && value.length <= 64 && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/u.test(value)) {
		const parsed = Date.parse(value);
		if (Number.isFinite(parsed)) return new Date(parsed).toISOString();
	}
	if (typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= 31_536_000) {
		return new Date(observedAt + value * 1000).toISOString();
	}
}

function parseStatusLine(input: string, observedAt = Date.now()): ProviderLimits {
	if (Buffer.byteLength(input, "utf8") > MAX_INPUT_BYTES) throw new Error("Antigravity statusLine sample rejected");
	const payload: any = JSON.parse(input);
	const states = new Set(["idle", "working", "tool_use", "reviewing", "authenticating", "initializing", "error"]);
	if (!payload || payload.product !== "antigravity" || !states.has(payload.agent_state) || payload.agent_state === "authenticating" || payload.agent_state === "error" || !payload.quota || typeof payload.quota !== "object") throw new Error("Antigravity statusLine sample rejected");
	const windows: ProviderLimits["windows"] = [];
	for (const [key, label] of STATUS_KEYS) {
		const bucket = payload.quota[key];
		if (!bucket || bucket.disabled === true || typeof bucket.remaining_fraction !== "number" || !Number.isFinite(bucket.remaining_fraction) || bucket.remaining_fraction < 0 || bucket.remaining_fraction > 1) continue;
		const resetAt = parseReset(bucket.reset_time ?? bucket.reset_in_seconds, observedAt);
		if (resetAt && Date.parse(resetAt) <= observedAt) continue;
		windows.push({ label, usedPercent: Math.round((1 - bucket.remaining_fraction) * 100), ...(resetAt ? { resetAt } : {}) });
	}
	if (windows.length === 0) throw new Error("Antigravity Gemini quota unavailable");
	return { windows };
}

async function publishStatusLine(): Promise<void> {
	const input = await new Promise<string>((resolve, reject) => {
		let value = "";
		let size = 0;
		process.stdin.setEncoding("utf8");
		process.stdin.on("data", (chunk: string) => {
			size += Buffer.byteLength(chunk, "utf8");
			if (size > MAX_INPUT_BYTES) { reject(new Error("Antigravity statusLine sample rejected")); process.stdin.destroy(); return; }
			value += chunk;
		});
		process.stdin.once("end", () => resolve(value));
		process.stdin.once("error", reject);
	});
	const fetchedAt = Date.now();
	const data = parseStatusLine(input, fetchedAt);
	publishLimits(NAMESPACE, LABEL, data, fetchedAt, MODEL_PREFIX);
	process.stdout.write(data.windows.map((window) => `${window.label} ${window.usedPercent}%`).join(" · ") + "\n");
	if (process.argv[3]) await writeFile(process.argv[3], "published\n", { mode: 0o600 });
}

async function refreshQuota(previous: PublishedLimits, signal: AbortSignal): Promise<void> {
	const dir = await mkdtemp(join(tmpdir(), "pi-antigravity-quota-"));
	try {
		const settings = join(dir, "settings.json");
		const marker = join(dir, "published");
		const publisher = fileURLToPath(import.meta.url).replaceAll("'", "'\\''");
		const markerArg = marker.replaceAll("'", "'\\''");
		await writeFile(settings, JSON.stringify({ useG1Credits: false, statusLine: { type: "command", command: `bun '${publisher}' --refresh '${markerArg}'` } }), { mode: 0o600 });
		signal.throwIfAborted();
		const agentDir = getAgentDir();
		let resolvePublished!: () => void;
		const published = new Promise<void>((resolve) => { resolvePublished = resolve; });
		const watcher = watch(dir, (_event, filename) => { if (filename?.toString() === "published") resolvePublished(); });
		const tty = spawn("script", ["--quiet", "--return", "/dev/null", "--", "timeout", "--kill-after=1s", `${STATUS_TIMEOUT_MS / 1000}s`, "agy", "--settings", settings], { cwd: join(agentDir, "antigravity"), stdio: ["pipe", "ignore", "ignore"] });
		const stopped = new Promise<void>((resolve, reject) => {
			tty.once("error", reject);
			tty.once("close", () => resolve());
		});
		const abort = () => tty.kill("SIGTERM");
		signal.addEventListener("abort", abort, { once: true });
		try {
			const completed = await Promise.race([published.then(() => true), stopped.then(() => false)]);
			if (!completed && !existsSync(marker)) throw new Error("Antigravity statusLine refresh exited before publishing");
		} finally {
			signal.removeEventListener("abort", abort);
			watcher.close();
			tty.kill("SIGTERM");
			await stopped;
		}
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
}

async function recordRefreshFailure(error: unknown): Promise<void> {
	const name = error instanceof Error ? error.name : typeof error;
	const line = `${JSON.stringify({ at: new Date().toISOString(), event: "quota-statusline-refresh-failed", errorName: name })}\n`;
	try {
		await appendFile(join(getAgentDir(), "antigravity", "proof.jsonl"), line, { mode: 0o600 });
	} catch {}
}

let lastRefreshAt = 0;
export function registerQuota(pi: ExtensionAPI): void {
	registerPublishedLimitsRefresher(pi.events, NAMESPACE, refreshQuota);
	pi.on("turn_end", (_event, ctx) => {
		if (ctx.model?.provider !== NAMESPACE || Date.now() - lastRefreshAt < 60_000) return;
		lastRefreshAt = Date.now();
		const previous = readPublishedLimits().find((entry) => entry.namespace === NAMESPACE)
			?? { namespace: NAMESPACE, label: LABEL, data: { windows: [] }, fetchedAt: 0 };
		void refreshQuota(previous, new AbortController().signal)
			.then(() => pi.events.emit(PUBLISHED_LIMITS_EVENT))
			.catch((error) => recordRefreshFailure(error));
	});
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url) && process.argv[2] === "--refresh") {
	void publishStatusLine().catch(() => { process.stdout.write("AGY quota unavailable\n"); });
}
