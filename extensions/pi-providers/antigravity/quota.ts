import { execFile } from "node:child_process";
import { appendFile } from "node:fs/promises";
import { promisify } from "node:util";
import { join } from "node:path";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import type { ProviderLimits } from "../quota/quota-service.ts";

const USAGE_TIMEOUT_MS = 10_000;
const execFileAsync = promisify(execFile);
const BUCKET_LABELS = new Map([["gemini-5h", "5h"], ["gemini-weekly", "Week"]]);
/** agy has one pool per model family, so its window label carries the pool name. */
const POOL_LABEL = "Gemini models";

function parseReset(value: unknown): string | undefined {
	if (typeof value !== "string" || value.length > 64) return;
	const parsed = Date.parse(value);
	if (!Number.isFinite(parsed) || parsed <= 0) return;
	return new Date(parsed).toISOString();
}

function parseUsage(input: string): ProviderLimits {
	const payload: any = JSON.parse(input);
	if (payload?.status !== "SUCCESS") throw new Error(`agy status ${String(payload?.status ?? "missing")}`);
	const groups = payload.command?.data?.groups;
	const group = Array.isArray(groups) ? groups.find((item: any) => item?.name === "Gemini Models") : undefined;
	if (!group) throw new Error("Gemini group missing");
	const windows: ProviderLimits["windows"] = [];
	for (const bucket of Array.isArray(group.buckets) ? group.buckets : []) {
		const label = BUCKET_LABELS.get(bucket?.id);
		const remaining = bucket?.remaining_fraction;
		if (!label || typeof remaining !== "number" || !Number.isFinite(remaining) || remaining < 0 || remaining > 1) continue;
		const resetAt = parseReset(bucket.reset_time);
		windows.push({ label: `${POOL_LABEL} ${label}`, usedPercent: Math.round((1 - remaining) * 100), ...(resetAt ? { resetAt } : {}) });
	}
	if (windows.length === 0) throw new Error("no Gemini quota buckets");
	windows.sort((left, right) => (left.label.endsWith(" 5h") ? -1 : right.label.endsWith(" 5h") ? 1 : 0));
	return { windows };
}

export async function refreshQuota(signal?: AbortSignal): Promise<ProviderLimits> {
	if (signal?.aborted) throw signal.reason ?? new Error("Antigravity quota refresh aborted");
	const agentDir = getAgentDir();
	const cwd = join(agentDir, "antigravity");
	try {
		const { stdout } = await execFileAsync("agy", ["usage", "--json"], {
			cwd,
			env: process.env,
			timeout: USAGE_TIMEOUT_MS,
			killSignal: "SIGKILL",
			maxBuffer: 64 * 1024,
			signal,
		});
		return parseUsage(stdout);
	} catch (error) {
		await recordRefreshFailure(error);
		throw new Error(quotaFailureReason(error));
	}
}

export function quotaFailureReason(error: unknown): string {
	if (error && typeof error === "object" && "code" in error && (error as NodeJS.ErrnoException).code === "ETIMEDOUT") return "agy usage timed out";
	if (error && typeof error === "object" && "killed" in error && (error as Error & { killed?: boolean }).killed === true) return "agy usage timed out";
	if (error && typeof error === "object" && "code" in error && typeof (error as NodeJS.ErrnoException).code === "number") return `agy exit code ${(error as NodeJS.ErrnoException).code}`;
	if (error instanceof Error && (error.message === "Gemini group missing" || error.message === "no Gemini quota buckets")) return error.message;
	if (error instanceof Error && error.message.startsWith("agy status ")) return error.message;
	if (error instanceof SyntaxError) return "agy returned invalid JSON";
	return "agy usage failed";
}

async function recordRefreshFailure(error: unknown): Promise<void> {
	const reason = quotaFailureReason(error);
	const line = `${JSON.stringify({ at: new Date().toISOString(), event: "quota-usage-refresh-failed", error: reason })}\n`;
	try {
		await appendFile(join(getAgentDir(), "antigravity", "proof.jsonl"), line, { mode: 0o600 });
	} catch {}
}

export const fetchAntigravityLimits = refreshQuota;
