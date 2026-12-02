import { createWriteStream } from "node:fs";
import { rename, rm } from "node:fs/promises";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { type } from "@oh-my-pi/omptype";
import { downloadVideo, pollVideo, submitVideo, type VideoOptions } from "@oh-my-pi/pi-ai/video";
import type { Model } from "@oh-my-pi/pi-catalog/types";
import { sleepLong } from "@oh-my-pi/pi-utils/async";
import { assertNotHeldOpen } from "@oh-my-pi/pi-utils/held-file";
import { cfgOffline } from "../config/auxiliary-model-policy";
import { formatModelString, resolveModelRoleValue } from "../config/model-resolver";
import { MODEL_ROLES } from "../config/model-roles";
import { settings } from "../config/settings";
import type { CustomTool } from "../extensibility/custom-tools/types";
import { formatPathRelativeToCwd, resolveToCwd } from "./path-utils";

const schema = type({
	"model?": "string > 0",
	output_path: "string > 0",
	"prompt?": "string > 0",
	"job_id?": "string > 0",
});

const VIDEO_TIMEOUT_MS = 5 * 60_000;
const POLL_INTERVAL_MS = 3_000;

export const videoGenTool: CustomTool<typeof schema, { jobId: string; model: string; outputPath: string }> = {
	name: "generate_video",
	label: "Generate Video",
	approval: "write",
	strict: false,
	description:
		"Create an MP4 at output_path. Pass a prompt to start a potentially billable generation. Omit model to use the configured video role or automatically choose an available video model, preferring the session provider. To override that choice or resume an existing job with job_id, pass the full provider/model ID. Resuming does not submit another generation.",
	parameters: schema,
	async execute(_toolCallId, params, _onUpdate, ctx, signal) {
		if (Boolean(params.prompt?.trim()) === Boolean(params.job_id)) throw new Error("Pass either prompt or job_id.");
		if (params.job_id && params.model === undefined) {
			throw new Error("Pass the original full provider/model ID as model when resuming with job_id.");
		}
		const cwd = ctx.sessionManager.getCwd();
		const outputPath = resolveToCwd(params.output_path, cwd);
		if (!outputPath.toLowerCase().endsWith(".mp4")) throw new Error("output_path must end in .mp4.");
		assertNotHeldOpen(outputPath);
		const models = ctx.modelRegistry.getAvailable("video").filter(MODEL_ROLES.video.accepts);
		const effectiveSettings = ctx.settings ?? settings;
		const offline = cfgOffline.get(effectiveSettings);
		const activeProvider = ctx.model?.provider;
		let model: Model | undefined;
		if (params.model !== undefined) {
			model = models.find(row => formatModelString(row) === params.model);
			if (!model) {
				const ids = models.map(formatModelString);
				throw new Error(ids.length ? `Available video models: ${ids.join(", ")}` : "No available video models.");
			}
		} else {
			const selector = effectiveSettings.getModelRole("video");
			if (selector !== undefined) {
				model = resolveModelRoleValue(selector, models, { settings: effectiveSettings }).model;
				// Generated jobs must be resumable by an exact catalog ID, not by a synthetic route or role alias.
				if (!model || !models.includes(model)) {
					throw new Error(
						`Configured video role selector ${JSON.stringify(selector)} did not match an available video model.`,
					);
				}
			} else {
				const sameProvider = models.find(row => row.provider === activeProvider);
				model = sameProvider ?? (offline ? undefined : models[0]);
				if (!model) {
					throw new Error(
						offline
							? "No available video models from the active session provider in offline mode."
							: "No available video models.",
					);
				}
			}
		}
		if (offline && model.provider !== activeProvider) {
			throw new Error("Offline mode only permits the active session provider.");
		}
		const resolveApiKey = ctx.modelRegistry.resolver(model, ctx.sessionManager.getSessionId());
		const deadline = AbortSignal.timeout(VIDEO_TIMEOUT_MS);
		const jobSignal = signal ? AbortSignal.any([signal, deadline]) : deadline;
		const options: VideoOptions = {
			// A billable POST must not replay, even if another credential is available.
			apiKey: params.job_id
				? resolveApiKey
				: context => (context.error === undefined ? resolveApiKey(context) : undefined),
			fetch: ctx.fetch,
			signal: jobSignal,
		};
		const initial = params.job_id
			? await pollVideo(model, params.job_id, options)
			: await submitVideo(model, { prompt: params.prompt }, options);
		// Only the submission is single-attempt; subsequent reads can recover authentication.
		options.apiKey = resolveApiKey;
		const jobId = initial.id;
		const modelId = formatModelString(model);
		const details = { jobId, model: modelId, outputPath };
		const temporaryPath = `${outputPath}.${crypto.randomUUID()}.tmp`;
		try {
			let job = initial;
			while (job.status !== "completed") {
				if (job.status === "failed" || job.status === "cancelled" || job.status === "expired") {
					return {
						isError: true,
						content: [
							{
								type: "text",
								text: `Video job ${jobId} (${modelId}) ${job.status}${job.error ? `: ${job.error}` : "."}`,
							},
						],
						details,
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
						text: `Video job ${jobId} (${modelId}) did not finish locally (${error instanceof Error ? error.message : String(error)}). Resume with job_id=${JSON.stringify(jobId)} and model=${JSON.stringify(modelId)} rather than submitting again.`,
					},
				],
				details,
			};
		}
		return {
			content: [
				{
					type: "text",
					text: `Saved video to ${formatPathRelativeToCwd(outputPath, cwd)} (job ${jobId}, model ${modelId}).`,
				},
			],
			details,
		};
	},
};
