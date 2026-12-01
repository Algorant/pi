import type { ProviderLimits } from "../../quota/quota-service.ts";

const MAX_INPUT_BYTES = 64 * 1024;
const VALID_AGENT_STATES = new Set(["idle", "working", "tool_use", "reviewing", "authenticating", "initializing", "error"]);
const GEMINI_WINDOWS = new Map([["gemini-5h", "5h"], ["gemini-weekly", "Week"]]);

export class AntigravityQuotaInputError extends Error {
	constructor() {
		super("Antigravity statusLine sample rejected");
		this.name = "AntigravityQuotaInputError";
	}
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseResetTime(value: unknown): string | undefined {
	if (typeof value === "string"
		&& value.length <= 64
		&& /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/.test(value)) {
		const parsed = Date.parse(value);
		if (Number.isFinite(parsed)) return new Date(parsed).toISOString();
	}
	return undefined;
}

function getResetAt(bucket: Record<string, unknown>, observedAt: number): string | undefined {
	const resetTime = parseResetTime(bucket.reset_time);
	if (resetTime) return resetTime;
	if (typeof bucket.reset_in_seconds === "number"
		&& Number.isFinite(bucket.reset_in_seconds)
		&& bucket.reset_in_seconds >= 0
		&& bucket.reset_in_seconds <= 31_536_000) {
		return new Date(observedAt + bucket.reset_in_seconds * 1000).toISOString();
	}
	return undefined;
}

/**
 * Parse only the documented statusLine quota bucket data. The full input can
 * contain credentials-adjacent and private session fields; it is never returned,
 * logged, cached, or included in errors. The CLI schema has no documented
 * upstream sample timestamp, so `observedAt` is the honest capture time.
 */
export function parseAntigravityStatusLinePayload(input: string, observedAt = Date.now()): ProviderLimits {
	if (Buffer.byteLength(input, "utf8") > MAX_INPUT_BYTES || !Number.isFinite(observedAt) || observedAt < 0) {
		throw new AntigravityQuotaInputError();
	}

	let payload: unknown;
	try {
		payload = JSON.parse(input);
	} catch {
		throw new AntigravityQuotaInputError();
	}
	if (!isRecord(payload)
		|| payload.product !== "antigravity"
		|| typeof payload.agent_state !== "string"
		|| !VALID_AGENT_STATES.has(payload.agent_state)
		|| payload.agent_state === "authenticating"
		|| payload.agent_state === "error"
		|| !isRecord(payload.quota)) {
		throw new AntigravityQuotaInputError();
	}

	const windows: ProviderLimits["windows"] = [];
	for (const [id, candidate] of Object.entries(payload.quota)) {
		// The meter contract's 5h/Week labels also drive normal footer order and abbreviations.
		const label = GEMINI_WINDOWS.get(id);
		if (label === undefined || !isRecord(candidate)) continue;
		if (candidate.disabled === true) continue;
		// `remaining_amount` has no documented denominator or unit here. Do not
		// convert or publish it as a percentage; it is explicitly unsupported.
		if (typeof candidate.remaining_fraction !== "number"
			|| !Number.isFinite(candidate.remaining_fraction)
			|| candidate.remaining_fraction < 0
			|| candidate.remaining_fraction > 1) continue;

		const resetAt = getResetAt(candidate, observedAt);
		if (resetAt && Date.parse(resetAt) <= observedAt) continue;
		const window: ProviderLimits["windows"][number] = {
			label,
			usedPercent: Math.round((1 - candidate.remaining_fraction) * 10_000) / 100,
		};
		if (resetAt) {
			window.resetAt = resetAt;
			window.resetDescription = `at ${resetAt}`;
		}
		windows.push(window);
	}

	if (windows.length === 0) throw new AntigravityQuotaInputError();
	return { windows };
}
