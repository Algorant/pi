import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { getAgentDir, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import {
	MissingUsageCredentialsError,
	createUsageHttpError,
	formatReset,
	nonNegative,
	withTimeout,
	type ProviderLimits,
} from "../shared.ts";

const RADIUS_GATEWAY = "https://radius.pi.dev";

/**
 * Pi-managed Radius OAuth only: this is the presence check that selects the
 * meter. The token itself comes from the model registry at fetch time, which
 * runs Pi's own locked OAuth refresh; credentials are never copied out of
 * `auth.json`. An API key is not a seat and shows no meter.
 */
export function hasRadiusOAuth(): boolean {
	try {
		const authPath = join(getAgentDir(), "auth.json");
		if (!existsSync(authPath)) return false;
		const entry = JSON.parse(readFileSync(authPath, "utf8")).radius;
		return entry?.type === "oauth" && typeof entry.access === "string" && entry.access.length > 0;
	} catch {
		return false;
	}
}

function radiusText(value: unknown, what: string): string {
	if (typeof value !== "string" || !value) throw new Error(`no ${what} in Radius response`);
	return value;
}

/**
 * Map the Radius membership + billing reads to the seat's monthly allowance.
 * `Month` is the seat's `used / allowance` (capped at 100; overflow draws on the
 * prepaid balance), carries the dollar spend beside the percent, and resets at
 * `membership.current_period_end`. The plan is the seat's tier label
 * (Light/Pro/Heavy/Max). The prepaid credit balance is a money row. A principal
 * without a seat, or a seat with no positive allowance, fails.
 */
export function mapRadiusUsage(principalId: string, membership: any, billing: any, now = Date.now()): ProviderLimits {
	const seat = Array.isArray(membership?.seats) ? membership.seats.find((candidate: any) => candidate?.principal_id === principalId) : undefined;
	if (!seat) throw new Error("no Radius seat for this account");
	const allowance = nonNegative(seat.allowance);
	const used = nonNegative(seat.used);
	if (allowance === undefined || allowance <= 0 || used === undefined) throw new Error("no Radius seat allowance");
	const end = Date.parse(membership?.membership?.current_period_end);
	const hasReset = Number.isFinite(end);
	const tier = Array.isArray(membership?.tiers) ? membership.tiers.find((candidate: any) => candidate?.id === seat.tier) : undefined;
	const available = nonNegative(billing?.balance?.available);
	return {
		windows: [{
			label: "Month",
			usedPercent: Math.min(100, (used / allowance) * 100),
			resetDescription: hasReset ? formatReset(new Date(end), now) : undefined,
			resetAt: hasReset ? new Date(end).toISOString() : undefined,
			spent: { used, allowance },
		}],
		money: available === undefined ? undefined : [{ label: "Prepaid", text: `$${available.toFixed(2)} available` }],
		...(typeof tier?.label === "string" && tier.label ? { plan: tier.label, planFetchedAt: now } : {}),
	};
}

/**
 * Radius seat meter. The OAuth access token comes from Pi's model registry, which
 * refreshes an expired grant itself (as in a session); `/v1/context` names the
 * organization and principal, `billing/membership` the seat and `billing` the balance.
 */
export async function refreshQuota(ctx: Pick<ExtensionContext, "modelRegistry">, signal?: AbortSignal): Promise<ProviderLimits> {
	const accessToken = (await ctx.modelRegistry.getProviderAuth("radius"))?.auth?.apiKey;
	if (!accessToken) throw new MissingUsageCredentialsError("radius");
	const { signal: bounded, cleanup } = withTimeout(signal);
	try {
		const read = async (path: string) => {
			const res = await fetch(`${RADIUS_GATEWAY}${path}`, {
				headers: { Authorization: `Bearer ${accessToken}`, Accept: "application/json" },
				redirect: "error",
				signal: bounded,
			});
			if (!res.ok) throw createUsageHttpError(res);
			return await res.json();
		};
		const context = await read("/v1/context");
		const org = encodeURIComponent(radiusText(context?.organization?.id, "organization"));
		const principalId = radiusText(context?.actor?.principal_id, "principal");
		const [membership, billing] = await Promise.all([read(`/v1/organizations/${org}/billing/membership`), read(`/v1/organizations/${org}/billing`)]);
		return mapRadiusUsage(principalId, membership, billing);
	} finally {
		cleanup();
	}
}
