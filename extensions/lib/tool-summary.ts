/**
 * Antigravity (agy) adds a `toolSummary` string to every tool call it makes. Strict tools
 * (`additionalProperties: false`) reject it as an unknown field, in nested codemode calls and
 * top-level calls alike, so each strict tool drops it here before schema validation.
 */
export function dropToolSummary<T>(args: T): T {
  if (!args || typeof args !== "object" || Array.isArray(args) || !("toolSummary" in args)) return args;
  const { toolSummary: _toolSummary, ...rest } = args as Record<string, unknown>;
  return rest as T;
}
