import { describe, expect, it } from "bun:test";
import type { StreamFn } from "@oh-my-pi/pi-agent-core";
import type { AssistantMessage, Context, Model } from "@oh-my-pi/pi-ai";
import { reachesBudgetedHost } from "@oh-my-pi/pi-ai";
import { REJECTED_IMAGE_NOTE } from "@oh-my-pi/pi-ai/providers/image-recovery";
import { AssistantMessageEventStream } from "@oh-my-pi/pi-ai/utils/event-stream";
import { createAssistantMessage } from "./helpers/agent-session-setup";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { resolveInlineImageByteBudget } from "@oh-my-pi/pi-catalog/compat/request-size";
import { ImageUrlService } from "@oh-my-pi/pi-coding-agent/blob-broker/service";
import {
	wrapStreamFnWithBlobUrlFallback,
	wrapStreamFnWithImageRejectionFallback,
} from "@oh-my-pi/pi-coding-agent/blob-broker/stream-fallback";

const model: Model = buildModel({
	id: "gpt-4.1",
	name: "GPT 4.1",
	api: "openai-responses",
	provider: "openai",
	baseUrl: "https://api.openai.com/v1",
	reasoning: false,
	input: ["text", "image"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 128_000,
	maxTokens: 4096,
});

function message(text: string, stopReason: "stop" | "error" = "stop"): AssistantMessage {
	return {
		...createAssistantMessage(text),
		api: model.api,
		provider: model.provider,
		model: model.id,
		stopReason,
		...(stopReason === "error" ? { errorMessage: "image rejected" } : {}),
	};
}

function imageContext(channel: "native" | "url" | "inline"): Context {
	return {
		messages: [
			{
				role: "user",
				content: [
					{
						type: "image",
						data: "aW1hZ2U=",
						mimeType: "image/png",
						...(channel !== "inline" ? { url: "https://images.test/blob" } : {}),
						...(channel === "native" ? { providerFile: { provider: "openai" as const, id: "file_bad" } } : {}),
					},
				],
				timestamp: 0,
			},
		],
	};
}

function channelOf(context: Context): "native" | "url" | "inline" {
	const first = context.messages[0];
	if (!first || !Array.isArray(first.content)) throw new Error("missing image message");
	const image = first.content.find(part => part.type === "image");
	if (image?.type !== "image") throw new Error("missing image");
	if (image.providerFile) return "native";
	return image.url ? "url" : "inline";
}

class FakeFallbackService extends ImageUrlService {
	readonly fallbacks: string[] = [];

	constructor() {
		super("/tmp/provider-fallback-test", [], { daemon: false });
	}

	override async fallbackContext(context: Context, _model: Model): Promise<Context> {
		const channel = channelOf(context);
		this.fallbacks.push(channel);
		if (channel === "native") return imageContext("url");
		return imageContext("inline");
	}
}

function scriptedStream(kind: "error" | "success" | "content-error"): AssistantMessageEventStream {
	const stream = new AssistantMessageEventStream();
	queueMicrotask(() => {
		stream.push({ type: "start", partial: message("") });
		if (kind === "success") {
			stream.push({ type: "done", reason: "stop", message: message("ok") });
			return;
		}
		if (kind === "content-error") {
			stream.push({ type: "text_start", contentIndex: 0, partial: message("") });
			stream.push({ type: "text_delta", contentIndex: 0, delta: "partial", partial: message("partial") });
		}
		stream.push({ type: "error", reason: "error", error: message("", "error") });
	});
	return stream;
}

async function eventTypes(stream: AssistantMessageEventStream): Promise<string[]> {
	const events: string[] = [];
	for await (const event of stream) events.push(event.type);
	return events;
}

describe("provider-file stream fallback", () => {
	it.each([
		["inline", ["native", "url", "inline"], ["start", "done"]],
		["url", ["native", "url"], ["start", "done"]],
		["partial output", ["native"], ["start", "text_start", "text_delta", "error"]],
	] as const)("retries only until %s", async (stopAt, expected, events) => {
		const calls: string[] = [];
		const base: StreamFn = (_model, context) => {
			const channel = channelOf(context);
			calls.push(channel);
			return scriptedStream(
				stopAt === "partial output" ? "content-error" : channel === stopAt ? "success" : "error",
			);
		};
		const service = new FakeFallbackService();
		const wrapped = wrapStreamFnWithBlobUrlFallback(base, () => service);
		expect(await eventTypes(await wrapped(model, imageContext("native")))).toEqual([...events]);
		expect(calls).toEqual([...expected]);
		expect(service.fallbacks).toEqual(expected.slice(0, -1));
	});

	it("limits restored inline screenshot bytes before retrying a failed URL request", async () => {
		const anthropicModel = buildModel({
			id: "claude-sonnet-4-5",
			name: "Claude Sonnet",
			api: "anthropic-messages",
			provider: "anthropic",
			baseUrl: "https://api.anthropic.com",
			reasoning: false,
			input: ["text", "image"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 1_000_000,
			maxTokens: 4096,
		});
		// Sized from the budget the clamp reads for this model, so a change to the catalog value moves the case with
		// it: the budget holds at most `withinBudget` screenshots, and the context carries 16 more.
		const byteBudget = resolveInlineImageByteBudget(anthropicModel, reachesBudgetedHost(anthropicModel));
		if (byteBudget === undefined) throw new Error(`${anthropicModel.id} has no inline image byte budget`);
		const screenshot = "A".repeat(Math.floor(byteBudget / 224));
		const withinBudget = Math.floor(byteBudget / screenshot.length);
		const ids = Array.from({ length: withinBudget + 16 }, (_, index) => `call-${index}`);
		const context: Context = {
			messages: ids.map((toolCallId, index) => ({
				role: "toolResult",
				toolCallId,
				toolName: "screenshot",
				content: [{ type: "image", data: screenshot, mimeType: "image/png", url: "https://images.test/blob" }],
				isError: false,
				timestamp: index,
			})),
		};
		const attempts: Context[] = [];
		const base: StreamFn = (_model, attempt) => {
			attempts.push(attempt);
			return scriptedStream(attempts.length === 1 ? "error" : "success");
		};
		const service = new ImageUrlService("/tmp/provider-fallback-test", [], { daemon: false });
		const wrapped = wrapStreamFnWithBlobUrlFallback(base, () => service);

		expect(await eventTypes(await wrapped(anthropicModel, context))).toEqual(["start", "done"]);
		expect(attempts).toHaveLength(2);
		const retried = attempts[1];
		// The retry drops the oldest screenshots until the rest fit; the host's body limit may drop a few more.
		const kept =
			retried?.messages.flatMap(message =>
				message.role === "toolResult" && message.content[0]?.type === "image" ? [message.toolCallId] : [],
			) ?? [];
		expect(kept.length).toBeGreaterThan(0);
		expect(kept.length).toBeLessThanOrEqual(withinBudget);
		expect(kept).toEqual(ids.slice(ids.length - kept.length));
	});
});

describe("image input rejection fallback", () => {
	it.each([
		{ name: "image error", detail: "Unsupported image format", retry: true },
		{ name: "media error", detail: "Unsupported media format", retry: true },
		{
			name: "rejection on the image-free attempt",
			detail: "Unsupported image format",
			retry: true,
			stillRejects: true,
		},
		{ name: "unrelated error", detail: "Unsupported tool schema", retry: false },
		{ name: "image error after content", detail: "Unsupported image format", retry: false, content: true },
		{ name: "image error after cancellation", detail: "Unsupported image format", retry: false, cancel: true },
	])("handles $name without mutating replay history", async ({ detail, retry, content, cancel, stillRejects }) => {
		const context = imageContext("inline");
		const original = structuredClone(context);
		const attempts: Context[] = [];
		const controller = new AbortController();
		const base: StreamFn = (_model, request) => {
			attempts.push(request);
			const stream = new AssistantMessageEventStream();
			stream.push({ type: "start", partial: { ...message(""), content: [] } });
			if (attempts.length > 1 && !stillRejects) {
				stream.push({ type: "done", reason: "stop", message: message("ok") });
				return stream;
			}
			if (content)
				stream.push({ type: "text_delta", contentIndex: 0, delta: "partial", partial: message("partial") });
			if (cancel) controller.abort();
			stream.push({
				type: "error",
				reason: "error",
				error: { ...message("", "error"), content: [], errorStatus: 400, errorMessage: detail },
			});
			return stream;
		};

		const stream = await wrapStreamFnWithImageRejectionFallback(base)(model, context, { signal: controller.signal });
		expect(await eventTypes(stream)).toEqual([
			"start",
			...(content ? ["text_delta"] : []),
			retry && !stillRejects ? "done" : "error",
		]);
		expect(attempts).toHaveLength(retry ? 2 : 1);
		if (retry) expect(attempts[1]?.messages[0]?.content).toEqual([{ type: "text", text: REJECTED_IMAGE_NOTE }]);
		expect(context).toEqual(original);
	});
});
