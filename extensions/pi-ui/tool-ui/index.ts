import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { registerBuiltinToolRenderers } from "./builtins";
import { registerToolTiming } from "./core/timing";
import type { QuietModeController } from "./quiet";

export type ToolUiOptions = { quiet?: QuietModeController };

/**
 * Register the official personal tool-call UI subsystem.
 *
 * Pi owns read, bash, edit, write, and codemode: execution, schemas, and prompt
 * metadata. This subsystem only installs a renderer resolver for them, during
 * extension load so reload scrollback rebuilds can see the custom renderers
 * before Pi emits session_start. It also records each top-level call's real
 * execution window into its result details for the cards' duration label.
 *
 * With `quiet`, the pi-ui extension passes its session-only `/quiet-mode`
 * controller: rows keep their unchanged cards while the mode is off.
 */
export function registerToolUi(pi: ExtensionAPI, options: ToolUiOptions = {}): void {
  registerBuiltinToolRenderers(pi, { quiet: options.quiet });
  registerToolTiming(pi);
}

export { registerBuiltinToolRenderers, type ToolRendererOptions } from "./builtins";
export { createBoxedToolRenderer, ToolBoxComponent } from "./core/card";
export * from "./core/text";
export { registerToolTiming } from "./core/timing";
export type * from "./core/types";
export { createQuietRenderer, QuietIndex, QuietModeController, isQuietTool, type QuietGroup, type QuietVerdict } from "./quiet";
