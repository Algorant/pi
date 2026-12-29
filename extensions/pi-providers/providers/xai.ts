import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { getAgentDir, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import {
	MissingUsageCredentialsError,
	UsageHttpError,
	createUsageHttpError,
	formatReset,
	nonNegative,
	parseRetryAfter,
	resolvePlan,
	withTimeout,
	type ProviderLimits,
	type RateWindow,
} from "../shared.ts";

const XAI_CLI_SETTINGS_URL = "https://cli-chat-proxy.grok.com/v1/settings";
const XAI_CLI_BILLING_URL = "https://cli-chat-proxy.grok.com/v1/billing?format=credits";
const XAI_ERROR_DETAIL_LIMIT = 300;

/**
 * Pi-managed xAI OAuth presence only. An expired-but-refreshable grant counts as
 * configured, because the registry refreshes the token at fetch time and the
 * token itself is never read or copied here. API-key auth is deliberately ignored
 * so an api-key account never selects the plan provider.
 */
export function hasXaiOAuth(): boolean {
	try {
		const authPath = join(getAgentDir(), "auth.json");
		if (!existsSync(authPath)) return false;
		const entry = JSON.parse(readFileSync(authPath, "utf8")).xai;
		if (entry?.type !== "oauth") return false;
		return (typeof entry.access === "string" && entry.access.length > 0)
			|| (typeof entry.refresh === "string" && entry.refresh.length > 0);
	} catch {
		return false;
	}
}

/**
 * The unofficial cli-chat-proxy accepts the stored bearer token as-is; it needs
 * no client-version branding headers and no user id round-trip.
 */
function xaiProxyHeaders(accessToken: string): Record<string, string> {
	return {
		Authorization: `Bearer ${accessToken}`,
		Accept: "application/json",
	};
}

/** A 403 explains itself in the body; that sentence is the error, not the bare code. */
async function xaiHttpError(response: Response): Promise<UsageHttpError> {
	if (response.status !== 403) return createUsageHttpError(response);
	const text = await response.text().catch(() => "");
	let detail = text;
	try {
		const parsed = JSON.parse(text);
		if (typeof parsed?.error === "string") detail = parsed.error;
		else if (typeof parsed?.message === "string") detail = parsed.message;
	} catch {
		// A non-JSON body is already the message.
	}
	const line = detail.replace(/\s+/g, " ").trim().slice(0, XAI_ERROR_DETAIL_LIMIT);
	return new UsageHttpError(403, parseRetryAfter(response.headers.get("Retry-After")), line || undefined);
}

function centsValue(value: unknown): number | undefined {
	if (typeof value === "number") return nonNegative(value);
	if (value && typeof value === "object" && typeof (value as { val?: unknown }).val === "number") {
		return nonNegative((value as { val: number }).val);
	}
	return undefined;
}

function xaiPeriodLabel(type: unknown): string {
	const stem = typeof type === "string" ? type.replace(/^USAGE_PERIOD_TYPE_/i, "").toLowerCase() : "";
	if (stem.includes("week")) return "Week";
	if (stem.includes("month")) return "Month";
	if (stem.includes("day")) return "Day";
	if (stem.includes("hour") || stem.includes("five")) return "5h";
	return "Usage";
}

/**
 * Map the unofficial cli-chat-proxy `billing?format=credits` snapshot to at most
 * one window. Unified-billing snapshots omit `creditUsagePercent`; percent falls
 * back to `used / monthlyLimit` when the limit is positive, then to 0% only when
 * the payload's `currentPeriod` contains now. An ended period without a percent
 * is unknown: no window, never a fabricated 0%.
 */
export function mapXaiUsage(data: any, now = Date.now()): RateWindow[] {
	const config = data?.config && typeof data.config === "object" ? data.config : data;
	if (!config || typeof config !== "object") return [];
	const percent = nonNegative(config.creditUsagePercent);
	const monthlyLimit = centsValue(config.monthlyLimit);
	const used = centsValue(config.used);
	const ratio = monthlyLimit !== undefined && monthlyLimit > 0 && used !== undefined
		? (used / monthlyLimit) * 100
		: undefined;
	const period = config.currentPeriod && typeof config.currentPeriod === "object" ? config.currentPeriod : undefined;
	const periodRunning = !!period && Date.parse(period.start) <= now && Date.parse(period.end) > now;
	const usedPercent = percent ?? ratio ?? (periodRunning ? 0 : undefined);
	if (usedPercent === undefined) return [];
	const end = typeof period?.end === "string"
		? period.end
		: typeof config.billingPeriodEnd === "string" ? config.billingPeriodEnd : undefined;
	const resetDate = end ? new Date(end) : undefined;
	const hasReset = resetDate !== undefined && Number.isFinite(resetDate.getTime());
	return [{
		label: xaiPeriodLabel(period?.type),
		usedPercent: Math.min(100, usedPercent),
		resetDescription: hasReset ? formatReset(resetDate) : undefined,
		resetAt: hasReset ? resetDate.toISOString() : undefined,
	}];
}

export function mapXaiPlan(data: any): string {
	for (const value of [data?.subscription_tier_display, data?.subscription_tier]) {
		if (typeof value === "string" && value.trim()) return value.trim();
	}
	throw new Error("no plan in settings");
}

/**
 * xAI Grok plan meter. The OAuth access token comes from Pi's model registry,
 * which refreshes an expired grant itself; the token is never copied out of
 * `auth.json` here. Meter selection requires a stored xAI OAuth account, so an
 * API-key account never reaches this unofficial cli-chat-proxy reading.
 */
export async function refreshQuota(ctx: Pick<ExtensionContext, "modelRegistry">, signal?: AbortSignal): Promise<ProviderLimits> {
	const accessToken = (await ctx.modelRegistry.getProviderAuth("xai"))?.auth?.apiKey;
	if (!accessToken) throw new MissingUsageCredentialsError("xai");
	const { signal: bounded, cleanup } = withTimeout(signal);
	try {
		const read = async (url: string) => {
			const res = await fetch(url, {
				headers: xaiProxyHeaders(accessToken),
				redirect: "error",
				signal: bounded,
			});
			if (!res.ok) throw await xaiHttpError(res);
			return await res.json();
		};
		const windows = mapXaiUsage(await read(XAI_CLI_BILLING_URL));
		const plan = await resolvePlan("xai", async () => mapXaiPlan(await read(XAI_CLI_SETTINGS_URL)));
		return { windows, ...plan };
	} finally {
		cleanup();
	}
}
