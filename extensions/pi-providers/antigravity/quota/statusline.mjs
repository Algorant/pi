import { LIMITS_LABEL, LIMITS_NAMESPACE } from "../identity.ts";
import { AntigravityQuotaInputError, parseAntigravityStatusLinePayload } from "./parse.ts";
const MAX_INPUT_BYTES = 64 * 1024;

async function readInput() {
	const chunks = [];
	let size = 0;
	for await (const chunk of process.stdin) {
		const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
		size += bytes.length;
		if (size > MAX_INPUT_BYTES) throw new AntigravityQuotaInputError();
		chunks.push(bytes);
	}
	return Buffer.concat(chunks).toString("utf8");
}

async function publishedLimitsApi() {
	// The generic quota service owns publication. Bun resolves the same public
	// SDK dependency for this subprocess as it does for agent/scripts/limits.
	return import("../../quota/quota-service.ts");
}

async function clearSnapshot() {
	const api = await publishedLimitsApi();
	await api.clearPublishedLimits(LIMITS_NAMESPACE);
}

async function main() {
	const args = process.argv.slice(2);
	const refresh = args.length === 1 && args[0] === "--refresh";
	if (args.length > 0 && !refresh) {
		if (args.length !== 1 || args[0] !== "--clear") throw new Error("Invalid AGY statusLine publisher arguments");
		await clearSnapshot();
		process.stdout.write("Cleared Antigravity CLI quota snapshot\n");
		return;
	}

	let observedAt, windows;
	try {
		const input = await readInput();
		observedAt = Date.now();
		windows = parseAntigravityStatusLinePayload(input, observedAt).windows;
	} catch {
		// A failed on-demand read must not erase the previous observation.
		if (!refresh) await clearSnapshot();
		process.stdout.write("AGY quota unavailable\n");
		return;
	}

	const api = await publishedLimitsApi();
	await api.publishLimits(LIMITS_NAMESPACE, LIMITS_LABEL, { windows }, observedAt, "gemini-");
	process.stdout.write(windows.map((window) => `${window.label} ${window.usedPercent.toFixed(2)}% used`).join(" · ") + "\n");
}

void main().catch(() => {
	// Never print parser errors or the private statusLine payload.
	process.stderr.write("AGY statusLine publisher failed\n");
	process.exitCode = 1;
});
