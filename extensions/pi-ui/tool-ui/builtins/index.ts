import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { createBashRenderer } from "./bash";
import { createCodemodeRenderer } from "./codemode";
import { createEditRenderer } from "./edit";
import { createReadRenderer } from "./read";
import { createWriteRenderer } from "./write";
import { createQuietRenderer, type QuietModeController, type ToolRenderer } from "../quiet";

/** Opt-in quiet rows wrap every renderer this resolver can see; see ../quiet.ts. */
export type ToolRendererOptions = { quiet?: QuietModeController };

/**
 * Install one load-time resolver that draws Pi's own read, bash, edit, write,
 * and codemode calls with the pi-ui cards. Pi keeps the tool definitions
 * (execution, schemas, prompt metadata); this only chooses their renderers.
 *
 * With a quiet-mode controller, every renderer this resolver resolves (its own
 * five cards and any tool renderer it inherits through `next()`) is wrapped by
 * the quiet layer, which draws the unchanged renderer whenever the mode is off.
 * A tool resolved by an earlier extension resolver stays that extension's card.
 */
export function registerBuiltinToolRenderers(pi: ExtensionAPI, options: ToolRendererOptions = {}): void {
  const renderers = new Map<string, ToolRenderer>([
    ["read", createReadRenderer()],
    ["bash", createBashRenderer()],
    ["edit", createEditRenderer()],
    ["write", createWriteRenderer()],
    ["codemode", createCodemodeRenderer()],
  ]);
  const quiet = options.quiet;
  // The resolver's own signature covers any tool's slots; Pi's typed union narrows each
  // slot to the codemode arguments, so the permissive shape is cast at this one seam.
  const resolve = (toolName: string, next: () => ToolRenderer | undefined): ToolRenderer | undefined => {
    const resolved = renderers.get(toolName) ?? next();
    if (!resolved) return undefined;
    return quiet ? createQuietRenderer(toolName, resolved, quiet) : resolved;
  };
  pi.registerToolRenderer(resolve as never);
}

export { createBashRenderer } from "./bash";
export { createCodemodeRenderer } from "./codemode";
export { createEditRenderer } from "./edit";
export { createReadRenderer } from "./read";
export { createWriteRenderer } from "./write";
