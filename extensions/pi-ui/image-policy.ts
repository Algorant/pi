import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { resizeImage } from "@earendil-works/pi-coding-agent";
import { hcProfileRequested } from "../pi-agency/subagents/profile.ts";
import { workerContextRequested } from "../pi-agency/workers/context.ts";
import { IMAGE_PROJECTION_EVENT, projectPayloadImages } from "../lib/image-payload.ts";

type ImageBlock = { type: "image"; data: string; mimeType: string; [key: string]: unknown };
type TextBlock = { type: "text"; text: string };
type Limits = { edge: number; imageBytes: number; totalBytes: number };
type Budget = { limits: Limits; admittedBytes: number; admitted: Map<string, number> };
const THUMBNAILS: Limits = { edge: 1024, imageBytes: 300 * 1024, totalBytes: 1024 * 1024 };
// Task-scoped children may inspect originals, but never have an unlimited image history.
const ANALYSIS: Limits = { edge: 4096, imageBytes: 4.5 * 1024 * 1024, totalBytes: 12 * 1024 * 1024 };
const omitted = (reason: string): TextBlock => ({ type: "text", text: `[Image omitted: ${reason}. Use a bounded analysis child with the original path; return text findings.]` });
const isImage = (block: any): block is ImageBlock => block?.type === "image";
const messageKey = (message: any): string => JSON.stringify([message.role, message.timestamp, message.toolCallId, message.customType]);

async function boundedImage(image: ImageBlock, limits: Limits): Promise<ImageBlock | TextBlock> {
  try {
    if (typeof image.data !== "string" || typeof image.mimeType !== "string") return omitted("invalid image block");
    const resized = await resizeImage(Buffer.from(image.data, "base64"), image.mimeType, {
      maxWidth: limits.edge, maxHeight: limits.edge, maxBytes: limits.imageBytes,
    });
    if (!resized || resized.data.length > limits.imageBytes || resized.width > limits.edge || resized.height > limits.edge) {
      return omitted("could not meet image size limits");
    }
    return { ...image, data: resized.data, mimeType: resized.mimeType,
      ...("note" in image ? { note: `Bounded image: ${resized.width}×${resized.height}; ${resized.data.length} base64 bytes.` } : {}) };
  } catch {
    // Native tool normalization can retain its original on resize failure. Never do that here.
    return omitted("image decoding or resizing failed");
  }
}

function admit(budget: Budget, image: ImageBlock): ImageBlock | TextBlock {
  if (budget.admittedBytes + image.data.length > budget.limits.totalBytes) {
    return omitted("this run's image budget is full");
  }
  budget.admittedBytes += image.data.length;
  budget.admitted.set(image.data, (budget.admitted.get(image.data) ?? 0) + 1);
  return image;
}

async function boundedBlocks(blocks: any[], budget: Budget): Promise<any[]> {
  const result = [];
  for (const block of blocks) {
    if (!isImage(block)) { result.push(block); continue; }
    const next = await boundedImage(block, budget.limits);
    result.push(isImage(next) ? admit(budget, next) : next);
  }
  return result;
}

// Structured tool output reaches codemode separately from content (notably native read).
// Preserve its other data while replacing any actual image objects, including MCP nesting.
async function boundedStructured(value: any, budget: Budget): Promise<any> {
  if (isImage(value)) {
    const next = await boundedImage(value, budget.limits);
    return isImage(next) ? admit(budget, next) : next;
  }
  if (Array.isArray(value)) {
    const result = [];
    for (const item of value) result.push(await boundedStructured(item, budget));
    return result;
  }
  if (value && typeof value === "object") {
    const result: Record<string, any> = {};
    for (const [key, item] of Object.entries(value)) result[key] = await boundedStructured(item, budget);
    return result;
  }
  return value;
}

export function registerImagePolicy(pi: ExtensionAPI): void {
  let activeRun = false;
  let priorImages = new Set<string>();
  let admitted = new Map<string, number>();
  let admittedBytes = 0;
  const limits = (): Limits => workerContextRequested() || hcProfileRequested() ? ANALYSIS : THUMBNAILS;
  const reset = () => { activeRun = false; priorImages.clear(); admitted.clear(); admittedBytes = 0; };
  const imageEntries = (branch: any[]): { key: string; images: ImageBlock[] }[] => branch.flatMap((entry: any) => {
    if (entry.type === "message" && Array.isArray(entry.message.content)) {
      const images = entry.message.content.filter(isImage);
      if (images.length) return [{ key: messageKey(entry.message), images }];
    }
    if (entry.type === "custom_message" && Array.isArray(entry.content)) {
      const images = entry.content.filter(isImage);
      if (images.length) return [{ key: messageKey({ role: "custom", timestamp: Date.parse(entry.timestamp), customType: entry.customType }), images }];
    }
    return [];
  });
  const beginRun = (ctx: ExtensionContext) => {
    if (activeRun) return; // queued inputs/steers and native retries remain in this run
    const branch = imageEntries(ctx.sessionManager.getBranch());
    priorImages = new Set(branch.map((entry) => entry.key));
    admitted = new Map();
    admittedBytes = 0;
    // At run start every branch image is prior-run; after a mid-run reload they are omitted once as completed-run images.
    // Native before_agent_start precedes persistence of the new user/custom message.
    activeRun = true;
  };
  pi.on("session_start", (_event, ctx) => {
    reset();
    pi.events.emit(IMAGE_PROJECTION_EVENT, { sessionId: ctx.sessionManager.getSessionId(),
      project: (payload: unknown) => projectPayloadImages(payload, activeRun ? admitted : new Map()),
    });
  });
  pi.on("session_shutdown", reset);
  pi.on("agent_settled", reset);
  pi.on("before_agent_start", (_event, ctx) => {
    beginRun(ctx);
  });
  pi.on("input", async (event, ctx) => {
    if (!event.images?.length) return { action: "continue" };
    beginRun(ctx);
    const budget: Budget = { limits: limits(), admittedBytes, admitted };
    const blocks = await boundedBlocks(event.images, budget);
    admittedBytes = budget.admittedBytes;
    return {
      action: "transform", text: [event.text, ...blocks.filter((block) => block.type === "text").map((block) => block.text)].join("\n"),
      images: blocks.filter(isImage),
    };
  });
  pi.on("tool_result", async (event, ctx) => {
    beginRun(ctx);
    const budget: Budget = { limits: limits(), admittedBytes, admitted };
    const content = await boundedBlocks(event.content, budget);
    const structuredContent = event.structuredContent !== undefined ? await boundedStructured(event.structuredContent, budget) : undefined;
    admittedBytes = budget.admittedBytes;
    return {
      content,
      ...(structuredContent !== undefined ? { structuredContent } : {}),
    };
  });
  pi.on("context", async (event, ctx) => {
    try {
      const messages = event.messages.map((message: any) => ({ ...message,
        ...(Array.isArray(message.content) ? { content: [...message.content] } : {}),
      }));
      // Once an image has been sent it stays as sent; only completed-run images become omissions.
      for (const message of messages) {
        if (!Array.isArray(message.content)) continue;
        if (!activeRun || priorImages.has(messageKey(message))) {
          for (let b = 0; b < message.content.length; b++) {
            if (isImage(message.content[b])) message.content[b] = omitted("image belongs to a completed run");
          }
        }
      }
      admitted = new Map();
      for (const message of messages) for (const block of Array.isArray(message.content) ? message.content : []) {
        if (isImage(block)) admitted.set(block.data, (admitted.get(block.data) ?? 0) + 1);
      }
      return { messages };
    } catch {
      admitted.clear();
      // Pi catches hook exceptions and continues: explicitly cancel, and supply image-free context.
      ctx.abort();
      return { messages: event.messages.map((message: any) => ({ ...message,
        ...(Array.isArray(message.content) ? { content: message.content.map((block: any) => isImage(block) ? omitted("image policy failed") : block) } : {}),
      })) };
    }
  });
}
