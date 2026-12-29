import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import {
	MissingUsageCredentialsError,
	createUsageHttpError,
	formatReset,
	nonNegative,
	withTimeout,
	type MoneyLine,
	type ProviderLimits,
	type RateWindow,
} from "../shared.ts";

const FIREWORKS_API = "https://api.fireworks.ai";
const FIREWORKS_SOURCE = "Fireworks internal routes";
const FIREWORKS_BODY_LIMIT = 1_000_000;
const FIREWORKS_ID = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const RFC3339 = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/;

/** Any missing or changed field makes the whole Fireworks reading unavailable; nothing is estimated. */
function fireworksUnavailable(reason: string): never {
	throw new Error(`Fireworks usage unavailable: ${reason}`);
}

function fireworksObject(value: unknown, what: string): Record<string, unknown> {
	if (!value || typeof value !== "object" || Array.isArray(value)) fireworksUnavailable(`${what} is not an object`);
	return value as Record<string, unknown>;
}

function fireworksTime(value: unknown, what: string): number {
	const at = typeof value === "string" && RFC3339.test(value) ? Date.parse(value) : NaN;
	if (!Number.isFinite(at)) fireworksUnavailable(`${what} is not an RFC3339 time`);
	return at;
}

function fireworksPercent(value: unknown, what: string): number {
	const percent = nonNegative(value);
	if (percent === undefined) fireworksUnavailable(`${what} is not a non-negative number`);
	return Math.min(100, percent);
}

function fireworksWindow(label: string, usedPercent: number, endAt: number | undefined, now: number): RateWindow {
	return {
		label,
		usedPercent,
		resetDescription: endAt === undefined ? undefined : formatReset(new Date(endAt), now),
		resetAt: endAt === undefined ? undefined : new Date(endAt).toISOString(),
	};
}

/** The one ACTIVE or CANCELING plan; none or several is unavailable. */
export function fireworksActivePlan(plans: unknown): Record<string, unknown> {
	const body = fireworksObject(plans, "nexusPlans response");
	if (!Array.isArray(body.nexusPlans)) fireworksUnavailable("nexusPlans is not an array");
	if (typeof body.nextPageToken === "string" && body.nextPageToken) fireworksUnavailable("nexusPlans has another page");
	const live = body.nexusPlans.filter((plan) => {
		const state = fireworksObject(plan, "plan").state;
		return state === "ACTIVE" || state === "CANCELING";
	});
	if (live.length !== 1) fireworksUnavailable(`${live.length} live Fireworks plans, expected exactly 1`);
	const plan = fireworksObject(live[0], "plan");
	if (typeof plan.overageEnabled !== "boolean") fireworksUnavailable("plan overageEnabled is not a boolean");
	return plan;
}

/** The user id: final segment of the single matching user's `accounts/{a}/users/{u}` name. */
export function fireworksUserId(users: unknown, account: string): string {
	const body = fireworksObject(users, "users response");
	if (!Array.isArray(body.users) || body.users.length !== 1) fireworksUnavailable("users lookup did not return exactly 1 user");
	const name = fireworksObject(body.users[0], "user").name;
	const match = typeof name === "string" ? /^accounts\/([^/]+)\/users\/([^/]+)$/.exec(name) : null;
	if (!match || match[1] !== account || !FIREWORKS_ID.test(match[2]!)) fireworksUnavailable("user name has an unexpected form");
	return match[2]!;
}

/**
 * Map the Fireworks usage reads to display rows. `Month` is `monthly.usedPercent`
 * (0-100) resetting at `monthly.endTime`; `Rolling` appears only when
 * `rollingWindow` is an object with a numeric `usedPercent`. Overage maps the
 * prefixed `overageStatus` enum (ACTIVE allowed, DISABLED off, UNSPECIFIED
 * unconfirmed, anything else unavailable) and adds " · in use" only when ACTIVE
 * and Month or Rolling is at 100% or more; Ultra-fast is shown only while
 * `active` with a future `windowEndTime`. The unofficial internal routes can
 * change without notice: a changed shape throws.
 */
export function mapFireworksNexus(usage: unknown, ultrafast: unknown, now = Date.now()): ProviderLimits {
	const body = fireworksObject(usage, "nexusPlanUsage response");
	const monthly = fireworksObject(body.monthly, "monthly usage");
	const windows = [fireworksWindow("Month", fireworksPercent(monthly.usedPercent, "monthly.usedPercent"), fireworksTime(monthly.endTime, "monthly.endTime"), now)];
	if (body.rollingWindow !== null && body.rollingWindow !== undefined) {
		const rolling = fireworksObject(body.rollingWindow, "rollingWindow");
		const end = rolling.endTime === undefined || rolling.endTime === null ? undefined : fireworksTime(rolling.endTime, "rollingWindow.endTime");
		windows.push(fireworksWindow("Rolling", fireworksPercent(rolling.usedPercent, "rollingWindow.usedPercent"), end, now));
	}
	if (typeof body.overageStatus !== "string") fireworksUnavailable("overageStatus is not a string");
	const status = body.overageStatus;
	const overageLabel: Record<string, string> = { OVERAGE_STATUS_ACTIVE: "allowed", OVERAGE_STATUS_DISABLED: "off", OVERAGE_STATUS_UNSPECIFIED: "unconfirmed" };
	const overage = !Object.hasOwn(overageLabel, status)
		? "unavailable"
		: `${overageLabel[status]}${status === "OVERAGE_STATUS_ACTIVE" && windows.some((window) => window.usedPercent >= 100) ? " · in use" : ""}`;

	const fast = fireworksObject(ultrafast, "nexusUltrafastStatus response");
	if (typeof fast.active !== "boolean" || typeof fast.featureAvailable !== "boolean") fireworksUnavailable("Ultra-fast active/featureAvailable are not booleans");
	const money: MoneyLine[] = [{ label: "Overage", text: overage }];
	if (fast.active) {
		const end = fast.featureAvailable && typeof fast.windowEndTime === "string" && RFC3339.test(fast.windowEndTime) ? Date.parse(fast.windowEndTime) : NaN;
		money.push({ label: "Ultra-fast", text: Number.isFinite(end) && end > now ? `on · until ${new Date(end).toISOString().slice(0, 16).replace("T", " ")} UTC` : "unavailable" });
	}
	money.push({ label: "Source", text: FIREWORKS_SOURCE });
	return { windows, money };
}

/**
 * Fireworks plan meter from five read-only GETs to https://api.fireworks.ai,
 * authenticated with the registry's Fireworks key (memory only, never logged).
 * Every read must be an exact HTTP 200 with the expected shape; a failure is
 * the error, never a fallback or estimate.
 */
export async function refreshQuota(ctx: Pick<ExtensionContext, "modelRegistry">, signal?: AbortSignal): Promise<ProviderLimits> {
	const apiKey = (await ctx.modelRegistry.getProviderAuth("fireworks"))?.auth?.apiKey;
	if (!apiKey) throw new MissingUsageCredentialsError("fireworks");
	const { signal: bounded, cleanup } = withTimeout(signal);
	try {
		const get = async (route: string, path: string): Promise<Response> => {
			const res = await fetch(`${FIREWORKS_API}${path}`, {
				method: "GET",
				headers: { Authorization: `Bearer ${apiKey}`, Accept: "application/json" },
				redirect: "error",
				signal: bounded,
			});
			if (!res.ok) throw createUsageHttpError(res);
			if (res.status !== 200) fireworksUnavailable(`${route} returned HTTP ${res.status}`);
			return res;
		};
		const getBody = async (route: string, path: string): Promise<unknown> => {
			const text = await (await get(route, path)).text();
			if (text.length > FIREWORKS_BODY_LIMIT) fireworksUnavailable(`${route} response too large`);
			try { return JSON.parse(text); } catch { return fireworksUnavailable(`${route} is not JSON`); }
		};
		const identity = await get("verifyApiKey", "/verifyApiKey");
		const account = identity.headers.get("x-fireworks-account-id");
		const email = identity.headers.get("x-fireworks-developer-email");
		await identity.body?.cancel();
		if (!account || !FIREWORKS_ID.test(account) || !email) fireworksUnavailable("verifyApiKey did not name the account and developer email");
		const root = `/v1/accounts/${account}`;
		const filter = encodeURIComponent(`email="${email}"`);
		const [plans, users, ultrafast] = await Promise.all([
			getBody("nexusPlans", `${root}/nexusPlans`),
			getBody("users", `${root}/users?filter=${filter}&pageSize=2`),
			getBody("nexusUltrafastStatus", `${root}/nexusUltrafastStatus`),
		]);
		fireworksActivePlan(plans);
		const usage = await getBody("nexusPlanUsage", `${root}/users/${fireworksUserId(users, account)}/nexusPlanUsage`);
		return mapFireworksNexus(usage, ultrafast);
	} finally {
		cleanup();
	}
}
