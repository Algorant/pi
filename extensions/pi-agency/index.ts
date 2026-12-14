import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { registerNstarHistory } from "./nstar-history.ts";
import { registerNstar } from "./nstar.ts";
import { registerOrchestratorModel } from "./model-roles-session.ts";
import { registerExplicitModelFlag } from "./launch-model.ts";
import { registerDelegation } from "./delegation.ts";
import registerNoSleep from "./conduct.ts";
import { registerTaskMove } from "./task-move.ts";
import { registerToolFailures } from "./tool-failures.ts";

/**
 * pi-agency's own registrations: shared model and usage policy. Native HC
 * integration (inbox, helper profiles, Workers, idle compaction) is registered
 * by pi-herdr, which reuses this extension's shared modules.
 */
export default function piAgency(pi: ExtensionAPI): void {
  registerExplicitModelFlag(pi);
  registerNstar(pi);
  registerNstarHistory(pi);
  registerOrchestratorModel(pi);
  registerDelegation(pi);
  registerNoSleep(pi);
  registerTaskMove(pi);
  registerToolFailures(pi);
}
