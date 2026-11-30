import { expect, test } from "bun:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ModelRegistry } from "../src/config/model-registry";
import { Settings } from "../src/config/settings";
import type { CustomToolContext } from "../src/extensibility/custom-tools/types";
import { AuthStorage } from "../src/session/auth-storage";
import { SessionManager } from "../src/session/session-manager";
import { videoGenTool } from "../src/tools/video-gen";

test("generate_video downloads a submitted job and resumes a known job without another POST", async () => {
	const cwd = await mkdtemp(join(tmpdir(), "omp-video-gen-"));
	const auth = await AuthStorage.create(":memory:");
	try {
		const file = join(cwd, "models.json");
		await writeFile(
			file,
			JSON.stringify({
				providers: {
					wisa: {
						baseUrl: "https://api.askwisa.com/v1",
						auth: "apiKey",
						apiKey: "fixture-key",
						models: [{ id: "media-video", api: "openrouter-video" }],
					},
				},
			}),
		);
		const modelRegistry = new ModelRegistry(auth, file, { cacheDbPath: join(cwd, "cache.db") });
		const requests: string[] = [];
		const video = new Uint8Array([0, 0, 0, 24, 0x66, 0x74, 0x79, 0x70]);
		const ctx: CustomToolContext = {
			modelRegistry,
			sessionManager: SessionManager.inMemory(cwd),
			settings: Settings.isolated(),
			model: undefined,
			isIdle: () => true,
			hasQueuedMessages: () => false,
			abort: () => {},
			fetch: async (input, init) => {
				const url = new URL(String(input));
				expect(url.origin).toBe("https://api.askwisa.com");
				expect(new Headers(init?.headers).get("authorization")).toBe("Bearer fixture-key");
				requests.push(`${init?.method ?? "GET"} ${url.pathname}`);
				if (url.pathname === "/v1/videos/job-1/content") {
					return new Response(video, { headers: { "Content-Type": "video/mp4" } });
				}
				if (init?.method === "POST")
					expect(JSON.parse(String(init.body))).toEqual({ model: "media-video", prompt: "A river" });
				return Response.json({ id: "job-1", status: "completed", error: null });
			},
		};
		const request = { model: "wisa/media-video", output_path: "first.mp4" };
		const generated = await videoGenTool.execute("generate", { ...request, prompt: "A river" }, undefined, ctx);
		expect(generated.details?.jobId).toBe("job-1");
		await videoGenTool.execute("resume", { ...request, output_path: "second.mp4", job_id: "job-1" }, undefined, ctx);
		expect(await readFile(join(cwd, "first.mp4"))).toEqual(Buffer.from(video));
		expect(await readFile(join(cwd, "second.mp4"))).toEqual(Buffer.from(video));
		expect(requests).toEqual([
			"POST /v1/videos",
			"GET /v1/videos/job-1/content",
			"GET /v1/videos/job-1",
			"GET /v1/videos/job-1/content",
		]);
	} finally {
		auth.close();
		await rm(cwd, { recursive: true, force: true });
	}
});
