import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { ModelRuntime, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import {
	MissingUsageCredentialsError,
	createUsageHttpError,
	formatReset,
	withTimeout,
	type ProviderLimits,
	type RateWindow,
	type ResetGroup,
} from "../shared.ts";

/** The existing limits-owned Codex-plan login store, read-only from here. */
const CODEX_AUTH_PATH = join(homedir(), ".local", "state", "pi-limits", "codex-auth.json");
const CODEX_LOGIN_PROVIDER = "openai-codex";
const CODEX_USAGE_URL = "https://chatgpt.com/backend-api/wham/usage";

const OPENAI_PLAN_TYPES = ["prolite"] as const;

let runtimePromise: Promise<ModelRuntime> | undefined;
function limitsRuntime(): Promise<ModelRuntime> {
	runtimePromise ??= ModelRuntime.create({ authPath: CODEX_AUTH_PATH });
	return runtimePromise;
}

/**
 * Current access token from the existing Codex-plan login store. The SDK
 * resolves and refreshes a stored credential itself; nothing is read from Pi's
 * `auth.json`, copied, or logged. No stored login means the card has no
 * credentials.
 */
async function resolveCodexUsageToken(): Promise<string> {
	if (!existsSync(CODEX_AUTH_PATH)) throw new MissingUsageCredentialsError("openai");
	try {
		const runtime = await limitsRuntime();
		if (runtime.getProviderAuthStatus(CODEX_LOGIN_PROVIDER).source !== "stored") {
			throw new MissingUsageCredentialsError("openai");
		}
		const resolved = await runtime.getAuth(CODEX_LOGIN_PROVIDER);
		const accessToken = resolved?.auth.apiKey;
		if (!accessToken) throw new MissingUsageCredentialsError("openai");
		return accessToken;
	} catch (error) {
		if (error instanceof MissingUsageCredentialsError) throw error;
		throw new MissingUsageCredentialsError("openai");
	}
}

function windowLabel(windowSeconds?: number, fallbackWindowSeconds?: number): string {
	const safeWindowSeconds =
		typeof windowSeconds === "number" && windowSeconds > 0
			? windowSeconds
			: typeof fallbackWindowSeconds === "number" && fallbackWindowSeconds > 0
				? fallbackWindowSeconds
				: 0;
	if (!safeWindowSeconds) return "0h";
	const windowHours = Math.round(safeWindowSeconds / 3600);
	if (windowHours >= 144) return "Week";
	if (windowHours >= 24) return "Day";
	return `${windowHours}h`;
}

function pushWindow(
	windows: RateWindow[],
	window: { reset_at?: number; limit_window_seconds?: number; used_percent?: number } | undefined,
	fallbackWindowSeconds: number,
): void {
	if (!window) return;
	const resetDate = window.reset_at ? new Date(window.reset_at * 1000) : undefined;
	windows.push({
		label: windowLabel(window.limit_window_seconds, fallbackWindowSeconds),
		usedPercent: window.used_percent || 0,
		resetDescription: resetDate ? formatReset(resetDate) : undefined,
		resetAt: resetDate?.toISOString(),
	});
}

function parsePlanType(value: unknown): string | undefined {
	return typeof value === "string" && (OPENAI_PLAN_TYPES as readonly string[]).includes(value)
		? value
		: undefined;
}

/** The Codex reply reports only a count, with no expiry or cleared windows. */
function mapCodexResets(value: unknown): ResetGroup[] | undefined {
	if (!value || typeof value !== "object") return undefined;
	const available = (value as { available_count?: unknown }).available_count;
	if (typeof available !== "number" || !Number.isFinite(available) || available < 0) return undefined;
	return [{ label: "Full", available, clears: [] }];
}

/** Map the Codex-plan usage reply to the 5h and weekly windows plus plan type. */
export function mapOpenAIUsage(data: any): ProviderLimits {
	const windows: RateWindow[] = [];
	const rateLimit = data?.rate_limit;
	pushWindow(windows, rateLimit?.primary_window, 10_800);
	pushWindow(windows, rateLimit?.secondary_window, 86_400);
	const planType = parsePlanType(data?.plan_type);
	const resets = mapCodexResets(data?.rate_limit_reset_credits);
	return { windows, ...(resets ? { resets } : {}), ...(planType ? { planType } : {}) };
}

/** OpenAI Codex-plan quota feed from the existing limits-owned login store. */
export async function refreshQuota(signal?: AbortSignal): Promise<ProviderLimits> {
	const accessToken = await resolveCodexUsageToken();
	const { signal: bounded, cleanup } = withTimeout(signal);
	try {
		const res = await fetch(CODEX_USAGE_URL, {
			headers: { Authorization: `Bearer ${accessToken}`, Accept: "application/json" },
			redirect: "error",
			signal: bounded,
		});
		if (res.status === 401 || res.status === 403) throw new MissingUsageCredentialsError("openai");
		if (!res.ok) throw createUsageHttpError(res);
		return mapOpenAIUsage(await res.json());
	} finally {
		cleanup();
	}
}

export default function registerOpenAI(_pi: ExtensionAPI): void {}
