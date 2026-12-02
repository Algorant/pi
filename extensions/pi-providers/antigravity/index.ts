import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { collapseSystemMessages, getCurrentSystemPrompt } from "@earendil-works/pi-ai";
import {
  createAssistantMessageEventStream,
  type AssistantMessage,
  type AssistantMessageEventStream,
  type Model,
  type SimpleStreamOptions,
  type TranscriptContext,
} from "@earendil-works/pi-ai/compat";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

type Rpc = { jsonrpc: "2.0"; id?: number; method?: string; params?: any; result?: any; error?: any };
type Pending = { resolve(value: any): void; reject(error: Error): void };
type Managed = { child: ChildProcessWithoutNullStreams; sessionId: string; nextId: number; pending: Map<number, Pending>; buffer: string; closed: boolean; stream?: AssistantMessageEventStream; message?: AssistantMessage; promptCount: number; proofPath: string; instructions: string };

const PROVIDER = "google-antigravity";
const MODEL_ID = "gemini-4-neon-high";
const API = "google-antigravity-acp";
const MANAGED = new Map<string, Managed>();
let activePiSession: string | undefined;

function makeMessage(model: Model<any>): AssistantMessage {
  return {
    role: "assistant", content: [], api: model.api, provider: model.provider, model: model.id,
    ...(model.name ? { name: model.name } : {}),
    usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
    stopReason: "stop", timestamp: Date.now(),
  };
}

function textPrompt(context: TranscriptContext): string {
  const user = [...context.messages].reverse().find((message) => message.role === "user");
  if (!user || user.role !== "user" || !Array.isArray(user.content)) throw new Error("Antigravity supports only a plain text user message in this candidate.");
  const text = user.content.filter((part) => part.type === "text").map((part) => part.text).join("");
  if (!text || user.content.some((part) => part.type !== "text")) throw new Error("Antigravity candidate accepts non-empty text-only prompts.");
  return text;
}

function send(managed: Managed, message: Rpc): void {
  if (managed.closed || !managed.child.stdin.writable) throw new Error("agy ACP process is not available.");
  managed.child.stdin.write(`${JSON.stringify(message)}\n`);
}

function request(managed: Managed, method: string, params: unknown): Promise<any> {
  const id = managed.nextId++;
  return new Promise((resolve, reject) => {
    managed.pending.set(id, { resolve, reject });
    send(managed, { jsonrpc: "2.0", id, method, params });
  });
}

function close(managed: Managed): void {
  if (managed.closed) return;
  managed.closed = true;
  for (const pending of managed.pending.values()) pending.reject(new Error("agy ACP process closed."));
  managed.pending.clear();
  managed.child.kill();
}

function proof(path: string, data: Record<string, unknown>): void {
  appendFileSync(path, `${JSON.stringify({ at: new Date().toISOString(), ...data })}\n`, { mode: 0o600 });
}

function launch(sessionKey: string, instructions: string): Managed {
  const root = process.env.PI_CODING_AGENT_DIR;
  if (!root) throw new Error("Antigravity candidate requires an isolated PI_CODING_AGENT_DIR.");
  const home = join(root, "antigravity");
  const configDir = join(home, "antigravity-cli");
  mkdirSync(configDir, { recursive: true, mode: 0o700 });
  const settingsPath = join(configDir, "settings.json");
  if (existsSync(settingsPath)) {
    const settings = JSON.parse(readFileSync(settingsPath, "utf8"));
    if (settings.useG1Credits !== false) throw new Error("Existing isolated Antigravity state does not disable G1 credits; use a fresh candidate directory.");
  } else {
    // This is written before agy starts; credits are disabled and plan quota is selected.
    writeFileSync(settingsPath, JSON.stringify({ useG1Credits: false }), { mode: 0o600 });
  }
  const proofPath = join(home, "candidate-proof.jsonl");
  proof(proofPath, { event: "credits-disabled-before-spawn", useG1Credits: false, quota: "plan" });
  const child = spawn("agy", ["acp", "--gemini-dir", home], {
    cwd: process.cwd(),
    stdio: ["pipe", "pipe", "pipe"],
    env: { ...process.env, AGY_CLI_DISABLE_AUTO_UPDATE: "1" },
  });
  const managed: Managed = { child, sessionId: "", nextId: 1, pending: new Map(), buffer: "", closed: false, promptCount: 0, proofPath, instructions };
  proof(proofPath, { event: "process-spawn-requested", pid: child.pid, piSession: sessionKey, provider: PROVIDER, model: MODEL_ID });
  child.on("spawn", () => proof(proofPath, { event: "process-started", pid: child.pid }));
  child.on("error", (error) => {
    proof(proofPath, { event: "process-error", name: error.name });
    managed.closed = true;
    for (const pending of managed.pending.values()) pending.reject(new Error(`Could not start agy ACP: ${error.message}`));
    managed.pending.clear();
  });
  child.stdout.on("data", (chunk: Buffer) => {
    managed.buffer += chunk.toString();
    for (;;) {
      const newline = managed.buffer.indexOf("\n");
      if (newline < 0) break;
      const line = managed.buffer.slice(0, newline).trim();
      managed.buffer = managed.buffer.slice(newline + 1);
      if (!line) continue;
      let message: Rpc;
      try { message = JSON.parse(line) as Rpc; } catch { continue; }
      if (message.id !== undefined && !message.method) {
        const item = managed.pending.get(message.id);
        if (!item) continue;
        managed.pending.delete(message.id);
        message.error ? item.reject(new Error(String(message.error.message || "agy ACP request failed"))) : item.resolve(message.result);
      } else if (message.method === "session/update") {
        const update = message.params?.update;
        if (update?.sessionUpdate === "agent_message_chunk" && managed.stream && managed.message) {
          const text = update.content?.text || "";
          if (!managed.message.content.length) {
            managed.message.content.push({ type: "text", text: "" });
            managed.stream.push({ type: "text_start", contentIndex: 0, partial: managed.message });
          }
          if (managed.message.content[0]?.type === "text") managed.message.content[0].text += text;
          managed.stream.push({ type: "text_delta", contentIndex: 0, delta: text, partial: managed.message });
        }
      } else if (message.method === "session/request_permission") {
        // Reject every ACP permission request. This is not a sandbox: agy's built-in reads may not request permission.
        const rejectOption = message.params?.options?.find((option: any) => option.kind === "reject_once");
        if (!rejectOption) send(managed, { jsonrpc: "2.0", id: message.id, error: { code: -32000, message: "ACP permission request has no reject option." } });
        else send(managed, { jsonrpc: "2.0", id: message.id, result: { outcome: { outcome: "selected", optionId: rejectOption.optionId } } });
      } else if (message.id !== undefined) {
        send(managed, { jsonrpc: "2.0", id: message.id, error: { code: -32601, message: "unsupported ACP request" } });
      }
    }
  });
  child.on("close", (code, signal) => {
    proof(proofPath, { event: "process-exited", code, signal, promptCount: managed.promptCount });
    managed.closed = true;
    for (const pending of managed.pending.values()) pending.reject(new Error("agy ACP process exited."));
    managed.pending.clear();
    if (MANAGED.get(sessionKey) === managed) MANAGED.delete(sessionKey);
  });
  child.stderr.on("data", () => {});
  MANAGED.set(sessionKey, managed);
  return managed;
}

async function ensureSession(managed: Managed): Promise<void> {
  if (managed.sessionId) return;
  await request(managed, "initialize", {
    protocolVersion: 1,
    clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
    clientInfo: { name: "Pi", title: "Pi", version: "1" },
  });
  const session = await request(managed, "session/new", { cwd: process.cwd(), mcpServers: [] });
  managed.sessionId = session.sessionId;
  proof(managed.proofPath, { event: "acp-session-created", sessionId: managed.sessionId });
  await request(managed, "session/set_config_option", { sessionId: managed.sessionId, configId: "model", value: MODEL_ID });
}

function streamSimple(model: Model<any>, context: TranscriptContext, options: SimpleStreamOptions): AssistantMessageEventStream {
  const stream = createAssistantMessageEventStream();
  const message = makeMessage(model);
  const sessionKey = activePiSession;
  if (!sessionKey) throw new Error("Antigravity provider has no active Pi session.");
  const prompt = textPrompt(context);
  const transcript = collapseSystemMessages(context);
  const instructions = getCurrentSystemPrompt(transcript.messages);
  if (!instructions.trim()) throw new Error("Antigravity requires Pi's non-empty system prompt.");
  let managed = MANAGED.get(sessionKey);
  if (managed && managed.instructions !== instructions) {
    proof(managed.proofPath, { event: "session-replaced", sessionId: managed.sessionId, reason: "system-prompt-changed" });
    close(managed);
    managed = undefined;
  }
  managed ??= launch(sessionKey, instructions);
  const abort = () => close(managed);
  options.signal?.addEventListener("abort", abort, { once: true });
  void (async () => {
    try {
      await ensureSession(managed);
      managed.stream = stream;
      managed.message = message;
      stream.push({ type: "start", partial: message });
      const instructionsIncluded = managed.promptCount === 0;
      const instructionBytes = Buffer.byteLength(instructions, "utf8");
      const instructionsHash = createHash("sha256").update(instructions).digest("hex").slice(0, 12);
      const text = instructionsIncluded
        ? `Pi's session instructions:\n\n${instructions}\n\nUser message:\n\n${prompt}`
        : prompt;
      managed.promptCount += 1;
      proof(managed.proofPath, {
        event: "prompt-sent",
        sessionId: managed.sessionId,
        promptCount: managed.promptCount,
        instructionsIncluded,
        instructionsBytes: instructionBytes,
        instructionsHash,
        metaUsed: false,
      });
      await request(managed, "session/prompt", { sessionId: managed.sessionId, prompt: [{ type: "text", text }] });
      if (message.content[0]?.type === "text") stream.push({ type: "text_end", contentIndex: 0, content: message.content[0].text, partial: message });
      stream.push({ type: "done", reason: "stop", message });
    } catch (error) {
      message.stopReason = options.signal?.aborted ? "aborted" : "error";
      message.errorMessage = error instanceof Error ? error.message : String(error);
      stream.push({ type: "error", reason: message.stopReason, error: message });
    } finally {
      managed.stream = undefined;
      managed.message = undefined;
      options.signal?.removeEventListener("abort", abort);
      stream.end();
    }
  })();
  return stream;
}

export default function registerAntigravity(pi: ExtensionAPI): void {
  pi.on("session_start", (_event, ctx) => { activePiSession = ctx.sessionManager.getSessionId(); });
  pi.on("session_shutdown", () => {
    for (const managed of MANAGED.values()) {
      proof(managed.proofPath, { event: "teardown-requested", sessionId: managed.sessionId, promptCount: managed.promptCount });
      close(managed);
    }
    MANAGED.clear();
    activePiSession = undefined;
  });
  pi.registerProvider(PROVIDER, {
    name: "Google Antigravity (Neon candidate)",
    baseUrl: "agy-acp://local",
    apiKey: "agy-acp",
    api: API,
    models: [{
      id: MODEL_ID,
      name: "Neon",
      reasoning: false,
      input: ["text"],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      contextWindow: 1000000,
      maxTokens: 64000,
    }],
    streamSimple,
  });
}
