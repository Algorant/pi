import { spawn } from "node:child_process";
import type { ProviderModelConfig } from "@earendil-works/pi-coding-agent";

const GEMINI_FAMILIES = ["gemini-4-neon", "gemini-4-hydrogen", "gemini-4-carbon"] as const;
const EFFORT_ORDER = ["low", "medium", "high", "xhigh"] as const;
const LIST_TIMEOUT_MS = 5_000;
const CONTEXT_WINDOW = 1_048_576;
const MAX_OUTPUT_TOKENS = 65_536;

export function familiesFromAgyModels(output: string): ProviderModelConfig[] {
	const listed = new Map<string, { name: string; efforts: Set<string> }>();
	for (const line of output.split("\n")) {
		const [id, rawName] = line.trim().split("\t");
		if (!id || !rawName) continue;
		const family = GEMINI_FAMILIES.find((candidate) => id.startsWith(`${candidate}-`));
		if (!family) continue;
		const name = rawName.replace(/\s*\([^)]*\)\s*$/, "").trim();
		const entry = listed.get(family) ?? { name, efforts: new Set<string>() };
		entry.efforts.add(id.slice(family.length + 1).toLowerCase());
		listed.set(family, entry);
	}
	return GEMINI_FAMILIES.flatMap((id) => {
		const entry = listed.get(id);
		if (!entry) return [];
		const supported = new Set(EFFORT_ORDER.filter((effort) => entry.efforts.has(effort)));
		const level = (effort: (typeof EFFORT_ORDER)[number]) => supported.has(effort) ? effort : null;
		return [{
			id,
			name: entry.name,
			reasoning: supported.size > 0,
			thinkingLevelMap: { off: null, minimal: null, low: level("low"), medium: level("medium"), high: level("high"), xhigh: level("xhigh"), max: null },
			input: ["text", "image"],
			contextWindow: CONTEXT_WINDOW,
			maxTokens: MAX_OUTPUT_TOKENS,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		}];
	});
}

export async function discoverModels(): Promise<ProviderModelConfig[]> {
	return await new Promise((resolve, reject) => {
		const child = spawn("agy", ["models"], { cwd: process.env.HOME, stdio: ["ignore", "pipe", "pipe"] });
		let stdout = "";
		let stderr = "";
		let timedOut = false;
		const timer = setTimeout(() => { timedOut = true; child.kill("SIGKILL"); }, LIST_TIMEOUT_MS);
		child.stdout.setEncoding("utf8");
		child.stderr.setEncoding("utf8");
		child.stdout.on("data", (chunk: string) => { if (stdout.length < 1_000_000) stdout += chunk; });
		child.stderr.on("data", (chunk: string) => { if (stderr.length < 100_000) stderr += chunk; });
		child.once("error", (error) => { clearTimeout(timer); reject(new Error(`Antigravity model discovery failed: could not run \`agy models\` (${error.message}).`)); });
		child.once("close", (code) => {
			clearTimeout(timer);
			if (code !== 0) {
				const detail = timedOut ? `timed out after ${LIST_TIMEOUT_MS} ms` : stderr.trim().split("\n").pop()?.slice(0, 200) || `exit code ${code ?? 1}`;
				reject(new Error(`Antigravity model discovery failed: \`agy models\` returned ${detail}.`));
				return;
			}
			const models = familiesFromAgyModels(stdout);
			if (models.length === 0) reject(new Error("Antigravity model discovery failed: `agy models` listed no supported Gemini families."));
			else resolve(models);
		});
	});
}
