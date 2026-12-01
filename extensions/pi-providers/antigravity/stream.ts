import {
	createAssistantMessageEventStream,
	getCurrentSystemPrompt,
	getCurrentTools,
	type AssistantMessage,
	type AssistantMessageEventStream,
	type Model,
	type SimpleStreamOptions,
	type TextContent,
	type ThinkingContent,
	type ToolCall,
	type TranscriptContext,
	type Usage,
} from "@earendil-works/pi-ai";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { AGY_OWNS_AUTH } from "./agy.ts";
import { AntigravityHost, effortFor } from "./host.ts";
import { API_ID, PROVIDER_ID } from "./identity.ts";
import { publishQuotaAfterTurn } from "./quota/index.ts";

function emptyUsage(): Usage {
	return { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };
}

function createOutput(model: Model<"antigravity-acp">): AssistantMessage {
	return {
		role: "assistant",
		content: [],
		api: API_ID,
		provider: PROVIDER_ID,
		model: model.id,
		usage: emptyUsage(),
		stopReason: "pending",
		timestamp: Date.now(),
	};
}

/** Emits Pi content events and keeps the assistant message in step with them. */
class EventWriter {
	readonly #stream: AssistantMessageEventStream;
	readonly #output: AssistantMessage;
	#started = false;
	#active: { kind: "text" | "thinking"; index: number } | undefined;

	constructor(stream: AssistantMessageEventStream, output: AssistantMessage) {
		this.#stream = stream;
		this.#output = output;
	}

	start(): void {
		if (this.#started) return;
		this.#started = true;
		this.#stream.push({ type: "start", partial: this.#output });
	}

	#endActive(): void {
		const active = this.#active;
		if (!active) return;
		this.#active = undefined;
		const block = this.#output.content[active.index];
		if (active.kind === "text") {
			this.#stream.push({ type: "text_end", contentIndex: active.index, content: (block as TextContent).text, partial: this.#output });
		} else {
			this.#stream.push({ type: "thinking_end", contentIndex: active.index, content: (block as ThinkingContent).thinking, partial: this.#output });
		}
	}

	#ensure(kind: "text" | "thinking"): number {
		if (this.#active?.kind === kind) return this.#active.index;
		this.#endActive();
		this.start();
		const block: TextContent | ThinkingContent = kind === "text" ? { type: "text", text: "" } : { type: "thinking", thinking: "" };
		this.#output.content.push(block);
		const index = this.#output.content.length - 1;
		this.#active = { kind, index };
		this.#stream.push(kind === "text"
			? { type: "text_start", contentIndex: index, partial: this.#output }
			: { type: "thinking_start", contentIndex: index, partial: this.#output });
		return index;
	}

	text(delta: string): void {
		if (!delta) return;
		const index = this.#ensure("text");
		const block = this.#output.content[index] as TextContent;
		block.text += delta;
		this.#stream.push({ type: "text_delta", contentIndex: index, delta, partial: this.#output });
	}

	thinking(delta: string): void {
		if (!delta) return;
		const index = this.#ensure("thinking");
		const block = this.#output.content[index] as ThinkingContent;
		block.thinking += delta;
		this.#stream.push({ type: "thinking_delta", contentIndex: index, delta, partial: this.#output });
	}

	toolCall(call: { id: string; name: string; arguments: Record<string, unknown> }): void {
		this.#endActive();
		this.start();
		const toolCall: ToolCall = { type: "toolCall", id: call.id, name: call.name, arguments: call.arguments };
		this.#output.content.push(toolCall);
		const index = this.#output.content.length - 1;
		this.#stream.push({ type: "toolcall_start", contentIndex: index, partial: this.#output });
		this.#stream.push({ type: "toolcall_delta", contentIndex: index, delta: JSON.stringify(call.arguments), partial: this.#output });
		this.#stream.push({ type: "toolcall_end", contentIndex: index, toolCall, partial: this.#output });
	}

	finish(usage: Usage, stopReason: "stop" | "length" | "toolUse"): void {
		this.#endActive();
		this.start();
		this.#output.usage = usage;
		this.#output.stopReason = stopReason;
		this.#stream.push({ type: "done", reason: stopReason, message: this.#output });
	}

	fail(reason: "error" | "aborted", message: string, usage: Usage): void {
		this.#endActive();
		this.#started = true;
		this.#output.usage = usage;
		this.#output.stopReason = reason;
		this.#output.errorMessage = message;
		this.#stream.push({ type: "error", reason, error: this.#output });
	}
}

/** One Antigravity conversation per Pi conversation, keyed by Pi's session id. */
const hosts = new Map<string, AntigravityHost>();

function hostFor(sessionId: string | undefined): AntigravityHost {
	const key = sessionId ?? "default";
	const existing = hosts.get(key);
	if (existing) return existing;
	const host = new AntigravityHost();
	hosts.set(key, host);
	return host;
}

/** Release every agy process this Pi owns. */
export function closeAntigravityHosts(): void {
	for (const host of hosts.values()) host.reset();
	hosts.clear();
}

export function createAntigravityStream(pi: ExtensionAPI) {
	const stream = (
		model: Model<"antigravity-acp">,
		context: TranscriptContext,
		options?: SimpleStreamOptions,
	): AssistantMessageEventStream => {
		const events = createAssistantMessageEventStream();
		const output = createOutput(model);
		const writer = new EventWriter(events, output);
		void (async () => {
			try {
				// The stored marker only means agy is signed in; agy itself holds the account and
				// performs every Google call, so nothing here is ever treated as a Google credential.
				if (options?.apiKey !== AGY_OWNS_AUTH) throw new Error("Antigravity is not set up; run /login google-antigravity");
				const host = hostFor(options.sessionId);
				writer.start();
				const result = await host.turn({
					messages: context.messages,
					systemPrompt: getCurrentSystemPrompt(context.messages),
					tools: getCurrentTools(context.messages),
					agyModel: model.id,
					effort: effortFor(options.reasoning),
					cwd: (options as { cwd?: string }).cwd ?? process.cwd(),
					signal: options.signal,
					emit: {
						text: (delta) => writer.text(delta),
						thinking: (delta) => writer.thinking(delta),
						toolCall: (call) => writer.toolCall(call),
					},
				});
				if (result.kind === "toolUse") {
					writer.finish(result.usage, "toolUse");
					return;
				}
				if (result.kind === "aborted") {
					writer.fail("aborted", "Antigravity request was aborted", result.usage);
					return;
				}
				if (result.kind === "error") {
					writer.fail("error", result.errorMessage, result.usage);
					return;
				}
				writer.finish(result.usage, result.stopReason);
				publishQuotaAfterTurn(pi);
			} catch (error) {
				writer.fail("error", error instanceof Error ? error.message : String(error), emptyUsage());
			}
		})();
		return events;
	};
	return stream;
}
