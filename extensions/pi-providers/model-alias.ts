import type { ExtensionContext } from "@earendil-works/pi-coding-agent";

/** Pi-owned display/selection alias for one exact Fireworks router model. */
export const FIREWORKS_DEEPSEEK_ALIAS = "fireworks/deepseek-v4.1-flash-1214-uf";
export const FIREWORKS_DEEPSEEK_TARGET = "fireworks/accounts/fireworks/routers/deepseek-v4p1-flash-1214-ultrafast";

const ALIAS_ENTRIES = [[FIREWORKS_DEEPSEEK_ALIAS, FIREWORKS_DEEPSEEK_TARGET]] as const;
const ALIASES = new Map<string, string>(ALIAS_ENTRIES);
if (ALIASES.size !== ALIAS_ENTRIES.length || new Set(ALIAS_ENTRIES.map(([, target]) => target)).size !== ALIAS_ENTRIES.length) {
	throw new Error("Invalid Pi model alias mapping: aliases and targets must be unique.");
}

export type ModelIdentity = { provider: string; id: string };
type Registry = Pick<ExtensionContext["modelRegistry"], "find">;

function splitModel(value: string): ModelIdentity {
	const separator = value.indexOf("/");
	return { provider: value.slice(0, separator), id: value.slice(separator + 1) };
}

function exactModel(registry: Registry, value: string, where: string): ModelIdentity {
	const expected = splitModel(value);
	const found = registry.find(expected.provider, expected.id);
	if (!found) throw new Error(`${where}: model ${value} is missing from the Pi registry.`);
	if (found.provider !== expected.provider || found.id !== expected.id) {
		throw new Error(`${where}: registry identity collision for ${value}; found ${found.provider}/${found.id}.`);
	}
	return expected;
}

/** Resolve an explicitly requested Pi alias to its validated exact registry identity. */
export function resolveModelAlias(registry: Registry, requested: string, where: string): string {
	const target = ALIASES.get(requested);
	if (!target) return requested;
	const aliasIdentity = splitModel(requested);
	if (registry.find(aliasIdentity.provider, aliasIdentity.id)) {
		throw new Error(`${where}: alias ${requested} collides with a native Pi registry model; refusing alias resolution.`);
	}
	exactModel(registry, target, where);
	return target;
}

/** Validate the target on every footer refresh and return its alias only for the exact model. */
export function footerModelName(registry: Registry, model: ModelIdentity | undefined): string | undefined {
	if (!model) return undefined;
	for (const [alias, target] of ALIASES) {
		const identity = splitModel(target);
		if (model.provider !== identity.provider || model.id !== identity.id) continue;
		const aliasIdentity = splitModel(alias);
		if (registry.find(aliasIdentity.provider, aliasIdentity.id)) return undefined;
		try {
			exactModel(registry, target, "Powerbar");
		} catch {
			return undefined;
		}
		return alias;
	}
	return undefined;
}

/** The route itself identifies the DeepSeek family despite its nested Fireworks router path. */
export function aliasedModelCompany(model: string): string | undefined {
	return model === FIREWORKS_DEEPSEEK_ALIAS || model === FIREWORKS_DEEPSEEK_TARGET ? "deepseek" : undefined;
}
