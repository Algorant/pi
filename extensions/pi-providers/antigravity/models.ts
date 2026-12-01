import type { ProviderModelConfig } from "@earendil-works/pi-coding-agent";
import { runAgy } from "./agy.ts";
import { GEMINI_FAMILIES } from "./identity.ts";

const CONTEXT_WINDOW = 1_048_576;
const MAX_OUTPUT_TOKENS = 65_536;
const LIST_TIMEOUT_MS = 60_000;
const EFFORT_ORDER = ["low", "medium", "high", "xhigh"];

type Family = {
	id: string;
	name: string;
	/** agy effort values this family advertises; Orchestrator entries have none. */
	efforts: string[];
};

function modelConfig(family: Family): ProviderModelConfig {
	const supported = new Set(family.efforts);
	const level = (value: string) => (supported.has(value) ? value : null);
	return {
		id: family.id,
		name: family.name,
		reasoning: family.efforts.length > 0,
		thinkingLevelMap: { off: null, minimal: null, low: level("low"), medium: level("medium"), high: level("high"), xhigh: level("xhigh"), max: null },
		input: ["text", "image"],
		contextWindow: CONTEXT_WINDOW,
		maxTokens: MAX_OUTPUT_TOKENS,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	};
}

/** Collapse agy's per-effort model ids into one family model with thinking levels. */
export function familiesFromAgyModels(lines: readonly string[]): Family[] {
	const efforts = new Map<string, Set<string>>();
	const names = new Map<string, string>();
	const orchestrators: Family[] = [];
	for (const line of lines) {
		const [id, name] = line.split("\t");
		if (!id || !name) continue;
		if (id.startsWith("gemini-pro-orchestrator")) {
			orchestrators.push({ id, name: name.trim(), efforts: [] });
			continue;
		}
		const family = GEMINI_FAMILIES.find((candidate) => id.startsWith(`${candidate}-`));
		if (!family) continue;
		names.set(family, name.replace(/\s*\([^)]*\)\s*$/, "").trim());
		const levels = efforts.get(family) ?? new Set<string>();
		levels.add(id.slice(family.length + 1));
		efforts.set(family, levels);
	}
	const families: Family[] = [];
	for (const family of GEMINI_FAMILIES) {
		const advertised = efforts.get(family);
		if (!advertised) continue;
		families.push({ id: family, name: names.get(family) ?? family, efforts: EFFORT_ORDER.filter((value) => advertised.has(value)) });
	}
	return [...families, ...orchestrators];
}

/** The last list agy returned in this Pi process; nothing is bundled or persisted. */
let current: ProviderModelConfig[] = [];
let lastError: string | undefined;

/**
 * The account's own model list from `agy models`. If agy cannot list them, the
 * provider keeps this process's last good list (empty at first start) and the
 * reason is kept for one notice.
 */
export async function discoverModels(signal?: AbortSignal): Promise<ProviderModelConfig[]> {
	let run: { code: number; stdout: string; stderr: string };
	try {
		run = await runAgy(["models"], LIST_TIMEOUT_MS);
	} catch (error) {
		run = { code: 1, stdout: "", stderr: error instanceof Error ? error.message : String(error) };
	}
	if (signal?.aborted) throw new Error("Antigravity model discovery cancelled");
	const families = run.code === 0 ? familiesFromAgyModels(run.stdout.split("\n")) : [];
	if (!families.length) {
		const detail = (run.stderr || run.stdout).trim().split("\n").pop()?.slice(0, 200) || `exit code ${run.code}`;
		lastError = `Antigravity models unavailable: \`agy models\` failed (${detail}). Sign in with \`agy\`, then run /model again.`;
		return current;
	}
	lastError = undefined;
	current = families.map(modelConfig);
	return current;
}

export function currentModels(): ProviderModelConfig[] {
	return current;
}

/** The pending discovery failure, returned once. */
export function takeDiscoveryError(): string | undefined {
	const error = lastError;
	lastError = undefined;
	return error;
}
