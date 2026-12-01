import type { Message, Tool, Usage } from "@earendil-works/pi-ai";
import { AcpClient, type AcpPermissionRequest, type AcpUpdate } from "./acp.ts";
import { BRIDGE_TOKEN_HEADER, ToolBridge, type McpContent, type McpToolOutput } from "./bridge.ts";
import { ensureAgyHome, removeSessionAgent, removeSessionArtifacts, writeSessionAgent } from "./agy.ts";
import { MCP_TOOL_PREFIX, THINKING_LEVELS, type AgyEffort } from "./identity.ts";

const TURN_START_TIMEOUT_MS = 90_000;
const CANCEL_TIMEOUT_MS = 5_000;
/**
 * agy keeps an MCP tool declaration only while the session's tool descriptions stay
 * inside its own budget: an oversized one is dropped before the model ever sees it
 * (codemode's 24 KB catalog was missing while every other Pi tool arrived). A tool over
 * this limit is still declared, with its opening bytes, and its full text is carried in
 * the ACP system prompt instead.
 */
const BRIDGE_DESCRIPTION_LIMIT = 4_000;

export type TurnUsage = Usage;

export type TurnResult =
	| { kind: "toolUse"; usage: TurnUsage }
	| { kind: "stop"; usage: TurnUsage; stopReason: "stop" | "length" }
	| { kind: "aborted"; usage: TurnUsage }
	| { kind: "error"; usage: TurnUsage; errorMessage: string };

export type TurnEmitter = {
	text(delta: string): void;
	thinking(delta: string): void;
	toolCall(call: { id: string; name: string; arguments: Record<string, unknown> }): void;
};

export type TurnInput = {
	messages: readonly Message[];
	systemPrompt: string;
	tools: readonly Tool[];
	agyModel: string;
	effort: AgyEffort | undefined;
	cwd: string;
	signal?: AbortSignal;
	emit: TurnEmitter;
};

type ParkedCall = {
	name: string;
	args: Record<string, unknown>;
	toolCallId?: string;
	resolve(output: McpToolOutput): void;
};

type ParkedNotice = { toolCallId: string; name: string; args: Record<string, unknown> };

type LivePrompt = { generation: number; answer: Promise<unknown> };

/** What agy is told about a result Pi delivers in the prompt that follows the cancellation. */
const RESULT_FOLLOWS = "Pi delivers this tool result in its next message";
/** What agy is told about a call Pi never ran, because the turn that owed it ended first. */
const NO_RESULT = "Pi has no result for this call; the Pi turn that opened it already ended";

function emptyUsage(): TurnUsage {
	return { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function messageText(message: Message): string {
	const content = (message as { content?: unknown }).content;
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content
		.map((part) => (isRecord(part) && part.type === "text" && typeof part.text === "string" ? part.text : ""))
		.join("");
}

function messageImages(message: Message): Array<{ type: "image"; mimeType: string; data: string }> {
	const content = (message as { content?: unknown }).content;
	if (!Array.isArray(content)) return [];
	return content.flatMap((part) => {
		if (isRecord(part) && part.type === "image" && typeof part.data === "string" && typeof part.mimeType === "string") {
			return [{ type: "image" as const, mimeType: part.mimeType, data: part.data }];
		}
		return [];
	});
}

/** A tool description agy accepts, cut on a character boundary, pointing at its full text. */
function bridgedDescription(name: string, description: string | undefined): string {
	const text = description ?? "";
	if (Buffer.byteLength(text) <= BRIDGE_DESCRIPTION_LIMIT) return text;
	const head = Buffer.from(text).subarray(0, BRIDGE_DESCRIPTION_LIMIT).toString("utf8").replace(/\uFFFD+$/u, "");
	return `${head}\n\n[Description cut for the Antigravity bridge; the full description of ${name} is in the system prompt under "Full description: ${name}".]`;
}

/** Full descriptions of the tools agy will not accept in full, for the session's system prompt. */
function fullDescriptionBlocks(tools: readonly Tool[]): string {
	return tools
		.filter((tool) => Buffer.byteLength(tool.description ?? "") > BRIDGE_DESCRIPTION_LIMIT)
		.map((tool) => `### Full description: ${tool.name}\n${tool.description ?? ""}`)
		.join("\n\n");
}

type PromptBlock = { type: "text"; text: string } | { type: "image"; mimeType: string; data: string };

/** Blocks for messages Pi has not sent to agy yet, with role labels for replay. */
function promptBlocks(messages: readonly Message[]): PromptBlock[] {
	const blocks: PromptBlock[] = [];
	messages.forEach((message, index) => {
		const text = messageText(message);
		const images = messageImages(message);
		if (!text && images.length === 0) return;
		let label = "";
		if (message.role === "assistant") label = "Assistant: ";
		else if (message.role === "toolResult") label = `Tool result (${(message as { toolName?: string }).toolName ?? "tool"}): `;
		else if (message.role === "system") label = "System note: ";
		else if (index > 0) label = "User: ";
		if (text) blocks.push({ type: "text", text: label + text });
		for (const image of images) blocks.push(image);
	});
	return blocks;
}

/**
 * The tool result Pi ran for the parked call. Pi pairs a result with its call by id and
 * may append steering messages behind it in the same request, so the result is never
 * assumed to be the last message.
 */
function parkedResultIndex(messages: readonly Message[], toolCallId: string | undefined): number {
	if (!toolCallId) return -1;
	for (let index = messages.length - 1; index >= 0; index -= 1) {
		const message = messages[index];
		if (message.role === "toolResult" && (message as { toolCallId?: string }).toolCallId === toolCallId) return index;
	}
	return -1;
}

async function settledWithin(answer: Promise<unknown>, timeoutMs: number): Promise<boolean> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	const timeout = new Promise<boolean>((resolve) => {
		timer = setTimeout(() => resolve(false), timeoutMs);
		timer.unref?.();
	});
	try {
		return await Promise.race([answer.then(() => true, () => true), timeout]);
	} finally {
		if (timer) clearTimeout(timer);
	}
}

function toolResultOutput(message: Message): McpToolOutput {
	const isError = (message as { isError?: boolean }).isError === true;
	const content: McpContent[] = [];
	const text = messageText(message);
	const images = messageImages(message);
	if (text) content.push({ type: "text", text });
	if (images.length > 0) content.push({ type: "text", text: "Pi delivers the tool result's images in its next message" });
	if (!content.length) content.push({ type: "text", text: isError ? "Tool failed with no output" : "Tool finished with no output" });
	return { content, ...(isError ? { isError: true } : {}) };
}

function usageFrom(result: unknown): TurnUsage {
	const usage = emptyUsage();
	if (!isRecord(result) || !isRecord(result.usage)) return usage;
	const number = (value: unknown): number => (typeof value === "number" && Number.isFinite(value) ? value : 0);
	usage.input = number(result.usage.inputTokens);
	usage.output = number(result.usage.outputTokens);
	usage.cacheRead = number(result.usage.cachedReadTokens);
	usage.cacheWrite = number(result.usage.cachedWriteTokens);
	usage.reasoning = number(result.usage.thoughtTokens);
	usage.totalTokens = number(result.usage.totalTokens) || usage.input + usage.output;
	return usage;
}

/**
 * One Antigravity conversation per Pi conversation. agy runs the model and Pi runs every
 * tool: a bridge call parks the agy turn until Pi's next stream call supplies the result.
 */
export class AntigravityHost {
	#client: AcpClient | undefined;
	#bridge: ToolBridge | undefined;
	#agent: string | undefined;
	#sessionId: string | undefined;
	#transcriptKey: number | undefined;
	#systemPromptKey: string | undefined;
	#sentCount = 0;
	#configured: { model?: string; effort?: string } = {};
	/** agy's bridge calls not yet handed to Pi, oldest first. */
	#parked: ParkedCall[] = [];
	/** agy's tool_call updates not yet paired with a bridge call, oldest first. */
	#notices: ParkedNotice[] = [];
	/** The calls already handed to Pi as this Pi stream's tool use. */
	#awaiting: ParkedCall[] = [];
	#livePrompt: LivePrompt | undefined;
	#promptGeneration = 0;
	/** Bumped by every Pi stream call, so a timer cannot reset a newer turn's client. */
	#epoch = 0;
	#emit: TurnEmitter | undefined;
	#assistantText = "";
	#configOptions: Record<string, unknown>[] = [];

	async #ensureClient(cwd: string, tools: readonly Tool[]): Promise<AcpClient> {
		if (this.#client) return this.#client;
		await ensureAgyHome();
		const bridge = new ToolBridge(
			tools.map((tool) => ({ name: tool.name, description: bridgedDescription(tool.name, tool.description), inputSchema: tool.parameters })),
			(name, args) => this.#parkToolCall(name, args),
		);
		await bridge.listen();
		this.#bridge = bridge;
		try {
			this.#agent = await writeSessionAgent({ url: bridge.url, token: bridge.token, tokenHeader: BRIDGE_TOKEN_HEADER, tools: bridge.toolNames });
			this.#client = await AcpClient.start({
				cwd,
				agent: this.#agent,
				mcp: { url: bridge.url, token: bridge.token, tokenHeader: BRIDGE_TOKEN_HEADER },
				onUpdate: (update) => this.#onUpdate(update),
				onPermission: (request) => this.#onPermission(request),
			});
			return this.#client;
		} catch (error) {
			this.reset();
			throw error;
		}
	}

	#parkToolCall(name: string, args: Record<string, unknown>): Promise<McpToolOutput> {
		return new Promise<McpToolOutput>((resolve) => {
			this.#parked.push({ name, args, resolve });
			this.#handOverCalls();
		});
	}

	/**
	 * End the Pi stream as a tool use once bridge calls and agy's notices are in, as many as
	 * are ready: Pi runs a batch of tool calls from one stream call. The bridge and the
	 * notices are both in agy's order, so the oldest call takes the oldest notice of its name.
	 */
	#handOverCalls(): void {
		const emit = this.#emit;
		if (!emit) return;
		let handed = false;
		while (this.#parked.length > 0) {
			const call = this.#parked[0];
			const at = this.#notices.findIndex((notice) => notice.name === call.name);
			if (at < 0) break;
			const notice = this.#notices[at];
			this.#notices.splice(at, 1);
			this.#parked.shift();
			call.toolCallId = notice.toolCallId;
			this.#awaiting.push(call);
			emit.toolCall({ id: notice.toolCallId, name: call.name, arguments: call.args });
			handed = true;
		}
		if (!handed) return;
		this.#emit = undefined;
		this.#settle?.("toolUse");
	}

	#settle: ((kind: "toolUse" | "stop" | "length" | "abort" | "error", error?: string, usage?: TurnUsage) => void) | undefined;

	#onUpdate(update: AcpUpdate): void {
		if (update.sessionId !== this.#sessionId) return;
		const body = update.update;
		switch (body.sessionUpdate) {
			case "agent_message_chunk": {
				const content = body.content;
				if (isRecord(content) && content.type === "text" && typeof content.text === "string") {
					this.#assistantText += content.text;
					this.#emit?.text(content.text);
				}
				return;
			}
			case "agent_thought_chunk": {
				const content = body.content;
				if (isRecord(content) && content.type === "text" && typeof content.text === "string") this.#emit?.thinking(content.text);
				return;
			}
			case "tool_call": {
				const name = typeof body.name === "string" ? body.name : "";
				if (!name.startsWith(MCP_TOOL_PREFIX)) return;
				const toolCallId = typeof body.toolCallId === "string" ? body.toolCallId : "";
				if (!toolCallId) return;
				const args = isRecord(body.args) ? body.args : {};
				this.#notices.push({ toolCallId, name: name.slice(MCP_TOOL_PREFIX.length), args });
				this.#handOverCalls();
				return;
			}
			default:
				return;
		}
	}

	async #onPermission(request: AcpPermissionRequest): Promise<{ optionId: string } | "cancelled"> {
		const options = request.options ?? [];
		const allow = options.find((option) => option.kind === "allow_once")
			?? options.find((option) => option.kind === "allow_always")
			?? options.find((option) => option.optionId === "allow");
		if (!allow?.optionId) return "cancelled";
		return { optionId: allow.optionId };
	}

	async #configure(client: AcpClient, sessionId: string, model: string, effort: AgyEffort | undefined): Promise<void> {
		if (this.#configured.model !== model) {
			const result = await client.request("session/set_config_option", { sessionId, configId: "model", value: model }, TURN_START_TIMEOUT_MS);
			if (isRecord(result) && Array.isArray(result.configOptions)) this.#configOptions = result.configOptions.filter(isRecord);
			this.#configured.model = model;
			this.#configured.effort = undefined;
		}
		const advertised = this.#configOptions.find((option) => option.id === "thought_level");
		const values = isRecord(advertised) && Array.isArray(advertised.options)
			? advertised.options.flatMap((option) => (isRecord(option) && typeof option.value === "string" ? [option.value] : []))
			: [];
		if (effort && (values.length === 0 || values.includes(effort)) && this.#configured.effort !== effort) {
			await client.request("session/set_config_option", { sessionId, configId: "thought_level", value: effort }, TURN_START_TIMEOUT_MS);
			this.#configured.effort = effort;
		}
	}

	/** Run one Pi stream call against this conversation. */
	async turn(input: TurnInput): Promise<TurnResult> {
		const first = input.messages[0];
		const transcriptKey = first ? (first as { timestamp?: number }).timestamp ?? 0 : 0;
		if ((this.#transcriptKey !== undefined && this.#transcriptKey !== transcriptKey)
			|| (this.#systemPromptKey !== undefined && this.#systemPromptKey !== input.systemPrompt)) this.reset();
		this.#transcriptKey = transcriptKey;
		this.#systemPromptKey = input.systemPrompt;
		this.#epoch += 1;
		const epoch = this.#epoch;
		this.#emit = input.emit;

		const client = await this.#ensureClient(input.cwd, input.tools);
		if (!this.#sessionId) {
			const session = await client.newSession(input.cwd, this.#sessionAppendix(input.systemPrompt, input.tools));
			this.#sessionId = session.sessionId as string;
			const sessionId = this.#sessionId;
			void client.exited.then(() => {
				if (this.#client === client && this.#sessionId === sessionId) this.reset();
			});
			this.#configOptions = Array.isArray(session.configOptions) ? session.configOptions.filter(isRecord) : [];
			this.#sentCount = 0;
		}
		await this.#configure(client, this.#sessionId, input.agyModel, input.effort);

		const sessionId = this.#sessionId;
		const settled = new Promise<TurnResult>((resolve) => {
			let done = false;
			this.#settle = (kind, error, measured) => {
				if (done) return;
				done = true;
				this.#settle = undefined;
				this.#emit = undefined;
				input.signal?.removeEventListener("abort", onAbort);
				const usage = measured ?? emptyUsage();
				if (kind === "toolUse") resolve({ kind: "toolUse", usage });
				else if (kind === "stop") resolve({ kind: "stop", usage, stopReason: "stop" });
				else if (kind === "length") resolve({ kind: "stop", usage, stopReason: "length" });
				else if (kind === "abort") resolve({ kind: "aborted", usage });
				else resolve({ kind: "error", usage, errorMessage: error ?? "Antigravity failed" });
			};
			// Esc cancels agy's turn and ends this conversation; the next turn starts a
			// fresh agy session that replays the transcript. Every call agy still holds is
			// answered, so a retype within the reset delay finds nothing parked.
			const onAbort = () => {
				client.notify("session/cancel", { sessionId });
				for (const call of [...this.#awaiting.splice(0), ...this.#parked.splice(0)]) {
					call.resolve({ content: [{ type: "text", text: "Pi cancelled this turn" }], isError: false });
				}
				this.#notices = [];
				this.#promptGeneration += 1;
				this.#livePrompt = undefined;
				this.#settle?.("abort");
				// Only this turn's own client: a newer stream call must not lose its session.
				setTimeout(() => {
					if (this.#epoch === epoch) this.reset();
				}, CANCEL_TIMEOUT_MS).unref?.();
			};
			if (input.signal?.aborted) onAbort();
			else input.signal?.addEventListener("abort", onAbort, { once: true });
		});

		const awaited = this.#awaiting.splice(0);
		if (awaited.length > 0) {
			// Pi pairs a result with its call by id and may put steering messages behind the
			// results, so each call is matched wherever its result sits in this request.
			const results = awaited.map((call) => ({ call, index: parkedResultIndex(input.messages, call.toolCallId) }));
			const answered = results.filter((entry) => entry.index >= 0).map((entry) => entry.index);
			const behind = answered.length > 0 ? promptBlocks(input.messages.slice(Math.max(...answered) + 1)) : [];
			const unanswered = results.some((entry) => entry.index < 0);
			const hasResultImages = results.some((entry) => entry.index >= 0 && messageImages(input.messages[entry.index]).length > 0);
			if (!unanswered && behind.length === 0 && !hasResultImages) {
				// Everything Pi ran is answered here; calls agy opened meanwhile join this stream.
				this.#sentCount = input.messages.length;
				for (const entry of results) entry.call.resolve(toolResultOutput(input.messages[entry.index]));
				this.#emit = input.emit;
				this.#handOverCalls();
				return this.#waitForSettle(settled, input.signal);
			}
			const blocks = promptBlocks(input.messages.slice(answered.length > 0 ? Math.min(...answered) : this.#sentCount));
			if (blocks.length === 0) {
				// Nothing to carry: the turn that owned these calls already ended, so end this one.
				for (const entry of results) {
					if (entry.index >= 0) entry.call.resolve(toolResultOutput(input.messages[entry.index]));
					else entry.call.resolve({ content: [{ type: "text", text: NO_RESULT }], isError: false });
				}
				this.#settle?.("stop");
				return this.#waitForSettle(settled, input.signal);
			}
			const live = this.#livePrompt;
			const canSteer = !unanswered && live !== undefined;
			const steered = canSteer ? await this.#cancelForSteering(client, sessionId, blocks, input.emit, live) : false;
			if (steered === true) {
				this.#sentCount = input.messages.length;
				for (const entry of results) entry.call.resolve(toolResultOutput(input.messages[entry.index]));
			} else if (steered === false) {
				// The ACP server refused steering or the previous prompt did not settle in
				// time; retain the established cancel-and-re-ask behavior.
				for (const entry of results) {
					const hasImages = entry.index >= 0 && messageImages(input.messages[entry.index]).length > 0;
					const text = entry.index < 0 ? NO_RESULT : hasImages ? "Pi delivers the tool result's images in its next message" : RESULT_FOLLOWS;
					entry.call.resolve({ content: [{ type: "text", text }], isError: false });
				}
				if (await this.#restartTurn(client, sessionId, blocks, input.emit)) this.#sentCount = input.messages.length;
			} else {
				for (const entry of results) entry.call.resolve({ content: [{ type: "text", text: "Antigravity did not stop its prompt for steering" }], isError: true });
			}
			return this.#waitForSettle(settled, input.signal);
		}

		const pending = input.messages.slice(this.#sentCount);
		const blocks = promptBlocks(pending);
		if (blocks.length === 0) {
			this.#settle?.("error", "Antigravity has nothing new to send");
			return this.#waitForSettle(settled, input.signal);
		}
		this.#sentCount = input.messages.length;
		this.#prompt(client, sessionId, blocks);
		return this.#waitForSettle(settled, input.signal);
	}

	/** Send a second prompt while agy's first prompt is running; refuse/timeout returns to restart. */
	async #cancelForSteering(client: AcpClient, sessionId: string, blocks: readonly PromptBlock[], emit: TurnEmitter, previous: LivePrompt): Promise<boolean | "failed"> {
		const generation = ++this.#promptGeneration;
		this.#assistantText = "";
		const answer = client.request("session/prompt", { sessionId, prompt: blocks });
		this.#livePrompt = { generation, answer };
		const refusal = answer.then(() => false, () => true);
		const outcome = await Promise.race([
			settledWithin(previous.answer, CANCEL_TIMEOUT_MS).then((settled) => settled ? "previous-settled" : "timeout"),
			refusal.then((refused) => refused ? "refused" : new Promise<never>(() => {})),
		]);
		if (outcome === "previous-settled") {
			this.#observePrompt(generation, answer);
			this.#emit = emit;
			return true;
		}

		// A refused prompt is already dead. On timeout cancel both outstanding requests
		// and wait for their replies before the fallback can send another prompt.
		client.notify("session/cancel", { sessionId });
		const drained = await Promise.all([
			settledWithin(previous.answer, CANCEL_TIMEOUT_MS),
			settledWithin(answer, CANCEL_TIMEOUT_MS),
		]);
		if (drained.some((settled) => !settled)) {
			this.#promptGeneration += 1;
			this.#livePrompt = undefined;
			this.reset();
			this.#settle?.("error", "Antigravity did not accept steering or stop its turn");
			return "failed";
		}
		this.#promptGeneration += 1;
		this.#livePrompt = undefined;
		return false;
	}

	/** Stop agy's running turn, then send `blocks` as the next prompt in its place. */
	async #restartTurn(client: AcpClient, sessionId: string, blocks: readonly PromptBlock[], emit: TurnEmitter): Promise<boolean> {
		// Calls agy opened that Pi will never see are answered rather than left waiting.
		for (const call of this.#parked.splice(0)) {
			call.resolve({ content: [{ type: "text", text: NO_RESULT }], isError: false });
		}
		this.#notices = [];
		this.#emit = undefined;
		const live = this.#livePrompt;
		// The cancelled prompt must not settle this turn; the re-ask below settles it.
		this.#promptGeneration += 1;
		this.#livePrompt = undefined;
		if (live) {
			client.notify("session/cancel", { sessionId });
			if (!(await settledWithin(live.answer, CANCEL_TIMEOUT_MS))) {
				this.reset();
				this.#settle?.("error", "Antigravity did not stop its turn for Pi's message");
				return false;
			}
		}
		this.#emit = emit;
		this.#prompt(client, sessionId, blocks);
		return true;
	}

	/** Send one prompt; only the newest prompt may settle the Pi turn. */
	#prompt(client: AcpClient, sessionId: string, blocks: readonly PromptBlock[]): void {
		const generation = ++this.#promptGeneration;
		this.#assistantText = "";
		const answer = client.request("session/prompt", { sessionId, prompt: blocks });
		this.#livePrompt = { generation, answer };
		this.#observePrompt(generation, answer);
	}

	#observePrompt(generation: number, answer: Promise<unknown>): void {
		void answer.then((result) => ({ result }), (error: Error) => ({ error })).then((outcome) => {
			if (generation !== this.#promptGeneration) return;
			if (this.#livePrompt?.generation === generation) this.#livePrompt = undefined;
			// The prompt answers once, at the end of the whole agy turn: its usage
			// belongs to the Pi message that finishes the turn.
			const measured = usageFrom(outcome.result);
			if (outcome.error) {
				this.#settle?.("error", outcome.error.message, measured);
			} else if (isRecord(outcome.result)) {
				const reason = typeof outcome.result.stopReason === "string" ? outcome.result.stopReason : "end_turn";
				// A turn that parked a call does not end here: the result comes with a later stream call.
				if (this.#awaiting.length === 0 && this.#parked.length === 0) {
					if (reason === "max_tokens") this.#settle?.("length", undefined, measured);
					else if (reason === "cancelled") this.#settle?.("abort", undefined, measured);
					else if (reason === "refusal" || reason === "error") this.#settle?.("error", "Antigravity stopped without an answer", measured);
					else if (this.#assistantText.includes("RESOURCE_EXHAUSTED") && this.#assistantText.includes("code 429")) this.#settle?.("error", this.#assistantText, measured);
					else this.#settle?.("stop", undefined, measured);
				}
			}
		});
	}

	async #waitForSettle(settled: Promise<TurnResult>, signal?: AbortSignal): Promise<TurnResult> {
		const result = await settled;
		if (signal?.aborted && result.kind !== "aborted") return { kind: "aborted", usage: result.usage };
		return result;
	}

	/**
	 * Everything Pi appends after agy's own prompt, which agy only ever extends: Pi's system
	 * prompt decides how the session behaves, so it comes first, and the tool list and the
	 * catalog agy will not take in the declarations follow it.
	 */
	#sessionAppendix(systemPrompt: string, tools: readonly Tool[]): string {
		const description = this.#toolsDescription(tools);
		const prompt = systemPrompt.trim();
		return prompt ? `${prompt}\n\n# Pi's tools in this session\n\n${description}` : description;
	}

	#toolsDescription(tools: readonly Tool[]): string {
		if (!tools.length) return "No tools are available for this turn.";
		const list = `Available tools, all executed by Pi: ${tools.map((tool) => tool.name).join(", ")}.`;
		const full = fullDescriptionBlocks(tools);
		if (!full) return list;
		return `${list}\n\nAntigravity tool declarations accept only a short description per tool, so the long ones are carried here in full:\n\n${full}`;
	}

	reset(): void {
		const client = this.#client;
		const sessionId = this.#sessionId;
		const pid = client?.pid;
		client?.close();
		if (sessionId && client) {
			void client.exited.then(() => removeSessionArtifacts(sessionId, pid)).catch(() => undefined);
		}
		this.#client = undefined;
		this.#bridge?.close();
		this.#bridge = undefined;
		if (this.#agent) void removeSessionAgent(this.#agent).catch(() => undefined);
		this.#agent = undefined;
		this.#sessionId = undefined;
		this.#transcriptKey = undefined;
		this.#systemPromptKey = undefined;
		this.#sentCount = 0;
		this.#configured = {};
		this.#configOptions = [];
		this.#promptGeneration += 1;
		this.#livePrompt = undefined;
		this.#assistantText = "";
		for (const call of [...this.#awaiting.splice(0), ...this.#parked.splice(0)]) {
			call.resolve({ content: [{ type: "text", text: "Pi restarted this Antigravity conversation" }], isError: true });
		}
		this.#notices = [];
	}

}

/** Effort value for a Pi thinking level. */
export function effortFor(level: string | undefined): AgyEffort | undefined {
	if (!level) return undefined;
	if (level === "minimal") return "low";
	return (THINKING_LEVELS as readonly string[]).includes(level) ? (level as AgyEffort) : undefined;
}
