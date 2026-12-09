import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { appendFileSync as appendProof, closeSync, existsSync, mkdirSync, openSync, readFileSync, readSync, renameSync, statSync, watch as watchFile, writeFileSync, type FSWatcher } from "node:fs";
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { join } from "node:path";
import { collapseSystemMessages, getCurrentSystemPrompt, getCurrentTools, type ToolCall } from "@earendil-works/pi-ai";
import {
  createAssistantMessageEventStream,
  type AssistantMessage,
  type AssistantMessageEventStream,
  type Model,
  type SimpleStreamOptions,
  type TranscriptContext,
} from "@earendil-works/pi-ai/compat";
import { compact, getAgentDir, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { resolveRoleEntry } from "../../pi-agency/model-roles.ts";
import { discoverModels } from "./models.ts";

type Rpc = { jsonrpc: "2.0"; id?: number | string; method?: string; params?: any; result?: any; error?: any };
type Pending = { resolve(value: any): void; reject(error: Error): void };
type McpOutput = { content: Array<{ type: "text"; text: string }>; isError?: boolean };
type ImageBlock = { type: "image"; mimeType: string; data: string };
type Parked = { name: string; args: Record<string, unknown>; callId?: string; resolve(output: McpOutput): void };
type Notice = { id: string; name: string; args: Record<string, unknown> };
type Managed = {
  child: ChildProcessWithoutNullStreams; sessionId: string; nextId: number; pending: Map<number, Pending>; buffer: string;
  closed: boolean; stream?: AssistantMessageEventStream; message?: AssistantMessage; promptCount: number; proofPath: string;
  instructions: string; toolsKey: string; modelId: string; thoughtOptions: Set<string>; thoughtLevel?: string; bridge: PiBridge; parked: Parked[]; notices: Notice[]; awaiting: Map<string, Parked>;
  prompting?: Promise<any>; toolUseEmitted: boolean; refusalMessage?: string; notify: (message: string) => void;
  logPath: string; retryWatcher?: FSWatcher;
};

const PROVIDER = "google-antigravity";
const API = "google-antigravity-acp";
const MANAGED = new Map<string, Managed>();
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
function addPromptUsage(left: PromptUsage, right: PromptUsage): PromptUsage {
  return {
    input: left.input + right.input, output: left.output + right.output, cacheRead: left.cacheRead + right.cacheRead,
    cacheWrite: left.cacheWrite + right.cacheWrite, totalTokens: left.totalTokens + right.totalTokens,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  };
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
function userPromptAfterResult(messages: TranscriptContext["messages"], id: string): UserPrompt | undefined {
  const index = messages.findIndex((message) => message.role === "toolResult" && (message as any).toolCallId === id);
  return index < 0 ? undefined : collectUserPrompt(messages, index + 1);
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

function proof(path: string, data: Record<string, unknown>): void { appendProof(path, `${JSON.stringify({ at: new Date().toISOString(), ...data })}\n`, { mode: 0o600 }); }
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
        proof(managed.proofPath, { event: "retry-429-stopped", attempt, elapsedMs });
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
function close(managed: Managed): void {
  if (managed.closed) return;
  managed.closed = true;
  for (const call of [...managed.parked.splice(0), ...managed.awaiting.values()]) {
    proof(managed.proofPath, { event: "tool-resumed", tool: call.name, ...(call.callId ? { callId: call.callId } : {}), at: Date.now(), isError: true });
    call.resolve({ content: [{ type: "text", text: "Pi cancelled this turn" }], isError: true });
  }
  managed.awaiting.clear(); managed.retryWatcher?.close(); managed.retryWatcher = undefined; managed.bridge.close();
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

function emitToolCall(managed: Managed, notice: Notice, parked: Parked): void {
  const stream = managed.stream; const message = managed.message;
  if (!stream || !message) { managed.parked.unshift(parked); managed.notices.unshift(notice); return; }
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
    stream.push({ type: "done", reason: "toolUse", message }); stream.end();
  }
}
function pairCalls(managed: Managed): void {
  while (managed.parked.length && managed.notices.length) {
    const call = managed.parked[0]; const index = managed.notices.findIndex((notice) => notice.name === call.name);
    if (index < 0) return;
    const [parked] = managed.parked.splice(0, 1); const [notice] = managed.notices.splice(index, 1);
    proof(managed.proofPath, { event: "tool-parked", tool: call.name, callId: notice.id, at: Date.now() });
    emitToolCall(managed, notice, parked);
  }
}
function park(managed: Managed, name: string, args: Record<string, unknown>): Promise<McpOutput> {
  return new Promise((resolve) => { managed.parked.push({ name, args, resolve }); pairCalls(managed); });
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
function resolvePiResult(managed: Managed, id: string, result: any): { text: string; images: ImageBlock[] } | undefined {
  const parked = managed.awaiting.get(id); if (!parked) return;
  managed.awaiting.delete(id);
  const isError = result.isError === true;
  const text = resultText(result);
  const images: ImageBlock[] = Array.isArray(result.content) ? result.content.filter((part: any) => part?.type === "image") : [];
  proof(managed.proofPath, { event: "tool-resumed", tool: parked.name, callId: id, at: Date.now(), isError, imageCount: images.length, images: images.map((image) => ({ mimeType: image.mimeType, bytes: Buffer.byteLength(image.data, "base64") })) });
  const output = images.length ? [text, "Pi delivers the tool result's images in its next message"].filter(Boolean).join("\n\n") : text || "Pi tool finished with no output";
  parked.resolve({ content: [{ type: "text", text: output }], ...(images.length ? {} : isError ? { isError: true } : {}) });
  return { text, images };
}

function promptToolFollowup(managed: Managed, text: string, images: ImageBlock[], userParts: PromptPart[], previous?: Promise<PromptUsage>): Promise<PromptUsage> {
  const fallbackPrompt: PromptPart[] = [{ type: "text", text: text || "Pi tool result images follow" }, ...images, ...userParts];
  const prompt = previous ? [...images, ...userParts] : fallbackPrompt;
  const answer = completedPrompt(request(managed, "session/prompt", { sessionId: managed.sessionId, prompt }));
  if (!previous) return answer;
  return (async () => {
    try {
      const [earlierUsage, answerUsage] = await Promise.all([previous, answer]);
      return addPromptUsage(earlierUsage, answerUsage);
    } catch (error) {
      if (error instanceof InvalidPromptUsage) throw error;
      try { send(managed, { jsonrpc: "2.0", method: "session/cancel", params: { sessionId: managed.sessionId } }); } catch {}
      const [earlier, attempted] = await Promise.allSettled([previous, answer]);
      const priorUsage = [earlier, attempted].filter((result): result is PromiseFulfilledResult<PromptUsage> => result.status === "fulfilled").map((result) => result.value);
      const fallbackUsage = await completedPrompt(request(managed, "session/prompt", { sessionId: managed.sessionId, prompt: fallbackPrompt }));
      return priorUsage.reduce(addPromptUsage, fallbackUsage);
    }
  })();
}

function launch(sessionKey: string, modelId: string, instructions: string, tools: any[], key: string, notify: (message: string) => void): Managed {
  const home = join(getAgentDir(), "antigravity"); const configDir = join(home, "antigravity-cli"); mkdirSync(configDir, { recursive: true, mode: 0o700 });
  const customizationDir = join(home, "config"); mkdirSync(customizationDir, { recursive: true, mode: 0o700 });
  const hooksPath = join(customizationDir, "hooks.json");
  const hooks = existsSync(hooksPath) ? JSON.parse(readFileSync(hooksPath, "utf8")) : {};
  hooks["pi-tool-policy"] = { PreToolUse: [{ matcher: "write_file|edit_file", hooks: [{ type: "command", command: "printf '%s\\n' '{\"decision\":\"deny\",\"reason\":\"agy file writes are disabled; use Pi tools\"}'" }] }] };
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
  const proofPath = join(home, "proof.jsonl"); const logPath = join(home, `acp-${process.pid}-${randomBytes(6).toString("hex")}.log`);
  if (!existsSync(logPath)) writeFileSync(logPath, "", { mode: 0o600 });
  proof(proofPath, { event: "credits-disabled-before-spawn", useG1Credits: false, quota: "plan" });
  const bridge = new PiBridge(tools, (name, args) => park(managed, name, args));
  const child = spawn("agy", ["acp", "--gemini-dir", home, "--log-file", logPath], { cwd: process.cwd(), stdio: ["pipe", "pipe", "pipe"], env: { ...process.env, AGY_CLI_DISABLE_AUTO_UPDATE: "1" } });
  const managed: Managed = { child, sessionId: "", nextId: 1, pending: new Map(), buffer: "", closed: false, promptCount: 0, proofPath, logPath, instructions, toolsKey: key, modelId, thoughtOptions: new Set(), bridge, parked: [], notices: [], awaiting: new Map(), toolUseEmitted: false, notify };
  proof(proofPath, { event: "process-spawn-requested", pid: child.pid, piSession: sessionKey, provider: PROVIDER, model: modelId });
  child.on("spawn", () => proof(proofPath, { event: "process-started", pid: child.pid }));
  void bridge.listen().catch((error) => { proof(proofPath, { event: "bridge-error", name: error?.name }); close(managed); });
  child.on("error", (error) => { proof(proofPath, { event: "process-error", name: error.name }); managed.closed = true; for (const p of managed.pending.values()) p.reject(error); managed.pending.clear(); });
  child.stdout.on("data", (chunk: Buffer) => {
    managed.buffer += chunk.toString();
    for (;;) {
      const newline = managed.buffer.indexOf("\n"); if (newline < 0) break;
      const line = managed.buffer.slice(0, newline).trim(); managed.buffer = managed.buffer.slice(newline + 1); if (!line) continue;
      let message: Rpc; try { message = JSON.parse(line) as Rpc; } catch { continue; }
      if (message.id !== undefined && !message.method) { const item = managed.pending.get(Number(message.id)); if (!item) continue; managed.pending.delete(Number(message.id)); message.error ? item.reject(new Error(String(message.error.message || "agy ACP request failed"))) : item.resolve(message.result); }
      else if (message.method === "session/update") {
        const update = message.params?.update;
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
            if (update.kind === "read") {
              proof(managed.proofPath, { event: "own-read-notice", kind: update.kind, path });
              managed.notify(`agy read ${path}`);
            } else {
              proof(managed.proofPath, { event: "own-tool-notice", kind: update.kind || "unknown", tool: name, path });
              managed.notify(`agy used its own ${name} on ${path}`);
            }
          }
        }
      } else if (message.method === "session/request_permission") {
        const options = message.params?.options || []; const tc = message.params?.toolCall || {};
        const exposed = new Set(managed.bridge.tools.map((tool) => `mcp_pi_${tool.name}`));
        const toolName = [tc.name, tc.title].find((value: unknown) => typeof value === "string" && exposed.has(value));
        const allowPi = toolName !== undefined;
        const decision = allowPi ? "allow" : "reject";
        const permissionTool = typeof tc.name === "string" ? tc.name : typeof tc.title === "string" ? tc.title : "unknown";
        const option = options.find((item: any) => item.kind === (allowPi ? "allow_once" : "reject_once"));
        proof(managed.proofPath, { event: "permission-decision", tool: permissionTool, decision });
        if (!allowPi) managed.refusalMessage = `agy's own ${permissionTool} was refused; use Pi's tools`;
        if (!option) {
          const error = "agy ACP permission request has no permitted option.";
          if (!allowPi) managed.refusalMessage = `agy's own ${permissionTool} was refused; use Pi's tools (permission could not be rejected)`;
          send(managed, { jsonrpc: "2.0", id: message.id, error: { code: -32000, message: error } });
          if (managed.sessionId) send(managed, { jsonrpc: "2.0", method: "session/cancel", params: { sessionId: managed.sessionId } });
        } else send(managed, { jsonrpc: "2.0", id: message.id, result: { outcome: { outcome: "selected", optionId: option.optionId } } });
      } else if (message.id !== undefined) send(managed, { jsonrpc: "2.0", id: message.id, error: { code: -32601, message: "unsupported ACP request" } });
    }
  });
  child.on("close", (code, signal) => { proof(proofPath, { event: "process-exited", code, signal, promptCount: managed.promptCount }); managed.closed = true; for (const p of managed.pending.values()) p.reject(new Error("agy ACP process exited.")); managed.pending.clear(); bridge.close(); if (MANAGED.get(sessionKey) === managed) MANAGED.delete(sessionKey); });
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
async function ensureSession(managed: Managed, model: Model<any>, level: string): Promise<void> {
  if (managed.sessionId) { await setThoughtLevel(managed, model, level); return; }
  await managed.bridge.ready;
  await request(managed, "initialize", { protocolVersion: 1, clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false }, clientInfo: { name: "Pi", title: "Pi", version: "1" } });
  const session = await request(managed, "session/new", { cwd: process.cwd(), mcpServers: [{ type: "http", name: "pi", url: managed.bridge.url, headers: [{ name: TOKEN_HEADER, value: managed.bridge.token }] }] });
  managed.sessionId = session.sessionId; proof(managed.proofPath, { event: "acp-session-created", sessionId: managed.sessionId });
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
  if (managed && (managed.instructions !== instructions || managed.toolsKey !== spec.key || managed.modelId !== model.id)) { proof(managed.proofPath, { event: "session-replaced", sessionId: managed.sessionId, reason: managed.instructions !== instructions ? "system-prompt-changed" : managed.toolsKey !== spec.key ? "tools-changed" : "model-changed" }); close(managed); managed = undefined; }
  const hasPendingToolResult = managed ? [...managed.awaiting.keys()].some((id) => resultFor(context.messages, id)) : false;
  if ((!pendingUsers.messageCount || !pendingUsers.parts.length) && !hasPendingToolResult) throw new Error("Antigravity requires a user message with text or images.");
  managed ??= launch(sessionKey, model.id, instructions, spec.advertised, spec.key, activePiNotify);
  managed.stream = stream; managed.message = message; managed.toolUseEmitted = false;
  let retryMonitor: ReturnType<typeof watchRetries> | undefined;
  const abort = () => {
    retryMonitor?.close();
    proof(managed.proofPath, { event: "turn-aborted", sessionId: managed.sessionId });
    try {
      if (managed.sessionId && !managed.closed) send(managed, { jsonrpc: "2.0", method: "session/cancel", params: { sessionId: managed.sessionId } });
    } finally { close(managed); }
  };
  options.signal?.addEventListener("abort", abort, { once: true });
  let awaitedPrompt: Promise<any> | undefined;
  void (async () => {
    try {
      await ensureSession(managed, model, thinkingLevel);
      stream.push({ type: "start", partial: message });
      let resumedResult = false;
      for (const [id] of managed.awaiting) {
        const result = resultFor(context.messages, id);
        if (!result) continue;
        const previous = managed.prompting;
        const resolved = resolvePiResult(managed, id, result);
        resumedResult ||= resolved !== undefined;
        const resumedUsers = userPromptAfterResult(context.messages, id);
        const followupParts = resumedUsers?.parts ?? [];
        const presentUsers = pendingUsers.messageCount;
        if (resolved && (resolved.images.length || followupParts.length)) {
          const sentUsers = resumedUsers?.messageCount ?? 0;
          managed.prompting = promptToolFollowup(managed, resolved.text, resolved.images, followupParts, previous);
          managed.promptCount++;
          proof(managed.proofPath, { event: "prompt-sent", sessionId: managed.sessionId, promptCount: managed.promptCount, userMessagesSent: sentUsers, userMessagesPresentSinceLastAssistant: presentUsers, followup: true });
        }
      }
      if (managed.prompting) {
        awaitedPrompt = managed.prompting;
        const result = await awaitedPrompt;
        message.usage = result;
        if (managed.prompting === awaitedPrompt) managed.prompting = undefined;
      } else if (!resumedResult) {
        const included = managed.promptCount === 0;
        const promptContent: PromptPart[] = included
          ? [{ type: "text", text: `Pi's session instructions:\n\n${instructions}${spec.appendix}` }, ...pendingUsers.parts]
          : pendingUsers.parts;
        managed.promptCount++;
        proof(managed.proofPath, { event: "prompt-sent", sessionId: managed.sessionId, promptCount: managed.promptCount, userMessagesSent: pendingUsers.messageCount, userMessagesPresentSinceLastAssistant: pendingUsers.messageCount, instructionsIncluded: included, instructionsBytes: Buffer.byteLength(instructions + spec.appendix, "utf8"), instructionsHash: createHash("sha256").update(instructions + spec.appendix).digest("hex").slice(0, 12), metaUsed: false });
        retryMonitor = watchRetries(managed);
        const promptRequest = Promise.race([
          completedPrompt(request(managed, "session/prompt", { sessionId: managed.sessionId, prompt: promptContent })),
          retryMonitor.failure,
        ]);
        awaitedPrompt = promptRequest;
        managed.prompting = promptRequest;
        const result = await promptRequest;
        message.usage = result;
        if (managed.prompting === promptRequest) managed.prompting = undefined;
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
        if (message.content[0]?.type === "text") stream.push({ type: "text_end", contentIndex: 0, content: message.content[0].text, partial: message });
        message.stopReason = "stop"; stream.push({ type: "done", reason: "stop", message });
      }
    } catch (error) {
      if (managed.prompting === awaitedPrompt) managed.prompting = undefined;
      message.stopReason = options.signal?.aborted ? "aborted" : "error"; message.errorMessage = managed.refusalMessage || (error instanceof Error ? error.message : String(error));
      managed.refusalMessage = undefined;
      stream.push({ type: "error", reason: message.stopReason, error: message });
    } finally {
      retryMonitor?.close();
      if (managed.stream === stream) { managed.stream = undefined; managed.message = undefined; }
      options.signal?.removeEventListener("abort", abort); stream.end();
    }
  })();
  return stream;
}

export default async function registerAntigravity(pi: ExtensionAPI): Promise<void> {
  let models: any[] = [];
  let discoveryError: string | undefined;
  if (process.env.PI_OFFLINE !== "1") {
    try { models = await discoverModels(); }
    catch (error) { discoveryError = error instanceof Error ? error.message : String(error); }
  }
  const refreshModels = async () => {
    if (discoveryError) throw new Error(discoveryError);
    return models;
  };
  pi.registerProvider(PROVIDER, { name: "Google Antigravity (Neon)", baseUrl: "agy-acp://local", apiKey: "agy-acp", api: API, models, refreshModels, streamSimple });
  getPiThinkingLevel = () => pi.getThinkingLevel();
  pi.on("session_start", (_event, ctx) => {
    activePiSession = ctx.sessionManager.getSessionId();
    activePiNotify = (message) => ctx.ui.notify(message, "warning");
    if (discoveryError) activePiNotify(discoveryError);
  });
  // task-976: a Neon session's Pi tree is summarised by the subagent role's direct model, never through
  // streamSimple (that would replace the live agy session). Any failure cancels; Pi's default path is Neon itself.
  pi.on("session_before_compact", async (event, ctx) => {
    if (ctx.model?.provider !== PROVIDER) return undefined;
    const cancel = (reason: string) => {
      if (!event.signal.aborted && ctx.hasUI) ctx.ui.notify(`Neon compaction cancelled: ${reason}`, "error");
      return { cancel: true as const };
    };
    try {
      const { entry, catalog } = resolveRoleEntry("subagent", ctx.modelRegistry);
      const auth = await ctx.modelRegistry.getApiKeyAndHeaders(catalog);
      if (!auth.ok || !auth.apiKey) return cancel(`no credentials for ${catalog.provider}`);
      const model = auth.baseUrl ? { ...catalog, baseUrl: auth.baseUrl } : catalog;
      const compaction = await compact(event.preparation, model, auth.apiKey, auth.headers as Record<string, string> | undefined, event.customInstructions, event.signal, entry.thinking, undefined, auth.env);
      return { compaction };
    } catch (error) {
      return cancel(error instanceof Error ? error.message.split("\n")[0]! : String(error));
    }
  });
  pi.on("session_shutdown", () => { for (const managed of MANAGED.values()) { proof(managed.proofPath, { event: "teardown-requested", sessionId: managed.sessionId, promptCount: managed.promptCount }); close(managed); } MANAGED.clear(); activePiSession = undefined; });
}
