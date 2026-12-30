import { spawn } from "node:child_process";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { resizeImage } from "@earendil-works/pi-coding-agent";
import { constants } from "node:fs";
import { open } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { basename, join } from "node:path";

type ImageBlock = { type: "image"; data: string; mimeType: string; [key: string]: unknown };
type TextBlock = { type: "text"; text: string };
type Limits = { edge: number; imageBytes: number; totalBytes: number };
type Budget = { limits: Limits; admittedBytes: number; admitted: Map<string, number> };
const THUMBNAILS: Limits = { edge: 1024, imageBytes: 300 * 1024, totalBytes: 1024 * 1024 };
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

const PROVIDER_EDGE = 8000;
// Keep narrow page tiles short enough for the provider's vision downsampling.
const PAGE_TILE_HEIGHT = 1568;
const providerOmission = (reason: string): TextBlock => ({ type: "text", text: `[Image omitted: ${reason}.]` });

function magick(input: Buffer, args: string[]): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const child = spawn("magick", args, { stdio: ["pipe", "pipe", "ignore"] });
    const chunks: Buffer[] = [];
    child.stdout.on("data", (chunk) => chunks.push(chunk));
    child.stdout.on("error", reject);
    child.stdin.on("error", reject);
    child.on("error", reject);
    child.on("close", (code) => code === 0 ? resolve(Buffer.concat(chunks)) : reject(new Error("ImageMagick failed")));
    child.stdin.end(input);
  });
}

async function imageFrames(input: Buffer, mimeType: string, verify: boolean) {
  const metadata = await magick(input, ["identify", ...(verify ? ["-regard-warnings", "+ping"] : ["-ping"]), "-format", "%m %w %h\\n", "-"]);
  const frames = metadata.toString().trim().split("\n").map((line) => line.match(/^(PNG|JPEG|GIF|WEBP) (\d+) (\d+)$/));
  if (frames.some((frame) => !frame || !Number(frame[2]) || !Number(frame[3]) ||
      mimeType !== `image/${frame[1].toLowerCase()}`)) {
    return undefined;
  }
  return frames;
}

const withinProviderEdge = (frame: RegExpMatchArray | null): boolean =>
  Number(frame![2]) <= PROVIDER_EDGE && Number(frame![3]) <= PROVIDER_EDGE;

async function providerSized(image: ImageBlock, verify = false): Promise<(ImageBlock | TextBlock)[]> {
  try {
    const input = Buffer.from(image.data, "base64");
    const frames = await imageFrames(input, image.mimeType, verify);
    if (!frames) return [providerOmission("unsupported or unreadable picture")];
    if (frames.every(withinProviderEdge)) return [image];
    if (frames.length !== 1) return [providerOmission("oversize animated picture cannot be sent")];

    const [, , w, h] = frames[0]!;
    const width = Number(w), height = Number(h);
    const transform = async (args: string[]): Promise<ImageBlock> => {
      const png = await magick(input, ["-", "+repage", ...args, "png:-"]);
      if (png.length < 24 || png.toString("ascii", 12, 16) !== "IHDR" ||
          png.readUInt32BE(16) > PROVIDER_EDGE || png.readUInt32BE(20) > PROVIDER_EDGE) {
        throw new Error("Invalid output dimensions");
      }
      return { ...image, data: png.toString("base64"), mimeType: "image/png" };
    };
    if (height > PROVIDER_EDGE && width <= PROVIDER_EDGE && height > width) {
      const tiles: ImageBlock[] = [];
      const tileHeight = Math.max(PAGE_TILE_HEIGHT, width);
      for (let y = 0; y < height; y += tileHeight) {
        tiles.push(await transform(["-crop", `${width}x${Math.min(tileHeight, height - y)}+0+${y}`, "+repage"]));
      }
      return tiles;
    }
    return [await transform(["-resize", `${PROVIDER_EDGE}x${PROVIDER_EDGE}>`])];
  } catch {
    return [providerOmission("could not prepare picture within the 8000 px limit")];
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

const ATTACHED = "[pasted image attached]";
const CLIPBOARD_NAME = /^pi-clipboard-[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}\.(png|jpe?g|gif|webp)$/i;
const TERN_NAME = /^[\da-f]{16}\.png$/;
const PATH_TOKEN = /(?<=^|\s)@?(?:"(\/[^"\r\n]+)"|'(\/[^'\r\n]+)'|(\/[^\s"'`<>()\[\]{}]+))(?=$|\s)/g;
// Keep fenced and inline Markdown code literal, including longer backtick delimiters.
const CODE = /^ {0,3}((`|~)\2{2,})[^`\n]*$[\s\S]*?(?:\n {0,3}\1\2*[ \t]*$|(?![\s\S]))|(?<!`)(`+)(?!`)(?:[^\n]|\n(?![ \t]*\n))*?(?<!`)\3(?!`)/gm;

function pasteTokens(text: string) {
  const code = [...text.matchAll(CODE)];
  return [...text.matchAll(PATH_TOKEN)].flatMap((match) => {
    const start = match.index!;
    const path = match[1] ?? match[2] ?? match[3]!;
    if (code.some((range) => start >= range.index! && start < range.index! + range[0].length)) return [];
    return [{ path, start, end: start + match[0].length }];
  });
}

/** Render only sent path/marker pairs; the stored text retains the original path. */
export function displayAttachedImages(text: string): string {
  for (const { path, start, end } of pasteTokens(text).reverse()) {
    if (!(CLIPBOARD_NAME.test(basename(path)) || TERN_NAME.test(basename(path))) ||
        !text.startsWith(" " + ATTACHED, end)) continue;
    text = text.slice(0, start) + text.slice(end + 1);
  }
  return text;
}

function pasteMime(path: string): string | undefined {
  const name = basename(path);
  const clipboard = name.match(CLIPBOARD_NAME);
  if (clipboard && path === join(tmpdir(), name)) {
    return "image/" + clipboard[1]!.toLowerCase().replace(/^jpg$/, "jpeg");
  }
  return cachedPngMime(path);
}

function cachedPngMime(path: string): string | undefined {
  const name = basename(path);
  const cache = process.env.XDG_CACHE_HOME || join(homedir(), ".cache");
  if (TERN_NAME.test(name) && path === join(cache, "tern", "pastes", name)) return "image/png";
}

async function readPaste(path: string, mimeType: string): Promise<ImageBlock> {
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = await file.stat();
    if (!info.isFile() || !info.size) throw new Error("invalid paste file");
    const bytes = Buffer.alloc(info.size);
    const { bytesRead } = await file.read(bytes, 0, bytes.length, 0);
    if (bytesRead !== bytes.length) throw new Error("incomplete paste file");
    return { type: "image", data: bytes.toString("base64"), mimeType };
  } finally {
    await file.close();
  }
}

async function collectPastes(
  tokens: ReturnType<typeof pasteTokens>,
  images: ImageBlock[],
  mimeForPath: (path: string) => string | undefined,
  validate?: (image: ImageBlock) => Promise<void>,
) {
  const indices = new Map(images.map((image, index) => [image.data, index]));
  const paths = new Map<string, number>();
  const errors: string[] = [];
  for (const { path } of tokens) {
    const mime = mimeForPath(path);
    if (!mime || paths.has(path)) continue;
    paths.set(path, -1);
    try {
      const image = await readPaste(path, mime);
      if (validate) await validate(image);
      const existing = indices.get(image.data);
      if (existing !== undefined) paths.set(path, existing);
      else {
        paths.set(path, images.length);
        indices.set(image.data, images.length);
        images.push(image);
      }
    } catch {
      errors.push(`[Image omitted: could not prepare ${path}.]`);
    }
  }
  return { paths, errors };
}

function finishPastes(
  text: string,
  tokens: ReturnType<typeof pasteTokens>,
  paths: Map<string, number>,
  errors: string[],
  blocks: (ImageBlock | TextBlock)[],
) {
  for (const { path, end } of tokens.reverse()) {
    const index = paths.get(path);
    if (index !== undefined && isImage(blocks[index])) text = text.slice(0, end) + " " + ATTACHED + text.slice(end);
  }
  return {
    text: [text, ...errors, ...blocks.flatMap((block) => isImage(block) ? [] : [block.text])].join("\n"),
    images: blocks.filter(isImage),
  };
}

/** Explicit entry point for trusted user text. Returns validated cached PNG originals for context projection. */
export async function prepareCachedImages(text: string): Promise<{ text: string; images: ImageBlock[] }> {
  const tokens = pasteTokens(text);
  const images: ImageBlock[] = [];
  const { paths, errors } = await collectPastes(tokens, images, cachedPngMime, async (image) => {
    const frames = await imageFrames(Buffer.from(image.data, "base64"), image.mimeType, true);
    if (!frames || (frames.length !== 1 && !frames.every(withinProviderEdge))) throw new Error("invalid picture");
  });
  return finishPastes(text, tokens, paths, errors, images);
}

/** Omit completed-run pictures; keep current-run pictures within the profile’s image limits. */
export function registerImages(pi: ExtensionAPI, { shrink }: { shrink: boolean }): void {
  let activeRun = false;
  let priorImages = new Set<string>();
  let admitted = new Map<string, number>();
  let admittedBytes = 0;
  // Reuse validated paste projections within the run without storing tiles in session history.
  const pasteProjections = new Map<string, (ImageBlock | TextBlock)[]>();
  const reset = () => { activeRun = false; priorImages.clear(); admitted.clear(); pasteProjections.clear(); admittedBytes = 0; };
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
  pi.on("session_start", reset);
  pi.on("session_shutdown", reset);
  pi.on("agent_settled", reset);
  pi.on("before_agent_start", (_event, ctx) => {
    beginRun(ctx);
  });
  pi.on("input", async (event, ctx) => {
    const images: ImageBlock[] = (event.images ?? []).map((image) => ({ ...image }));
    const tokens = event.source === "extension" ? [] : pasteTokens(event.text);
    const { paths, errors } = await collectPastes(tokens, images, pasteMime, shrink ? undefined : async (image) => {
      if (pasteProjections.has(image.data)) return;
      const projection = await providerSized(image, true);
      if (!projection.some(isImage)) throw new Error("invalid picture");
      pasteProjections.set(image.data, projection);
    });
    if (!paths.size && (!shrink || !images.length)) return { action: "continue" };
    let blocks: (ImageBlock | TextBlock)[] = images;
    if (shrink && images.length) {
      beginRun(ctx);
      const budget: Budget = { limits: THUMBNAILS, admittedBytes, admitted };
      blocks = await boundedBlocks(images, budget);
      admittedBytes = budget.admittedBytes;
    }
    return { action: "transform", ...finishPastes(event.text, tokens, paths, errors, blocks) };
  });
  if (shrink) {
    pi.on("tool_result", async (event, ctx) => {
      beginRun(ctx);
      const budget: Budget = { limits: THUMBNAILS, admittedBytes, admitted };
      const content = await boundedBlocks(event.content, budget);
      const structuredContent = event.structuredContent !== undefined ? await boundedStructured(event.structuredContent, budget) : undefined;
      admittedBytes = budget.admittedBytes;
      return {
        content,
        ...(structuredContent !== undefined ? { structuredContent } : {}),
      };
    });
    pi.on("before_provider_request", (event, ctx) => {
      try {
        return projectPayloadImages(event.payload, activeRun ? admitted : new Map());
      } catch {
        ctx.abort();
        ctx.ui.notify("Image request guard failed; request cancelled.", "error");
        return {};
      }
    });
  }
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
            if (isImage(message.content[b])) message.content[b] = shrink
              ? omitted("image belongs to a completed run")
              : { type: "text", text: "[Picture from an earlier turn, not sent again. Open its file again if you need to see it.]" };
          }
        }
      }
      if (!shrink) {
        // Project only model context: codemode still receives its original structured image,
        // and the session log still holds the original tool result.
        for (const message of messages) {
          if (!Array.isArray(message.content) || !message.content.some(isImage)) continue;
          const content = [];
          for (const block of message.content) {
            if (isImage(block)) content.push(...(pasteProjections.get(block.data) ?? await providerSized(block)));
            else content.push(block);
          }
          message.content = content;
        }
        return { messages };
      }
      admitted = new Map();
      for (const message of messages) for (const block of Array.isArray(message.content) ? message.content : []) {
        if (isImage(block)) admitted.set(block.data, (admitted.get(block.data) ?? 0) + 1);
      }
      return { messages };
    } catch {
      if (!shrink) return { messages: event.messages.map((message: any) => ({ ...message,
        ...(Array.isArray(message.content) ? { content: message.content.map((block: any) => isImage(block)
          ? providerOmission("image preparation failed") : block) } : {}),
      })) };
      admitted.clear();
      // Pi catches hook exceptions and continues: explicitly cancel, and supply image-free context.
      ctx.abort();
      return { messages: event.messages.map((message: any) => ({ ...message,
        ...(Array.isArray(message.content) ? { content: message.content.map((block: any) => isImage(block) ? omitted("image policy failed") : block) } : {}),
      })) };
    }
  });
}

const TEXT = "[Image omitted: not admitted in the current run's image budget. Use a bounded analysis child with the original path.]";
const dataUrl = (url: unknown): string | undefined => typeof url === "string" && url.startsWith("data:image/") && url.includes(";base64,")
  ? url.slice(url.indexOf(";base64,") + 8) : undefined;

function payloadImage(value: any): { base64?: string; replacement: unknown } | undefined {
  if (value?.type === "image" && value.source?.type === "base64") return { base64: value.source.data, replacement: { type: "text", text: TEXT } };
  if (value?.type === "input_image") return { base64: dataUrl(value.image_url), replacement: { type: "input_text", text: TEXT } };
  if (value?.type === "image_url") return { base64: dataUrl(value.image_url?.url), replacement: { type: "text", text: TEXT } };
  if (value?.inlineData?.mimeType?.startsWith("image/")) return { base64: value.inlineData.data, replacement: { text: TEXT } };
  return undefined;
}

/** Recheck after provider-owned replay transforms, which can bypass native context. */
function projectPayloadImages(payload: unknown, admitted: ReadonlyMap<string, number>): any {
  const remaining = new Map(admitted);
  const walk = (value: any): any => {
    if (!value || typeof value !== "object") return value;
    const image = payloadImage(value);
    if (image) {
      const count = typeof image.base64 === "string" ? remaining.get(image.base64) ?? 0 : 0;
      if (!count) return image.replacement;
      remaining.set(image.base64!, count - 1);
      return value;
    }
    if (Array.isArray(value)) {
      const result = [...value];
      for (let i = result.length - 1; i >= 0; i--) result[i] = walk(result[i]);
      return result;
    }
    // Copy only plain data; SDK objects in the payload (e.g. Google's config.abortSignal) pass through by reference.
    const proto = Object.getPrototypeOf(value);
    if (proto !== Object.prototype && proto !== null) return value;
    return Object.fromEntries(Object.entries(value).reverse().map(([key, item]) => [key, walk(item)]).reverse());
  };
  return walk(payload);
}
