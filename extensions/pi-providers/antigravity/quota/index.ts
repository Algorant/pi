import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { LIMITS_LABEL, LIMITS_NAMESPACE } from "../identity.ts";
import { PUBLISHED_LIMITS_EVENT, readPublishedLimits, registerPublishedLimitsRefresher, type PublishedLimits } from "../../quota/quota-service.ts";
import { refreshQuota } from "./refresh.ts";

const MIN_TURN_INTERVAL_MS = 60_000;
let lastPublishAt = 0;

/**
 * Quota comes from agy's own status line, the same one its CLI shows: Pi asks an
 * idle agy session for it and never reads a Google credential or calls Google.
 */
export function registerQuota(pi: ExtensionAPI): void {
	registerPublishedLimitsRefresher(pi.events, LIMITS_NAMESPACE, refreshQuota);
}

/** A completed turn asks agy for fresh quota in the background, at most once a minute. */
export function publishQuotaAfterTurn(pi: ExtensionAPI): void {
	const now = Date.now();
	if (now - lastPublishAt < MIN_TURN_INTERVAL_MS) return;
	lastPublishAt = now;
	const previous = readPublishedLimits().find((entry) => entry.namespace === LIMITS_NAMESPACE);
	void refreshQuota(previous ?? stubObservation(), new AbortController().signal)
		.then(() => pi.events.emit(PUBLISHED_LIMITS_EVENT))
		.catch(() => undefined);
}

/** A namespace without a reading yet: the refresher publishes a first sample. */
function stubObservation(): PublishedLimits {
	return { namespace: LIMITS_NAMESPACE, label: LIMITS_LABEL, data: { windows: [] }, fetchedAt: 0 };
}
