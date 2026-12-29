import { execFile, spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, readSync, renameSync, statSync, watch as watchFile, writeFileSync, type FSWatcher } from "node:fs";
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { join } from "node:path";
import { promisify } from "node:util";
import { collapseSystemMessages, getCurrentSystemPrompt, getCurrentTools, type ToolCall } from "@earendil-works/pi-ai";
import {
  createAssistantMessageEventStream,
  type AssistantMessage,
  type AssistantMessageEventStream,
  type Model,
  type SimpleStreamOptions,
  type TranscriptContext,
} from "@earendil-works/pi-ai/compat";
import { compact, getAgentDir, serializeConversation, type ExtensionAPI, type ProviderModelConfig } from "@earendil-works/pi-coding-agent";
import type { ProviderLimits } from "../shared.ts";

type Rpc = { jsonrpc: "2.0"; id?: number | string; method?: string; params?: any; result?: any; error?: any };
type Pending = { resolve(value: any): void; reject(error: Error): void };
type McpOutput = { content: Array<{ type: "text"; text: string } | { type: "image"; data: string; mimeType: string }>; isError?: boolean };
type ImageBlock = { type: "image"; mimeType: string; data: string };
type Parked = { name: string; args: Record<string, unknown>; callId?: string; resolve(output: McpOutput): void };
type Notice = { id: string; name: string; args: Record<string, unknown> };
type Managed = {
  child: ChildProcessWithoutNullStreams; sessionId: string; nextId: number; pending: Map<number, Pending>; buffer: string;
  closed: boolean; stream?: AssistantMessageEventStream; message?: AssistantMessage; promptCount: number;
  instructions: string; toolsKey: string; modelId: string; thoughtOptions: Set<string>; thoughtLevel?: string; bridge: PiBridge; parked: Parked[]; notices: Notice[]; awaiting: Map<string, Parked>;
  prompting?: Promise<any>; toolUseEmitted: boolean; refusalMessage?: string; notify: (message: string) => void;
  logPath: string; retryWatcher?: FSWatcher; contextUsed?: number;
};

const PROVIDER = "google-antigravity";
const API = "google-antigravity-acp";
const DEFAULT_COMPACTION_MODEL = "fireworks/accounts/fireworks/routers/deepseek-v4p1-flash-1214-ultrafast";
const MANAGED = new Map<string, Managed>();
// A toolUse stream settles while its async IIFE still awaits the shared prompt; later prompt completion/rejection must not touch it.
const SETTLED_STREAMS = new WeakSet<AssistantMessageEventStream>();
let activePiSession: string | undefined;
let getPiThinkingLevel: () => string = () => "high";
let activePiNotify: (message: string) => void = () => {};
const MAX_DESCRIPTION_BYTES = 4000;
const MCP_PROTOCOL_VERSION = "2025-03-26";
const TOKEN_HEADER = "x-pi-bridge-token";

function makeMessage(model: Model<any>): AssistantMessage {
  const message: AssistantMessage = { role: "assistant", content: [], api: model.api, provider: model.provider, model: model.id,
    ...(model.name ? { name: model.name } : {}),
    // Pi's AssistantMessage schema requires usage. Early toolUse/error messages retain this unmeasured zero placeholder.
    usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
    stopReason: "stop", timestamp: Date.now() };
  return message;
}

type PromptUsage = { input: number; output: number; cacheRead: number; cacheWrite: number; totalTokens: number; cost: AssistantMessage["usage"]["cost"] };
class InvalidPromptUsage extends Error {}
function promptUsage(result: any): PromptUsage {
  const usage = result?.usage;
  const counts = [usage?.inputTokens, usage?.outputTokens, usage?.cachedReadTokens, usage?.cachedWriteTokens, usage?.thoughtTokens, usage?.totalTokens];
  if (!counts.every((count) => typeof count === "number" && Number.isFinite(count) && count >= 0)) {
    throw new InvalidPromptUsage("agy ACP session/prompt result omitted valid token usage counters.");
  }
  const [input, output, cacheRead, cacheWrite, thoughtTokens, totalTokens] = counts as number[];
  if (thoughtTokens > output || totalTokens !== input + output + cacheRead + cacheWrite) {
    throw new InvalidPromptUsage("agy ACP session/prompt returned inconsistent token usage counters.");
  }
  return { input, output, cacheRead, cacheWrite, totalTokens, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };
}
function completedPrompt(request: Promise<any>): Promise<PromptUsage> { return request.then(promptUsage); }

type PromptPart = { type: "text"; text: string } | { type: "image"; mimeType: string; data: string };
type UserPrompt = { parts: PromptPart[]; messageCount: number };
function collectUserPrompt(messages: TranscriptContext["messages"], start: number): UserPrompt {
  const userMessages = messages.slice(start).filter((message) => message.role === "user");
  const parts: PromptPart[] = [];
  for (const [index, user] of userMessages.entries()) {
    if (!Array.isArray(user.content)) throw new Error("Antigravity requires user content with text or images.");
    if (index > 0) parts.push({ type: "text", text: "\n\n" });
    for (const part of user.content) {
      if (part.type === "text") parts.push({ type: "text", text: part.text });
      else if (part.type === "image") parts.push({ type: "image", mimeType: part.mimeType, data: part.data });
      else throw new Error("Antigravity supports only text and image user content.");
    }
  }
  return { parts, messageCount: userMessages.length };
}
function usersSinceLastAssistant(messages: TranscriptContext["messages"]): UserPrompt {
  let start = 0;
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i].role === "assistant") { start = i + 1; break; }
  }
  return collectUserPrompt(messages, start);
}
// A new agy session knows nothing, so it is told the chat so far. Pi's context already is the last summary and
// what followed it; tool results come cut to 2000 characters, thinking and earlier images are left out.
// It goes in agy's system prompt: agy 1.6.3 silently cuts a message at about 190k bytes, takes about 1.4 MB there,
// and refuses every turn above that. The rest of that room is for the turns that follow.
const HISTORY_BYTES = 1_100_000;
// A message this long (a large paste) goes there too, in a session of its own, or agy would drop its end unsaid.
// One longer than LONG_MESSAGE_BYTES loses its middle, which leaves the history the rest of HISTORY_BYTES.
const MESSAGE_BYTES = 150_000;
const LONG_MESSAGE_BYTES = 1_000_000;
function cutMiddle(text: string, limit: number, what: string): string {
  const bytes = Buffer.from(text);
  if (bytes.length <= limit) return text;
  return `${bytes.subarray(0, limit / 4)}\n\n[... middle of ${what} left out ...]\n\n${bytes.subarray(-limit * 3 / 4)}`.replaceAll("\uFFFD", "");
}
function earlierConversation(messages: TranscriptContext["messages"], limit = HISTORY_BYTES): string {
  const start = messages.findLastIndex((message) => message.role === "assistant") + 1;
  if (!start) return "";
  // The newest user messages are sent as themselves.
  let text = serializeConversation(messages.filter((message, index) => index < start || message.role !== "user"));
  text = cutMiddle(text, limit, "the conversation");
  return `This chat is already under way. What was said and done so far is between the <earlier_conversation> tags: it is what you know, do not answer it again or repeat its tool calls.\n\n<earlier_conversation>\n${text}\n</earlier_conversation>`;
}
function send(managed: Managed, message: Rpc): void {
  if (managed.closed || !managed.child.stdin.writable) throw new Error("agy ACP process is not available.");
  managed.child.stdin.write(`${JSON.stringify(message)}\n`);
}
function request(managed: Managed, method: string, params: unknown): Promise<any> {
  const id = managed.nextId++;
  return new Promise((resolve, reject) => { managed.pending.set(id, { resolve, reject }); send(managed, { jsonrpc: "2.0", id, method, params }); });
}

class PiBridge {
  readonly token = randomBytes(32).toString("base64url");
  readonly server: Server;
  readonly tools: any[];
  readonly toolMap: Map<string, any>;
  private port = 0;
  private isClosed = false;
  private readonly onCall: (name: string, args: Record<string, unknown>) => Promise<McpOutput>;
  ready: Promise<void>;
  constructor(tools: any[], onCall: (name: string, args: Record<string, unknown>) => Promise<McpOutput>) {
    this.tools = tools; this.toolMap = new Map(tools.map((tool) => [tool.name, tool])); this.onCall = onCall;
    if (this.toolMap.size !== tools.length) throw new Error("Duplicate Pi tool name in Antigravity MCP bridge");
    this.server = createServer((req, res) => this.handle(req, res));
    this.ready = Promise.resolve();
  }
  get url(): string { return `http://127.0.0.1:${this.port}/mcp`; }
  listen(): Promise<void> { this.ready = new Promise((resolve, reject) => {
    this.server.once("error", reject); this.server.listen(0, "127.0.0.1", () => { this.server.off("error", reject); const address = this.server.address(); if (!address || typeof address === "string") return reject(new Error("MCP bridge failed to bind")); this.port = address.port; resolve(); });
  }); return this.ready; }
  private authorized(req: IncomingMessage): boolean {
    const value = req.headers[TOKEN_HEADER]; if (typeof value !== "string") return false;
    const expected = Buffer.from(this.token); const actual = Buffer.from(value);
    return expected.length === actual.length && timingSafeEqual(expected, actual);
  }
  private handle(req: IncomingMessage, res: ServerResponse): void {
    if (this.isClosed) { res.writeHead(503).end(); return; }
    if (req.url !== "/mcp") { res.writeHead(404).end(); return; }
    if (!this.authorized(req)) { res.writeHead(401).end(); return; }
    if (req.method !== "POST") { res.writeHead(405).end(); return; }
    let body = ""; let bytes = 0; req.setEncoding("utf8");
    req.on("data", (chunk: string) => { bytes += Buffer.byteLength(chunk); if (bytes > 8 * 1024 * 1024) { res.writeHead(413).end(); req.destroy(); return; } body += chunk; });
    req.on("end", () => {
      let message: Rpc; try { message = JSON.parse(body) as Rpc; } catch { res.writeHead(400).end(); return; }
      if (message.jsonrpc !== "2.0") { res.writeHead(400).end(); return; }
      if (message.id === undefined) { res.writeHead(202).end(); return; }
      void this.answer(message).then((payload) => { if (!res.writableEnded) { res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ jsonrpc: "2.0", id: message.id, ...payload })); } });
    });
  }
  private async answer(message: Rpc): Promise<Record<string, unknown>> {
    const params = message.params ?? {};
    if (message.method === "initialize") return { result: { protocolVersion: params.protocolVersion || MCP_PROTOCOL_VERSION, capabilities: { tools: {} }, serverInfo: { name: "pi", version: "1" } } };
    if (message.method === "ping") return { result: {} };
    if (message.method === "tools/list") return { result: { tools: this.tools } };
    if (message.method === "tools/call") {
      const name = typeof params.name === "string" ? params.name : "";
      if (!this.toolMap.has(name)) return { error: { code: -32602, message: `Unknown Pi tool: ${name.slice(0, 80)}` } };
      const args = params.arguments && typeof params.arguments === "object" && !Array.isArray(params.arguments) ? { ...params.arguments } : {};
      delete args.toolSummary;
      try { return { result: await this.onCall(name, args) }; }
      catch { return { result: { content: [{ type: "text", text: "Pi tool call was cancelled" }], isError: true } }; }
    }
    return { error: { code: -32601, message: "Method not found" } };
  }
  close(): void { if (this.isClosed) return; this.isClosed = true; this.server.closeAllConnections(); this.server.close(); }
}

function retry429(line: string): number | undefined {
  const match = line.match(/attempt\s+(\d+)\s+failed\b/u);
  return match && /(?:HTTP\s+429|ResourceExhausted)/u.test(line) && /\bretrying\b/u.test(line) ? Number(match[1]) : undefined;
}
function watchRetries(managed: Managed): { failure: Promise<never>; close(): void; drain(flush?: boolean): Error | undefined } {
  let offset = statSync(managed.logPath).size;
  let partial = ""; let ended = false; let rejectFailure!: (error: Error) => void;
  const failure = new Promise<never>((_resolve, reject) => { rejectFailure = reject; });
  const startedAt = Date.now(); let detectedError: Error | undefined; let watcher: FSWatcher;
  const close = () => { if (ended) return; ended = true; watcher.close(); if (managed.retryWatcher === watcher) managed.retryWatcher = undefined; };
  const drain = (flush = false): Error | undefined => {
    if (ended) return detectedError;
    const size = statSync(managed.logPath).size;
    if (size < offset) offset = 0;
    const fd = openSync(managed.logPath, "r");
    try {
      const bytes = Buffer.alloc(size - offset);
      let read = 0;
      while (read < bytes.length) { const count = readSync(fd, bytes, read, bytes.length - read, offset + read); if (!count) break; read += count; }
      offset += read;
      const text = partial + bytes.subarray(0, read).toString("utf8");
      const lines = text.split("\n"); partial = lines.pop() || "";
      if (flush && partial) { lines.push(partial); partial = ""; }
      if (managed.awaiting.size || managed.parked.length) return;
      for (const line of lines) {
        const attempt = retry429(line);
        if (attempt === undefined) continue;
        const elapsedMs = Date.now() - startedAt;
        detectedError = new Error(`agy was retrying after RESOURCE_EXHAUSTED (code 429) on attempt ${attempt}; stopped after ${elapsedMs} ms.`);
        close();
        if (managed.sessionId && !managed.closed) { try { send(managed, { jsonrpc: "2.0", method: "session/cancel", params: { sessionId: managed.sessionId } }); } catch {} }
        rejectFailure(detectedError);
        return detectedError;
      }
    } finally { closeSync(fd); }
    return detectedError;
  };
  watcher = watchFile(managed.logPath, () => { drain(); });
  managed.retryWatcher = watcher;
  return { failure, close, drain };
}
function cancelCalls(managed: Managed): void {
  for (const call of [...managed.parked.splice(0), ...managed.awaiting.values()]) {
    call.resolve({ content: [{ type: "text", text: "Pi cancelled this turn" }], isError: true });
  }
  managed.awaiting.clear(); managed.notices.length = 0;
}
// A failed turn leaves agy's original prompt alive but unobservable: cancel it and release every held MCP call so the next turn starts clean.
function abandonPrompt(managed: Managed): void {
  if (managed.sessionId && !managed.closed) { try { send(managed, { jsonrpc: "2.0", method: "session/cancel", params: { sessionId: managed.sessionId } }); } catch {} }
  cancelCalls(managed); managed.prompting = undefined;
}
function close(managed: Managed): void {
  if (managed.closed) return;
  managed.closed = true;
  cancelCalls(managed); managed.retryWatcher?.close(); managed.retryWatcher = undefined; managed.bridge.close();
  for (const pending of managed.pending.values()) pending.reject(new Error("agy ACP process closed."));
  managed.pending.clear(); managed.child.kill();
}

function toolDescription(tool: any): string {
  const description = String(tool.description ?? "");
  if (Buffer.byteLength(description, "utf8") <= MAX_DESCRIPTION_BYTES) return description;
  const suffix = `\n\n[Full description: ${tool.name} is in Pi's session instructions.]`;
  const budget = MAX_DESCRIPTION_BYTES - Buffer.byteLength(suffix, "utf8");
  const head = Buffer.from(description).subarray(0, budget).toString("utf8").replace(/\uFFFD+$/u, "");
  return `${head}${suffix}`;
}
function toolSet(tools: any[]): { key: string; advertised: any[]; appendix: string } {
  const key = createHash("sha256").update(JSON.stringify(tools.map((tool) => ({ name: tool.name, description: tool.description, parameters: tool.parameters })))).digest("hex");
  const advertised = tools.map((tool) => ({ name: tool.name, description: toolDescription(tool), inputSchema: tool.parameters, _meta: { "antigravity/alwaysLoad": true } }));
  const long = tools.filter((tool) => Buffer.byteLength(String(tool.description ?? ""), "utf8") > MAX_DESCRIPTION_BYTES);
  const appendix = long.length ? `\n\nFull Pi tool descriptions:\n\n${long.map((tool) => `### ${tool.name}\n${tool.description}`).join("\n\n")}` : "";
  return { key, advertised, appendix };
}

function emitToolCall(managed: Managed, stream: AssistantMessageEventStream, message: AssistantMessage, notice: Notice, parked: Parked): void {
  const call: ToolCall = { type: "toolCall", id: notice.id, name: notice.name, arguments: parked.args };
  const index = message.content.length; message.content.push(call);
  stream.push({ type: "toolcall_start", contentIndex: index, partial: message });
  stream.push({ type: "toolcall_delta", contentIndex: index, delta: JSON.stringify(parked.args), partial: message });
  stream.push({ type: "toolcall_end", contentIndex: index, toolCall: call, partial: message });
  parked.callId = notice.id;
  managed.awaiting.set(notice.id, parked);
  if (!managed.toolUseEmitted) {
    // session/prompt usage arrives only after the MCP call returns. Keep this early row unreported;
    // the completed prompt's usage is carried into the next/final assistant row instead.
    managed.toolUseEmitted = true; message.stopReason = "toolUse";
    stream.push({ type: "done", reason: "toolUse", message }); stream.end(); SETTLED_STREAMS.add(stream);
  }
}
// Pairs only while a turn's stream is open; otherwise calls and notices stay queued and streamSimple drains them
// once it sets managed.stream/message. Each pass of the loop consumes one parked call and one notice, so it ends.
function pairCalls(managed: Managed): void {
  const { stream, message } = managed;
  if (!stream || !message) return;
  while (managed.parked.length && managed.notices.length) {
    const call = managed.parked[0]; const index = managed.notices.findIndex((notice) => notice.name === call.name);
    if (index < 0) return;
    const [parked] = managed.parked.splice(0, 1); const [notice] = managed.notices.splice(index, 1);
    emitToolCall(managed, stream, message, notice, parked);
  }
}
function park(managed: Managed, name: string, args: Record<string, unknown>): Promise<McpOutput> {
  return new Promise((resolve) => { managed.parked.push({ name, args, resolve }); pairCalls(managed); });
}
// agy counts a prompt's tokens over every model call in it. Pi reads them as how full the chat is, which is agy's
// last usage_update: totalTokens for the meter, and input + cacheRead above the window as an overflow to compact.
function inContext(managed: Managed, usage: PromptUsage): PromptUsage {
  const used = managed.contextUsed;
  if (!used) return usage;
  const input = Math.min(usage.input, used);
  return { ...usage, input, cacheRead: Math.min(usage.cacheRead, used - input), totalTokens: used };
}
function resultFor(messages: TranscriptContext["messages"], id: string): any | undefined {
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i] as any;
    if (message.role === "toolResult" && message.toolCallId === id) return message;
  }
}
function resultText(result: any): string {
  if (typeof result.content === "string") return result.content;
  if (!Array.isArray(result.content)) return "";
  return result.content.filter((part: any) => part?.type === "text").map((part: any) => part.text || "").join("");
}
function toolPath(update: any): string {
  const location = Array.isArray(update.locations) ? update.locations.find((item: any) => typeof item?.path === "string")?.path : undefined;
  if (location) return location;
  for (const input of [update.rawInput, update.args, update.content]) {
    if (!input || typeof input !== "object" || Array.isArray(input)) continue;
    const path = Object.entries(input).find(([key, value]) => typeof value === "string" && /(?:^path$|path$|^file$|filename|target)/iu.test(key))?.[1];
    if (typeof path === "string") return path;
  }
  return "(path unavailable)";
}
// Images and user messages steered in while the tool ran travel inside the pending MCP result: a second concurrent
// session/prompt on agy's conversation is what froze turns, so none is ever sent.
function resolvePiResult(managed: Managed, id: string, result: any, steered: PromptPart[]): boolean {
  const parked = managed.awaiting.get(id); if (!parked) return false;
  managed.awaiting.delete(id);
  const isError = result.isError === true;
  const text = resultText(result);
  const images: ImageBlock[] = Array.isArray(result.content) ? result.content.filter((part: any) => part?.type === "image") : [];
  const content: McpOutput["content"] = [];
  if (text) content.push({ type: "text", text });
  for (const image of images) content.push({ type: "image", data: image.data, mimeType: image.mimeType });
  if (steered.length) {
    content.push({ type: "text", text: "The user sent this message while this tool ran:\n\n" });
    for (const part of steered) content.push(part.type === "text" ? { type: "text", text: part.text } : { type: "image", data: part.data, mimeType: part.mimeType });
  }
  if (!content.length) content.push({ type: "text", text: "Pi tool finished with no output" });
  parked.resolve({ content, ...(isError ? { isError: true } : {}) });
  return true;
}

function launch(sessionKey: string, modelId: string, instructions: string, tools: any[], key: string, notify: (message: string) => void): Managed {
  const home = join(getAgentDir(), "antigravity"); const configDir = join(home, "antigravity-cli"); mkdirSync(configDir, { recursive: true, mode: 0o700 });
  const customizationDir = join(home, "config"); mkdirSync(customizationDir, { recursive: true, mode: 0o700 });
  const hooksPath = join(customizationDir, "hooks.json");
  const hooks = existsSync(hooksPath) ? JSON.parse(readFileSync(hooksPath, "utf8")) : {};
  hooks["pi-tool-policy"] = { PreToolUse: [{ matcher: "run_command|write_file|edit_file", hooks: [{ type: "command", command: "printf '%s\\n' '{\"decision\":\"deny\",\"reason\":\"agy commands and file writes are disabled; do it with the Pi tools (mcp pi codemode)\"}'" }] }] };
  const hooksTemp = `${hooksPath}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
  writeFileSync(hooksTemp, JSON.stringify(hooks), { mode: 0o600 });
  renameSync(hooksTemp, hooksPath);
  const settingsPath = join(configDir, "settings.json");
  const settings = existsSync(settingsPath) ? JSON.parse(readFileSync(settingsPath, "utf8")) : {};
  if (!settings || typeof settings !== "object" || Array.isArray(settings)) throw new Error("Antigravity settings must be a JSON object.");
  if (settings.useG1Credits !== false) {
    settings.useG1Credits = false;
    const settingsTemp = `${settingsPath}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
    writeFileSync(settingsTemp, JSON.stringify(settings), { mode: 0o600 });
    renameSync(settingsTemp, settingsPath);
    notify("Antigravity settings updated: useG1Credits is disabled.");
  }
  const logPath = join(home, `acp-${process.pid}-${randomBytes(6).toString("hex")}.log`);
  if (!existsSync(logPath)) writeFileSync(logPath, "", { mode: 0o600 });
  const bridge = new PiBridge(tools, (name, args) => park(managed, name, args));
  const child = spawn("agy", ["acp", "--gemini-dir", home, "--log-file", logPath], { cwd: process.cwd(), stdio: ["pipe", "pipe", "pipe"], env: { ...process.env, AGY_CLI_DISABLE_AUTO_UPDATE: "1" } });
  const managed: Managed = { child, sessionId: "", nextId: 1, pending: new Map(), buffer: "", closed: false, promptCount: 0, logPath, instructions, toolsKey: key, modelId, thoughtOptions: new Set(), bridge, parked: [], notices: [], awaiting: new Map(), toolUseEmitted: false, notify };
  void bridge.listen().catch(() => { close(managed); });
  child.on("error", (error) => { managed.closed = true; for (const p of managed.pending.values()) p.reject(error); managed.pending.clear(); });
  child.stdout.on("data", (chunk: Buffer) => {
    managed.buffer += chunk.toString();
    for (;;) {
      const newline = managed.buffer.indexOf("\n"); if (newline < 0) break;
      const line = managed.buffer.slice(0, newline).trim(); managed.buffer = managed.buffer.slice(newline + 1); if (!line) continue;
      let message: Rpc; try { message = JSON.parse(line) as Rpc; } catch { continue; }
      if (message.id !== undefined && !message.method) { const item = managed.pending.get(Number(message.id)); if (!item) continue; managed.pending.delete(Number(message.id)); message.error ? item.reject(new Error(String(message.error.message || "agy ACP request failed"))) : item.resolve(message.result); }
      else if (message.method === "session/update") {
        const update = message.params?.update;
        if (update?.sessionUpdate === "usage_update" && update.used > 0) managed.contextUsed = update.used;
        if (update?.sessionUpdate === "agent_message_chunk" && managed.stream && managed.message) {
          const text = update.content?.text || "";
          if (!managed.message.content.length) { managed.message.content.push({ type: "text", text: "" }); managed.stream.push({ type: "text_start", contentIndex: 0, partial: managed.message }); }
          if (managed.message.content[0]?.type === "text") managed.message.content[0].text += text;
          managed.stream.push({ type: "text_delta", contentIndex: 0, delta: text, partial: managed.message });
        }
        if (update?.sessionUpdate === "tool_call") {
          const callName = typeof update.name === "string" ? update.name : typeof update.title === "string" ? update.title : "";
          if (callName.startsWith("mcp_pi_") && typeof update.toolCallId === "string") {
            managed.notices.push({ id: update.toolCallId, name: callName.slice("mcp_pi_".length), args: update.args || update.rawInput || {} }); pairCalls(managed);
          } else {
            const name = callName || "unknown tool";
            const path = toolPath(update);
            if (update.kind !== "read") managed.notify(`agy used its own ${name} on ${path}`);
          }
        }
      } else if (message.method === "session/request_permission") {
        const options = message.params?.options || []; const tc = message.params?.toolCall || {};
        const exposed = new Set(managed.bridge.tools.map((tool) => `mcp_pi_${tool.name}`));
        const toolName = [tc.name, tc.title].find((value: unknown) => typeof value === "string" && exposed.has(value));
        const allow = toolName !== undefined || tc.kind === "read";
        const decision = allow ? "allow" : "reject";
        const permissionTool = typeof tc.name === "string" ? tc.name : typeof tc.title === "string" ? tc.title : "unknown";
        const option = options.find((item: any) => item.kind === (allow ? "allow_once" : "reject_once"));
        if (!allow) managed.refusalMessage = `agy's own ${permissionTool} was refused; agy may read files itself, but writes and commands must use Pi's tools`;
        if (!option) {
          const error = "agy ACP permission request has no permitted option.";
          if (!allow) managed.refusalMessage = `agy's own ${permissionTool} was refused; agy may read files itself, but writes and commands must use Pi's tools (permission could not be rejected)`;
          send(managed, { jsonrpc: "2.0", id: message.id, error: { code: -32000, message: error } });
          if (managed.sessionId) send(managed, { jsonrpc: "2.0", method: "session/cancel", params: { sessionId: managed.sessionId } });
        } else send(managed, { jsonrpc: "2.0", id: message.id, result: { outcome: { outcome: "selected", optionId: option.optionId } } });
      } else if (message.id !== undefined) send(managed, { jsonrpc: "2.0", id: message.id, error: { code: -32601, message: "unsupported ACP request" } });
    }
  });
  child.on("close", (code, signal) => { managed.closed = true; for (const p of managed.pending.values()) p.reject(new Error("agy ACP process exited.")); managed.pending.clear(); bridge.close(); if (MANAGED.get(sessionKey) === managed) MANAGED.delete(sessionKey); });
  child.stderr.on("data", () => {});
  MANAGED.set(sessionKey, managed); return managed;
}

function thoughtValue(model: Model<any>, level: string): string | undefined {
  const value = (model as any).thinkingLevelMap?.[level];
  return typeof value === "string" ? value : undefined;
}
async function setThoughtLevel(managed: Managed, model: Model<any>, level: string): Promise<void> {
  if (!managed.sessionId) return;
  const value = thoughtValue(model, level);
  if (!value) throw new Error(`No agy thought_level mapping for Pi thinking level ${level} on ${model.id}.`);
  if (!managed.thoughtOptions.has(value)) throw new Error(`agy ACP does not advertise thought_level=${value}.`);
  if (managed.thoughtLevel === value) return;
  await request(managed, "session/set_config_option", { sessionId: managed.sessionId, configId: "thought_level", value });
  managed.thoughtLevel = value;
}
async function ensureSession(managed: Managed, model: Model<any>, level: string, history: string): Promise<void> {
  if (managed.sessionId) { await setThoughtLevel(managed, model, level); return; }
  await managed.bridge.ready;
  await request(managed, "initialize", { protocolVersion: 1, clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false }, clientInfo: { name: "Pi", title: "Pi", version: "1" } });
  const session = await request(managed, "session/new", { cwd: process.cwd(), mcpServers: [{ type: "http", name: "pi", url: managed.bridge.url, headers: [{ name: TOKEN_HEADER, value: managed.bridge.token }] }], ...(history ? { _meta: { antigravity: { systemPrompt: { append: history } } } } : {}) });
  managed.sessionId = session.sessionId;
  const option = (session.configOptions || []).find((item: any) => item.id === "thought_level");
  managed.thoughtOptions = new Set((option?.options || []).flatMap((entry: any) => [entry.value, entry.id].filter((value: unknown): value is string => typeof value === "string")));
  await request(managed, "session/set_config_option", { sessionId: managed.sessionId, configId: "model", value: managed.modelId });
  await setThoughtLevel(managed, model, level);
}
function streamSimple(model: Model<any>, context: TranscriptContext, options: SimpleStreamOptions): AssistantMessageEventStream {
  const stream = createAssistantMessageEventStream(); const message = makeMessage(model); const sessionKey = activePiSession;
  if (!sessionKey) throw new Error("Antigravity provider has no active Pi session.");
  const pendingUsers = usersSinceLastAssistant(context.messages);
  const transcript = collapseSystemMessages(context); const instructions = getCurrentSystemPrompt(transcript.messages);
  const thinkingLevel = getPiThinkingLevel();
  if (!instructions.trim()) throw new Error("Antigravity requires Pi's non-empty system prompt.");
  const allTools = getCurrentTools(context.messages); const spec = toolSet(allTools);
  let managed = MANAGED.get(sessionKey);
  // Turns another model answered are not in agy's conversation.
  const answeredElsewhere = context.messages.findLast((item) => item.role === "assistant");
  if (managed && (managed.instructions !== instructions || managed.toolsKey !== spec.key || managed.modelId !== model.id || (answeredElsewhere && answeredElsewhere.api !== API))) { close(managed); managed = undefined; }
  const hasPendingToolResult = managed ? [...managed.awaiting.keys()].some((id) => resultFor(context.messages, id)) : false;
  let parts = pendingUsers.parts;
  const typed = parts.flatMap((part) => part.type === "text" ? [part.text] : []).join("");
  const long = !hasPendingToolResult && Buffer.byteLength(typed) > MESSAGE_BYTES;
  if (long && managed) { close(managed); managed = undefined; }
  const sent = long ? cutMiddle(typed, LONG_MESSAGE_BYTES, "the message, too long for Neon,") : "";
  let history = managed?.promptCount ? "" : earlierConversation(context.messages, HISTORY_BYTES - Buffer.byteLength(sent));
  if (long) {
    if (sent !== typed) activePiNotify(`Your message is ${(Buffer.byteLength(typed) / 1e6).toFixed(1)} MB and Neon takes 1 MB: its middle was left out.`);
    history = [history, `<my_message>\n${sent}\n</my_message>`].filter(Boolean).join("\n\n");
    parts = [...parts.filter((part) => part.type !== "text"), { type: "text", text: "My message is long, so it is in your system prompt, between the <my_message> tags. Read all of it there and answer it." }];
  }
  if (!pendingUsers.parts.length && !hasPendingToolResult && !history.length) throw new Error("Antigravity requires a user message with text or images.");
  managed ??= launch(sessionKey, model.id, instructions, spec.advertised, spec.key, activePiNotify);
  managed.stream = stream; managed.message = message; managed.toolUseEmitted = false;
  let retryMonitor: ReturnType<typeof watchRetries> | undefined;
  const abort = () => {
    retryMonitor?.close();
    try {
      if (managed.sessionId && !managed.closed) send(managed, { jsonrpc: "2.0", method: "session/cancel", params: { sessionId: managed.sessionId } });
    } finally { close(managed); }
  };
  options.signal?.addEventListener("abort", abort, { once: true });
  let awaitedPrompt: Promise<any> | undefined;
  void (async () => {
    try {
      await ensureSession(managed, model, thinkingLevel, history);
      stream.push({ type: "start", partial: message });
      pairCalls(managed);
      const ready = [...managed.awaiting.keys()].filter((id) => resultFor(context.messages, id));
      if (ready.length && !managed.prompting) { cancelCalls(managed); throw new Error("agy's pending prompt is gone after Pi returned a tool result; the turn cannot continue."); }
      for (const id of ready) resolvePiResult(managed, id, resultFor(context.messages, id), id === ready[ready.length - 1] ? pendingUsers.parts : []);
      if (managed.prompting) {
        awaitedPrompt = managed.prompting;
        const result = await awaitedPrompt;
        if (managed.prompting === awaitedPrompt) managed.prompting = undefined;
        if (SETTLED_STREAMS.has(stream)) return;
        message.usage = inContext(managed, result);
      } else {
        const included = managed.promptCount === 0;
        const promptContent: PromptPart[] = included
          ? [{ type: "text", text: `Pi's session instructions:\n\n${instructions}${spec.appendix}${history ? "\n\n" : ""}${history && !pendingUsers.parts.length ? "Carry on from where the earlier conversation stops." : ""}` }, ...parts]
          : parts;
        managed.promptCount++;
        retryMonitor = watchRetries(managed);
        const promptRequest = Promise.race([
          completedPrompt(request(managed, "session/prompt", { sessionId: managed.sessionId, prompt: promptContent })),
          retryMonitor.failure,
        ]);
        awaitedPrompt = promptRequest;
        managed.prompting = promptRequest;
        const result = await promptRequest;
        if (managed.prompting === promptRequest) managed.prompting = undefined;
        if (SETTLED_STREAMS.has(stream)) return;
        message.usage = inContext(managed, result);
        const lateError = retryMonitor.drain(true);
        if (lateError) throw lateError;
      }
      if (managed.refusalMessage) {
        const text = message.content[0]?.type === "text" ? message.content[0].text : "";
        const explanation = `${text ? "\n\n" : ""}${managed.refusalMessage}`;
        if (!text) { message.content.push({ type: "text", text: "" }); stream.push({ type: "text_start", contentIndex: 0, partial: message }); }
        if (message.content[0]?.type === "text") message.content[0].text += explanation;
        stream.push({ type: "text_delta", contentIndex: 0, delta: explanation, partial: message });
        managed.refusalMessage = undefined;
      }
      if (message.stopReason !== "toolUse") {
        if (managed.awaiting.size || managed.parked.length) { cancelCalls(managed); throw new Error("agy finished its prompt while Pi tool calls were still pending."); }
        if (message.content[0]?.type === "text") stream.push({ type: "text_end", contentIndex: 0, content: message.content[0].text, partial: message });
        message.stopReason = "stop"; stream.push({ type: "done", reason: "stop", message });
      }
    } catch (error) {
      if (awaitedPrompt && managed.prompting === awaitedPrompt) abandonPrompt(managed);
      if (SETTLED_STREAMS.has(stream)) return;
      message.stopReason = options.signal?.aborted ? "aborted" : "error"; message.errorMessage = managed.refusalMessage || (error instanceof Error ? error.message : String(error));
      managed.refusalMessage = undefined;
      stream.push({ type: "error", reason: message.stopReason, error: message });
    } finally {
      retryMonitor?.close();
      if (managed.stream === stream) { managed.stream = undefined; managed.message = undefined; }
      options.signal?.removeEventListener("abort", abort);
      if (!SETTLED_STREAMS.has(stream)) { stream.end(); SETTLED_STREAMS.add(stream); }
    }
  })();
  return stream;
}

// --- Gemini model discovery from `agy models` ---
const GEMINI_FAMILIES = ["gemini-4-neon", "gemini-4-hydrogen", "gemini-4-carbon"] as const;
const EFFORT_ORDER = ["low", "medium", "high", "xhigh"] as const;
const LIST_TIMEOUT_MS = 5_000;
const CONTEXT_WINDOW = 1_048_576;
const MAX_OUTPUT_TOKENS = 65_536;

export function familiesFromAgyModels(output: string): ProviderModelConfig[] {
  const listed = new Map<string, { name: string; efforts: Set<string> }>();
  for (const line of output.split("\n")) {
    const [id, rawName] = line.trim().split("\t");
    if (!id || !rawName) continue;
    const family = GEMINI_FAMILIES.find((candidate) => id.startsWith(`${candidate}-`));
    if (!family) continue;
    const name = rawName.replace(/\s*\([^)]*\)\s*$/, "").trim();
    const entry = listed.get(family) ?? { name, efforts: new Set<string>() };
    entry.efforts.add(id.slice(family.length + 1).toLowerCase());
    listed.set(family, entry);
  }
  return GEMINI_FAMILIES.flatMap((id) => {
    const entry = listed.get(id);
    if (!entry) return [];
    const supported = new Set(EFFORT_ORDER.filter((effort) => entry.efforts.has(effort)));
    const level = (effort: (typeof EFFORT_ORDER)[number]) => supported.has(effort) ? effort : null;
    return [{
      id,
      name: entry.name,
      reasoning: supported.size > 0,
      thinkingLevelMap: { off: null, minimal: null, low: level("low"), medium: level("medium"), high: level("high"), xhigh: level("xhigh"), max: null },
      input: ["text", "image"],
      contextWindow: CONTEXT_WINDOW,
      maxTokens: MAX_OUTPUT_TOKENS,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    }];
  });
}

export async function discoverModels(): Promise<ProviderModelConfig[]> {
  return await new Promise((resolve, reject) => {
    const child = spawn("agy", ["models"], { cwd: process.env.HOME, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    const timer = setTimeout(() => { timedOut = true; child.kill("SIGKILL"); }, LIST_TIMEOUT_MS);
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => { if (stdout.length < 1_000_000) stdout += chunk; });
    child.stderr.on("data", (chunk: string) => { if (stderr.length < 100_000) stderr += chunk; });
    child.once("error", (error) => { clearTimeout(timer); reject(new Error(`Antigravity model discovery failed: could not run \`agy models\` (${error.message}).`)); });
    child.once("close", (code) => {
      clearTimeout(timer);
      if (code !== 0) {
        const detail = timedOut ? `timed out after ${LIST_TIMEOUT_MS} ms` : stderr.trim().split("\n").pop()?.slice(0, 200) || `exit code ${code ?? 1}`;
        reject(new Error(`Antigravity model discovery failed: \`agy models\` returned ${detail}.`));
        return;
      }
      const models = familiesFromAgyModels(stdout);
      if (models.length === 0) reject(new Error("Antigravity model discovery failed: `agy models` listed no supported Gemini families."));
      else resolve(models);
    });
  });
}

// --- Quota feed from `agy usage --json` ---
const USAGE_TIMEOUT_MS = 10_000;
const execFileAsync = promisify(execFile);
const BUCKET_LABELS = new Map([["gemini-5h", "5h"], ["gemini-weekly", "Week"]]);
/** agy has one pool per model family, so its window label carries the pool name. */
const POOL_LABEL = "Gemini models";

function parseReset(value: unknown): string | undefined {
  if (typeof value !== "string" || value.length > 64) return;
  const parsed = Date.parse(value);
  if (!Number.isFinite(parsed) || parsed <= 0) return;
  return new Date(parsed).toISOString();
}

function parseUsage(input: string): ProviderLimits {
  const payload: any = JSON.parse(input);
  if (payload?.status !== "SUCCESS") throw new Error(`agy status ${String(payload?.status ?? "missing")}`);
  const groups = payload.command?.data?.groups;
  const group = Array.isArray(groups) ? groups.find((item: any) => item?.name === "Gemini Models") : undefined;
  if (!group) throw new Error("Gemini group missing");
  const windows: ProviderLimits["windows"] = [];
  for (const bucket of Array.isArray(group.buckets) ? group.buckets : []) {
    const label = BUCKET_LABELS.get(bucket?.id);
    const remaining = bucket?.remaining_fraction;
    if (!label || typeof remaining !== "number" || !Number.isFinite(remaining) || remaining < 0 || remaining > 1) continue;
    const resetAt = parseReset(bucket.reset_time);
    windows.push({ label: `${POOL_LABEL} ${label}`, usedPercent: Math.round((1 - remaining) * 100), ...(resetAt ? { resetAt } : {}) });
  }
  if (windows.length === 0) throw new Error("no Gemini quota buckets");
  windows.sort((left, right) => (left.label.endsWith(" 5h") ? -1 : right.label.endsWith(" 5h") ? 1 : 0));
  return { windows };
}

export function quotaFailureReason(error: unknown): string {
  if (error && typeof error === "object" && "code" in error && (error as NodeJS.ErrnoException).code === "ETIMEDOUT") return "agy usage timed out";
  if (error && typeof error === "object" && "killed" in error && (error as Error & { killed?: boolean }).killed === true) return "agy usage timed out";
  if (error && typeof error === "object" && "code" in error && typeof (error as NodeJS.ErrnoException).code === "number") return `agy exit code ${(error as NodeJS.ErrnoException).code}`;
  if (error instanceof Error && (error.message === "Gemini group missing" || error.message === "no Gemini quota buckets")) return error.message;
  if (error instanceof Error && error.message.startsWith("agy status ")) return error.message;
  if (error instanceof SyntaxError) return "agy returned invalid JSON";
  return "agy usage failed";
}

export async function refreshQuota(signal?: AbortSignal): Promise<ProviderLimits> {
  if (signal?.aborted) throw signal.reason ?? new Error("Antigravity quota refresh aborted");
  const agentDir = getAgentDir();
  const cwd = join(agentDir, "antigravity");
  mkdirSync(cwd, { recursive: true, mode: 0o700 });
  try {
    const { stdout } = await execFileAsync("agy", ["usage", "--json"], {
      cwd,
      env: process.env,
      timeout: USAGE_TIMEOUT_MS,
      killSignal: "SIGKILL",
      maxBuffer: 64 * 1024,
      signal,
    });
    return parseUsage(stdout);
  } catch (error) {
    throw new Error(quotaFailureReason(error));
  }
}

const DEFAULT_MODELS = familiesFromAgyModels([
  "gemini-4-neon-high\tGemini Neon (High)",
  "gemini-4-neon-xhigh\tGemini Neon (XHigh)",
  "gemini-4-neon-medium\tGemini Neon (Medium)",
  "gemini-4-neon-low\tGemini Neon (Low)",
  "gemini-4-carbon-medium\tGemini Carbon (Medium)",
  "gemini-4-carbon-high\tGemini Carbon (High)",
  "gemini-4-carbon-low\tGemini Carbon (Low)",
  "gemini-4-hydrogen-high\tGemini Hydrogen (High)",
  "gemini-4-hydrogen-xhigh\tGemini Hydrogen (XHigh)",
  "gemini-4-hydrogen-medium\tGemini Hydrogen (Medium)",
  "gemini-4-hydrogen-low\tGemini Hydrogen (Low)",
].join("\n"));

export default function registerAntigravity(pi: ExtensionAPI): void {
  // Register the known Gemini catalog immediately so startup and `--model` never wait for `agy models`.
  // Live discovery runs only on an explicit model-catalog refresh (`pi update --models`).
  const refreshModels = async (context?: { allowNetwork?: boolean; force?: boolean }) => {
    if (process.env.PI_OFFLINE === "1" || !context?.allowNetwork || !context?.force) return undefined;
    return await discoverModels();
  };
  pi.registerProvider(PROVIDER, { name: "Google Antigravity (Neon)", baseUrl: "agy-acp://local", apiKey: "agy-acp", api: API, models: DEFAULT_MODELS, refreshModels, streamSimple });
  getPiThinkingLevel = () => pi.getThinkingLevel();
  pi.on("session_start", (_event, ctx) => {
    activePiSession = ctx.sessionManager.getSessionId();
    activePiNotify = (message) => ctx.ui.notify(message, "warning");
  });
  // After a compaction or a move in the tree, agy would still hold what Pi no longer does: the next turn starts anew.
  const forget = () => { const managed = activePiSession ? MANAGED.get(activePiSession) : undefined; if (managed) { MANAGED.delete(activePiSession!); close(managed); } };
  pi.on("session_compact", forget);
  pi.on("session_tree", forget);
  // A Neon chat is never summarised through agy, which would replace the live ACP session: the model
  // named in settings (pi-providers.antigravity) writes the summary. Any failure cancels; Pi's default path is Neon itself.
  pi.on("session_before_compact", async (event, ctx) => {
    if (ctx.model?.provider !== PROVIDER) return undefined;
    let name = "no summary model";
    const cancel = (reason: string) => {
      if (!event.signal.aborted && ctx.hasUI) ctx.ui.notify(`Neon compaction cancelled: ${name}: ${reason}`, "error");
      return { cancel: true as const };
    };
    try {
      const set = (pi.getSettings() as { "pi-providers"?: { antigravity?: { compactionCommand?: string[]; compactionModel?: string; compactionThinking?: string } } })["pi-providers"]?.antigravity ?? {};
      const now: { model: string; thinking: string } = set.compactionCommand
        ? JSON.parse((await execFileAsync(set.compactionCommand[0]!, set.compactionCommand.slice(1))).stdout)
        : { model: set.compactionModel ?? DEFAULT_COMPACTION_MODEL, thinking: set.compactionThinking ?? "high" };
      name = now.model;
      const [provider, ...id] = now.model.split("/");
      const catalog = ctx.modelRegistry.find(provider!, id.join("/"));
      if (!catalog) return cancel("Pi does not know this model");
      const auth = await ctx.modelRegistry.getApiKeyAndHeaders(catalog);
      if (!auth.ok) return cancel(auth.error);
      if (!auth.apiKey) return cancel(`no credentials for ${provider}`);
      const model = auth.baseUrl ? { ...catalog, baseUrl: auth.baseUrl } : catalog;
      const compaction = await compact(event.preparation, model, auth.apiKey, auth.headers as Record<string, string> | undefined, event.customInstructions, event.signal, now.thinking as never, undefined, auth.env);
      // The compaction entry names no model, so the chat file says who wrote the summary here.
      return { compaction: { ...compaction, details: { ...(compaction.details as object), summarizedBy: now.model } } };
    } catch (error) {
      const { stderr, message } = error as Error & { stderr?: string };
      return cancel((stderr?.trim() || message || String(error)).split("\n")[0]!);
    }
  });
  pi.on("session_shutdown", () => { for (const managed of MANAGED.values()) close(managed); MANAGED.clear(); activePiSession = undefined; });
}
