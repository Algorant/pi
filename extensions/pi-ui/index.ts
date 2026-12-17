import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { registerClearScreen } from "./clear-screen";
import { registerCodemodeTempCleanup } from "./codemode-temp";
import { registerPastedImages } from "./pasted-images";
import { registerImagePolicy } from "./image-policy";
import { registerStartupHeader } from "./startup-header";
import { registerLimits } from "./limits";
import { registerPowerbar } from "./powerbar";
import { registerQuietMode } from "./quiet-mode";
import { registerToolUi } from "./tool-ui";
import { registerUserMessageUi } from "./user-message";
import { registerWorkingMessage } from "./working-message";
import { clearWidgetLayoutForReload } from "./widget-layout";

/**
 * Personal UI polish and bounded image intake.
 *
 * Themes remain first-class Pi resources under ~/.pi/agent/themes. This extension
 * owns small interactive/UI behaviors: the custom startup header, pasted-image
 * path attachment helper, custom user-message rails, a fixed native working
 * message, Ctrl+L clear-screen behavior, the powerbar, and the namespaced
 * tool-call UI subsystem.
 */
export default function piUi(pi: ExtensionAPI) {
	registerCodemodeTempCleanup(pi);
  // Reset the process-global layout registry before a reload or session
  // replacement can install a new runtime. Individual widgets still own their
  // own cleanup; this clears only the shared registry and slot guards.
  pi.on("session_shutdown", async () => clearWidgetLayoutForReload());
  registerStartupHeader(pi);
  registerPastedImages(pi);
  registerImagePolicy(pi);
  registerClearScreen(pi);
  // Quiet mode is a session-only, opt-in layer over the tool rows; it owns its command
  // and passes its controller to the tool UI so rows redraw when it toggles, and to the
  // user rails so a quiet message loses its inner padding.
  const quiet = registerQuietMode(pi);
  registerUserMessageUi(pi, { quiet });
  registerToolUi(pi, { quiet });
  registerPowerbar(pi);
  registerLimits(pi);
  registerWorkingMessage(pi);
}
