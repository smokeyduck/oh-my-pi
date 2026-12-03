import { afterEach, describe, expect, it, vi } from "bun:test";
import { REJECTED_IMAGE_NOTE, UNSUPPORTED_IMAGE_NOTE } from "@oh-my-pi/pi-ai/providers/image-recovery";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { asGlobalFetch } from "./helpers/fetch-mock";
import { LeanSessionKit } from "./helpers/sdk-lean-session";
import { testModel } from "./helpers/t-model-3";

const PNG_1X1 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
const QUESTION = "What word is written in the attached image? Reply with the word only, or say NO IMAGE.";
const DESCRIPTION = "SECRET WORD: PINEAPPLE 42";

function sseContent(text: string): Response {
	const chunk = {
		id: "gen-1",
		object: "chat.completion.chunk",
		created: 0,
		model: "deepseek-v4-flash",
		choices: [{ index: 0, delta: { content: text }, finish_reason: "stop" }],
		usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
	};
	return new Response(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`, {
		status: 200,
		headers: { "content-type": "text/event-stream" },
	});
}

describe("session image recovery", () => {
	afterEach(() => vi.restoreAllMocks());

	it.each([
		["declared image input that the wire strips", true],
		["a provider media-format rejection", false],
	] as const)("keeps prompting after %s", async (_case, knownTextOnly) => {
		await using kit = new LeanSessionKit("@pi-wire-stripped-images-", { keys: ["fireworks"] });
		// Declares image input; `compat.stripImageInput` drops images on the wire.
		const model = knownTextOnly
			? getBundledModel("fireworks", "deepseek-v4-flash")
			: buildModel({
					id: "sdk-image-recovery",
					name: "SDK image recovery test model",
					api: "openai-completions",
					provider: "fireworks",
					baseUrl: "https://provider.example.test/v1",
					reasoning: false,
					input: ["text", "image"],
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
					contextWindow: 128_000,
					maxTokens: 4096,
				});
		const bodies: string[] = [];
		vi.spyOn(globalThis, "fetch").mockImplementation(
			asGlobalFetch((_input, init) => {
				const body = String(init?.body ?? "");
				bodies.push(body);
				if (!knownTextOnly && body.includes(PNG_1X1)) {
					return Response.json({ error: { message: "Unsupported media format" } }, { status: 400 });
				}
				return sseContent("ok");
			}),
		);
		const sessionManager = SessionManager.inMemory(kit.dir.path());
		sessionManager.appendMessage({
			role: "user",
			content: [
				{ type: "text", text: "earlier screenshot" },
				{ type: "image", data: PNG_1X1, mimeType: "image/png" },
			],
			timestamp: Date.now(),
		});
		const session = await kit.start({
			sessionManager,
			settings: Settings.isolated({ "compaction.enabled": false, "images.describeForTextModels": false }),
			model,
			taskDepth: 1,
			agentId: "SubAgent",
		});

		await session.sendUserMessage("next");

		const requests = bodies.filter(body => body.includes("earlier screenshot"));
		expect(requests).toHaveLength(knownTextOnly ? 1 : 2);
		if (!knownTextOnly) expect(requests[0]).toContain(PNG_1X1);
		// The session's own text replacement ran, not the wire's last-resort strip.
		const request = requests.at(-1);
		expect(request).toContain(knownTextOnly ? UNSUPPORTED_IMAGE_NOTE : REJECTED_IMAGE_NOTE);
		expect(request).not.toContain("model does not support vision");
		expect(request).not.toContain(PNG_1X1);
		expect(JSON.stringify(sessionManager.buildSessionContext().messages)).toContain(PNG_1X1);
		expect(session.agent.state.messages.at(-1)).toMatchObject({ role: "assistant", stopReason: "stop" });
	});

	it("describes current-turn and history prompt images for a text-only model", async () => {
		const textOnly = testModel({ id: "coding-max" });
		const vision = testModel({ id: "vision", input: ["text", "image"] });
		await using kit = new LeanSessionKit("@pi-wire-described-images-", { keys: ["test"] });
		vi.spyOn(kit.modelRegistry, "getAvailable").mockReturnValue([textOnly, vision]);
		const bodies: string[] = [];
		vi.spyOn(globalThis, "fetch").mockImplementation(
			asGlobalFetch((_input, init) => {
				const body = String(init?.body ?? "");
				bodies.push(body);
				// Admission may transcode the PNG before the vision request, so match on the vision model.
				return sseContent(body.includes('"model":"vision"') ? DESCRIPTION : "ok");
			}),
		);

		const session = await kit.start({
			settings: Settings.isolated({
				"compaction.enabled": false,
				"images.describeForTextModels": true,
				modelRoles: { vision: "test/vision" },
			}),
			model: textOnly,
		});

		await session.sendUserMessage([
			{ type: "text", text: QUESTION },
			{ type: "image", data: PNG_1X1, mimeType: "image/png" },
		]);

		const request = bodies.find(body => body.includes(QUESTION));
		expect(request).toBeDefined();
		expect(request).toContain(DESCRIPTION);
		expect(request).not.toContain(UNSUPPORTED_IMAGE_NOTE);
		expect(request).not.toContain(PNG_1X1);

		await session.sendUserMessage("What number was written next to the word?");
		const followUp = bodies.find(body => body.includes("What number was written next to the word?"));
		expect(followUp).toBeDefined();
		expect(followUp).toContain(DESCRIPTION);
		expect(followUp).not.toContain(UNSUPPORTED_IMAGE_NOTE);
		expect(followUp).not.toContain(PNG_1X1);
	});
});
