import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import {
	fetchProviderJson,
	formatReset,
	nonNegative,
	type ProviderLimits,
	type RateWindow,
} from "../shared.ts";

/**
 * OpenCode Go is not officially documented but `GET /opencode.ai/zen/go/v1/usage`
 * is live and key-authenticated. Response:
 * `{ usage: { rolling|weekly|monthly: { status, percent, resetsAt } } }`.
 * An exhausted window reports `status: "rate-limited"` with its percent, so a
 * window is kept whenever it carries a percent, whatever its status.
 */
export function mapOpenCodeGoUsage(data: any, now = Date.now()): ProviderLimits {
	const usage = data?.usage;
	const windows: RateWindow[] = [];
	for (const [label, key] of [["5h", "rolling"], ["Week", "weekly"], ["Month", "monthly"]] as const) {
		const item = usage?.[key];
		const percent = nonNegative(item?.percent);
		if (percent === undefined) continue;
		const resetAt = typeof item.resetsAt === "string" ? Date.parse(item.resetsAt) : NaN;
		windows.push({
			label,
			usedPercent: Math.min(100, percent),
			resetDescription: Number.isFinite(resetAt) ? formatReset(new Date(resetAt), now, true) : undefined,
			resetAt: Number.isFinite(resetAt) ? new Date(resetAt).toISOString() : undefined,
		});
	}
	return { windows };
}

export async function refreshQuota(ctx: Pick<ExtensionContext, "modelRegistry">, signal?: AbortSignal): Promise<ProviderLimits> {
	return mapOpenCodeGoUsage(await fetchProviderJson(ctx, "opencode-go", "https://opencode.ai/zen/go/v1/usage", signal));
}
