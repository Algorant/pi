/**
 * The failed-tool-call record (tool-failures.ts).
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { registerToolFailures } from "../lib/tool-failures.ts";
import { globalFailureSink } from "./tool-failures.ts";

export default function piAgency(pi: ExtensionAPI): void {
  registerToolFailures(pi, globalFailureSink);
}
