import { createWriteStream } from "node:fs";
import { rename, rm } from "node:fs/promises";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { type } from "@oh-my-pi/omptype";
import { downloadVideo, pollVideo, submitVideo } from "@oh-my-pi/pi-ai/video";
import { sleepLong } from "@oh-my-pi/pi-utils/async";
import { assertNotHeldOpen } from "@oh-my-pi/pi-utils/held-file";
import { cfgOffline } from "../config/auxiliary-model-policy";
import { settings } from "../config/settings";
import type { CustomTool } from "../extensibility/custom-tools/types";
import { formatPathRelativeToCwd, resolveToCwd } from "./path-utils";

const schema = type({
	model: "string > 0",
	output_path: "string > 0",
	"prompt?": "string > 0",
	"job_id?": "string > 0",
});

const VIDEO_TIMEOUT_MS = 5 * 60_000;
const POLL_INTERVAL_MS = 3_000;

export const videoGenTool: CustomTool<typeof schema, { jobId: string; outputPath: string }> = {
	name: "generate_video",
	label: "Generate Video",
	approval: "write",
	strict: false,
	description:
		"Create an MP4 with an available video model. Pass the full provider/model ID and an .mp4 output_path. Pass a prompt to start a potentially billable generation, or a job_id to resume an existing job without submitting again.",
	parameters: schema,
	async execute(_toolCallId, params, _onUpdate, ctx, signal) {
		if (Boolean(params.prompt?.trim()) === Boolean(params.job_id)) throw new Error("Pass either prompt or job_id.");
		const cwd = ctx.sessionManager.getCwd();
		const outputPath = resolveToCwd(params.output_path, cwd);
		if (!outputPath.toLowerCase().endsWith(".mp4")) throw new Error("output_path must end in .mp4.");
		assertNotHeldOpen(outputPath);
		const models = ctx.modelRegistry.getAvailable("video");
		const model = models.find(row => `${row.provider}/${row.id}` === params.model);
		if (!model) {
			const ids = models.map(row => `${row.provider}/${row.id}`);
			throw new Error(ids.length ? `Available video models: ${ids.join(", ")}` : "No available video models.");
		}
		if (cfgOffline.get(ctx.settings ?? settings) && model.provider !== ctx.model?.provider) {
			throw new Error("Offline mode only permits the active session provider.");
		}
		const deadline = AbortSignal.timeout(VIDEO_TIMEOUT_MS);
		const jobSignal = signal ? AbortSignal.any([signal, deadline]) : deadline;
		const options = {
			apiKey: ctx.modelRegistry.resolver(model, ctx.sessionManager.getSessionId()),
			fetch: ctx.fetch,
			signal: jobSignal,
		};
		const initial = params.job_id
			? await pollVideo(model, params.job_id, options)
			: await submitVideo(model, { prompt: params.prompt }, options);
		const jobId = initial.id;
		const temporaryPath = `${outputPath}.${crypto.randomUUID()}.tmp`;
		try {
			let job = initial;
			while (job.status !== "completed") {
				if (job.status === "failed" || job.status === "cancelled" || job.status === "expired") {
					return {
						isError: true,
						content: [
							{ type: "text", text: `Video job ${jobId} ${job.status}${job.error ? `: ${job.error}` : "."}` },
						],
					};
				}
				await sleepLong(POLL_INTERVAL_MS, jobSignal);
				job = await pollVideo(model, jobId, options);
			}
			const content = await downloadVideo(model, jobId, options);
			if (!content.contentType.startsWith("video/") && content.contentType !== "application/octet-stream") {
				await content.body.cancel();
				throw new Error(`Unexpected video content type: ${content.contentType}`);
			}
			try {
				await pipeline(Readable.fromWeb(content.body), createWriteStream(temporaryPath, { flags: "wx" }), {
					signal: jobSignal,
				});
				assertNotHeldOpen(outputPath);
				await rename(temporaryPath, outputPath);
			} finally {
				await rm(temporaryPath, { force: true });
			}
		} catch (error) {
			if (signal?.aborted) throw signal.reason;
			return {
				isError: true,
				content: [
					{
						type: "text",
						text: `Video job ${jobId} did not finish locally (${error instanceof Error ? error.message : String(error)}). Resume it with job_id rather than submitting again.`,
					},
				],
			};
		}
		return {
			content: [{ type: "text", text: `Saved video to ${formatPathRelativeToCwd(outputPath, cwd)}.` }],
			details: { jobId, outputPath },
		};
	},
};
