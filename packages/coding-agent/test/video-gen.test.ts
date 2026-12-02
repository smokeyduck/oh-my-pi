import { expect, test, vi } from "bun:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getBundledProviders } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "../src/config/model-registry";
import { formatModelString } from "../src/config/model-resolver";
import { Settings } from "../src/config/settings";
import type { CustomToolContext } from "../src/extensibility/custom-tools/types";
import { AuthStorage } from "../src/session/auth-storage";
import { SessionManager } from "../src/session/session-manager";
import { videoGenTool } from "../src/tools/video-gen";

const WISA_VIDEO = "wisa/studio/media-video";
const OTHER_VIDEO = "other/other-clip";
const prompt = { prompt: "A river" };

function videoProvider(provider: string, id: string) {
	return {
		baseUrl: `https://${provider}.example.test/v1`,
		auth: "apiKey",
		apiKey: `${provider}-fixture-key`,
		models: [
			{ id, api: "openrouter-video" },
			{ id: "chat-model", api: "openai-completions" },
		],
	};
}

async function videoFixture({
	activeProvider,
	modelRoles,
	offline = false,
	contentType = "video/mp4",
	postStatus = 200,
}: {
	activeProvider?: string;
	modelRoles?: Record<string, string>;
	offline?: boolean;
	contentType?: string;
	postStatus?: number;
} = {}) {
	const cwd = await mkdtemp(join(tmpdir(), "omp-video-gen-"));
	const auth = await AuthStorage.create(":memory:");
	const dispose = async () => {
		auth.close();
		await rm(cwd, { recursive: true, force: true });
	};
	try {
		const file = join(cwd, "models.json");
		await writeFile(
			file,
			JSON.stringify({
				providers: {
					wisa: videoProvider("wisa", "studio/media-video"),
					other: videoProvider("other", "other-clip"),
				},
			}),
		);
		const settings = Settings.isolated({ disabledProviders: getBundledProviders(), "models.offline": offline });
		for (const [role, selector] of Object.entries(modelRoles ?? {})) settings.setModelRole(role, selector);
		const modelRegistry = new ModelRegistry(auth, file, { cacheDbPath: join(cwd, "cache.db"), settings });
		if (activeProvider === "fixture-local-video") {
			// Runtime extensions can register local inference models; models.yml cannot.
			const fixture = {
				input: ["text" as const],
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
				contextWindow: 4096,
				maxTokens: 1024,
			};
			modelRegistry.registerProvider(activeProvider, {
				baseUrl: `https://${activeProvider}.example.test/v1`,
				apiKey: `${activeProvider}-fixture-key`,
				models: [
					{ ...fixture, id: "local-clip", name: "Local Video", api: "local-inference", kind: "video" },
					{ ...fixture, id: "chat-model", name: "Chat", api: "openai-completions" },
				],
			});
		}
		const model = activeProvider ? modelRegistry.find(activeProvider, "chat-model") : undefined;
		if (activeProvider && !model) throw new Error(`Missing chat fixture for ${activeProvider}`);
		const requests: string[] = [];
		const submissions: unknown[] = [];
		const video = new Uint8Array([0, 0, 0, 24, 0x66, 0x74, 0x79, 0x70]);
		const ctx: CustomToolContext = {
			modelRegistry,
			sessionManager: SessionManager.inMemory(cwd),
			settings,
			model,
			isIdle: () => true,
			hasQueuedMessages: () => false,
			abort: () => {},
			fetch: async (input, init) => {
				const url = new URL(String(input));
				const provider = url.hostname.split(".")[0];
				requests.push(`${provider} ${init?.method ?? "GET"} ${url.pathname}`);
				expect(url.origin).toBe(`https://${provider}.example.test`);
				expect(new Headers(init?.headers).get("authorization")).toBe(`Bearer ${provider}-fixture-key`);
				if (url.pathname === "/v1/videos/job-1/content") {
					return new Response(video, { headers: { "Content-Type": contentType } });
				}
				if (init?.method === "POST") {
					submissions.push(JSON.parse(String(init.body)));
					if (postStatus !== 200) return Response.json({ error: { message: "Rejected" } }, { status: postStatus });
				}
				return Response.json({ id: "job-1", status: "completed", error: null });
			},
		};
		const execute = (
			params: Omit<Parameters<typeof videoGenTool.execute>[1], "output_path">,
			outputPath = "clip.mp4",
		) => videoGenTool.execute("generate", { ...params, output_path: outputPath }, undefined, ctx);
		return { cwd, execute, modelRegistry, requests, settings, submissions, video, [Symbol.asyncDispose]: dispose };
	} catch (error) {
		await dispose();
		throw error;
	}
}

test("generate_video automatically prefers the session provider over the first candidate", async () => {
	await using fx = await videoFixture({ activeProvider: "other" });
	expect(fx.modelRegistry.getAvailable("video")[0]?.provider).toBe("wisa");
	const result = await fx.execute(prompt);
	expect(result.details?.model).toBe(OTHER_VIDEO);
	expect(fx.requests).toEqual(["other POST /v1/videos", "other GET /v1/videos/job-1/content"]);
	expect(fx.submissions).toEqual([{ model: "other-clip", ...prompt }]);
});

test("generate_video without a session provider uses the first available video model", async () => {
	await using fx = await videoFixture();
	const [first] = fx.modelRegistry.getAvailable("video");
	expect((await fx.execute(prompt)).details?.model).toBe(formatModelString(first!));
});

test("generate_video skips video models whose transport cannot submit a job", async () => {
	await using fx = await videoFixture({ activeProvider: "fixture-local-video" });
	const unsupported = "fixture-local-video/local-clip";
	expect(fx.modelRegistry.getAvailable("video").map(formatModelString)).toContain(unsupported);
	expect((await fx.execute(prompt)).details?.model).toBe(WISA_VIDEO);
	fx.settings.setModelRole("video", unsupported);
	await expect(fx.execute(prompt)).rejects.toThrow(`Configured video role selector "${unsupported}"`);
	expect(fx.requests).toEqual(["wisa POST /v1/videos", "wisa GET /v1/videos/job-1/content"]);
});

test("generate_video resolves the configured role before considering the session provider", async () => {
	await using fx = await videoFixture({
		activeProvider: "other",
		modelRoles: { video: "@clip", clip: `missing/no-such-model, ${WISA_VIDEO}` },
	});
	expect((await fx.execute(prompt)).details?.model).toBe(WISA_VIDEO);
	expect(fx.requests).toEqual(["wisa POST /v1/videos", "wisa GET /v1/videos/job-1/content"]);
	expect(fx.submissions).toEqual([{ model: "studio/media-video", ...prompt }]);
});

test("generate_video honors an explicit full video ID over the configured role and the session provider", async () => {
	await using fx = await videoFixture({ activeProvider: "wisa", modelRoles: { video: WISA_VIDEO } });
	expect((await fx.execute({ ...prompt, model: OTHER_VIDEO })).details?.model).toBe(OTHER_VIDEO);
	expect(fx.requests).toEqual(["other POST /v1/videos", "other GET /v1/videos/job-1/content"]);
});

test("generate_video limits offline auto-selection to the active session provider", async () => {
	await using fx = await videoFixture({ activeProvider: "other", offline: true });
	expect((await fx.execute(prompt)).details?.model).toBe(OTHER_VIDEO);
	await expect(fx.execute({ ...prompt, model: WISA_VIDEO })).rejects.toThrow(
		"Offline mode only permits the active session provider.",
	);
	fx.settings.setModelRole("video", WISA_VIDEO);
	await expect(fx.execute(prompt)).rejects.toThrow("Offline mode only permits the active session provider.");
	expect(fx.requests).toEqual(["other POST /v1/videos", "other GET /v1/videos/job-1/content"]);
});

test("generate_video does not auto-select a different provider in offline mode", async () => {
	await using fx = await videoFixture({ offline: true });
	await expect(fx.execute(prompt)).rejects.toThrow(/No available video models.*offline mode/);
	expect(fx.requests).toEqual([]);
});

test.each(["missing/no-such-model", "wisa/chat-model", "@video"])(
	"generate_video reports an unusable role selector (%s) without falling back",
	async selector => {
		await using fx = await videoFixture({ activeProvider: "other", modelRoles: { video: selector } });
		await expect(fx.execute(prompt)).rejects.toThrow(`Configured video role selector ${JSON.stringify(selector)}`);
		expect(fx.requests).toEqual([]);
	},
);

test("generate_video resumes with the original full ID after the role changes without another POST", async () => {
	await using fx = await videoFixture({ modelRoles: { video: WISA_VIDEO } });
	const generated = await fx.execute(prompt, "first.mp4");
	expect(generated.details).toMatchObject({ jobId: "job-1", model: WISA_VIDEO });
	expect(generated.content[0]).toMatchObject({ text: expect.stringContaining(WISA_VIDEO) });
	fx.settings.setModelRole("video", OTHER_VIDEO);
	await expect(fx.execute({ job_id: "job-1" })).rejects.toThrow("original full provider/model ID");
	await expect(fx.execute({ job_id: "job-1", model: "studio/media-video" })).rejects.toThrow(
		"Available video models:",
	);
	const resumed = await fx.execute({ job_id: "job-1", model: WISA_VIDEO }, "second.mp4");
	expect(resumed.details?.model).toBe(WISA_VIDEO);
	expect(await readFile(join(fx.cwd, "first.mp4"))).toEqual(Buffer.from(fx.video));
	expect(await readFile(join(fx.cwd, "second.mp4"))).toEqual(Buffer.from(fx.video));
	expect(fx.requests).toEqual([
		"wisa POST /v1/videos",
		"wisa GET /v1/videos/job-1/content",
		"wisa GET /v1/videos/job-1",
		"wisa GET /v1/videos/job-1/content",
	]);
});

test("generate_video reports the exact job and model to resume after a download error", async () => {
	await using fx = await videoFixture({ activeProvider: "other", contentType: "text/html" });
	const result = await fx.execute(prompt);
	expect(result.isError).toBe(true);
	expect(result.content[0]).toMatchObject({
		text: expect.stringContaining(`Resume with job_id="job-1" and model="${OTHER_VIDEO}"`),
	});
	expect(fx.requests).toEqual(["other POST /v1/videos", "other GET /v1/videos/job-1/content"]);
});

test("generate_video does not replay a billable POST after an auth error", async () => {
	await using fx = await videoFixture({ activeProvider: "other", postStatus: 401 });
	const resolver = vi
		.spyOn(fx.modelRegistry, "resolver")
		.mockReturnValue(({ error }) => (error === undefined ? "other-fixture-key" : "replacement-key"));
	try {
		await expect(fx.execute(prompt)).rejects.toThrow(/video API error \(401\)/);
		expect(fx.requests).toEqual(["other POST /v1/videos"]);
	} finally {
		resolver.mockRestore();
	}
});
