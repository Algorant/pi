import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { login, refreshToken, resolveApiKey } from "./agy.ts";
import { API_ID, PROVIDER_ID, PROVIDER_NAME } from "./identity.ts";
import { currentModels, discoverModels, takeDiscoveryError } from "./models.ts";
import { registerQuota } from "./quota/index.ts";
import { closeAntigravityHosts, createAntigravityStream } from "./stream.ts";

/**
 * Antigravity over the official `agy acp` server: Neon, Hydrogen, Carbon and the
 * Orchestrator variants in Pi's model picker, with Pi running every tool call.
 */
export default async function registerAntigravity(pi: ExtensionAPI): Promise<void> {
	const stream = createAntigravityStream(pi);
	let notify: ((message: string) => void) | undefined;
	// A failed discovery is reported once, whether it ends before or after the session starts.
	const reportDiscovery = () => {
		if (!notify) return;
		const error = takeDiscoveryError();
		if (error) notify(error);
	};
	const register = () => pi.registerProvider(PROVIDER_ID, {
		name: PROVIDER_NAME,
		baseUrl: "antigravity://agy-acp",
		api: API_ID,
		models: currentModels(),
		oauth: {
			name: PROVIDER_NAME,
			login,
			refreshToken,
			getApiKey: resolveApiKey,
		},
		refreshModels: async (context: { signal?: AbortSignal }) => discoverModels(context.signal),
		streamSimple: stream,
	});
	// Startup waits for agy's model list (about a second) so the models exist for
	// `--model`, `--list-models` and launch preflights. Offline starts skip it.
	if (process.env.PI_OFFLINE !== "1") await discoverModels();
	register();

	registerQuota(pi);
	pi.on("session_start", (_event, ctx) => {
		notify = (message) => ctx.ui.notify(message, "warning");
		reportDiscovery();
	});
	pi.on("session_shutdown", () => closeAntigravityHosts());
}
