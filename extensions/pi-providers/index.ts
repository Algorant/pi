import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import registerAnthropic from "./anthropic/index.ts";
import registerOpenAI from "./openai/index.ts";
import registerAntigravity from "./antigravity/index.ts";
import { registerRequestMetrics } from "./request-metrics.ts";
import { registerCacheRewriteWarning } from "./cache-rewrite-warning.ts";
import { observeImageProjection } from "./image-projection.ts";

export default async function piProviders(pi: ExtensionAPI): Promise<void> {
  const projectImages = observeImageProjection(pi);
  registerAnthropic(pi);
  registerOpenAI(pi, projectImages);
  await registerAntigravity(pi);
  pi.on("before_provider_request", (event, ctx) => projectImages(event.payload, ctx));
  // Observe the payload after both owned provider transformations.
  registerRequestMetrics(pi);
  registerCacheRewriteWarning(pi);
}

export * from "./quota/index.ts";
