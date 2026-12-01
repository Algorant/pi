/** Shared identity for the Antigravity provider: one place for every name it uses. */

/** Pi provider id, used for the provider, its limits row and its auth entry. */
export const PROVIDER_ID = "google-antigravity";
export const PROVIDER_NAME = "Google Antigravity";
/** Shared-limits namespace and label for the Antigravity quota row. */
export const LIMITS_NAMESPACE = PROVIDER_ID;
export const LIMITS_LABEL = PROVIDER_NAME;
/** ACP API id registered with Pi for this provider's stream function. */
export const API_ID = "antigravity-acp";
/** Tool-prefix agy adds to every tool from an MCP server it was given. */
export const MCP_SERVER_NAME = "pi";
export const MCP_TOOL_PREFIX = `mcp_${MCP_SERVER_NAME}_`;

/** The name of the agy agent definition that disables agy's own tools. */
export const AGENT_NAME = "pi-tools";

/** Gemini pool families exposed in Pi's model picker; the Claude/GPT pool is not. */
export const GEMINI_FAMILIES = ["gemini-4-neon", "gemini-4-hydrogen", "gemini-4-carbon"] as const;

/** agy effort values, in Pi thinking-level order. */
export const THINKING_LEVELS = ["low", "medium", "high", "xhigh"] as const;
export type AgyEffort = (typeof THINKING_LEVELS)[number];

/** System prompt sent to agy on top of its own agent prompt. */
export const SYSTEM_APPENDIX = "You are answering inside the Pi coding agent. Every tool call is executed by Pi.";
