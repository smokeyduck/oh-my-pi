import { describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import type {
	ExtensionAskDialogQuestion,
	ExtensionUIDialogOptions,
} from "@oh-my-pi/pi-coding-agent/extensibility/extensions";
import { MAX_RPC_FRAME_BYTES } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-frame";
import {
	type PendingExtensionRequest,
	reportDroppedPrompt,
	type RpcExtensionUIResponse,
	requestRpcAskDialog,
	requestRpcDialog,
	requestRpcFormDialog,
	requestRpcInput,
	requestRpcSelect,
} from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-mode";
import { encodeWav } from "@oh-my-pi/pi-coding-agent/tts/wav";
import { isRecord, readJsonl, TempDir } from "@oh-my-pi/pi-utils";

type Frame = Record<string, unknown>;

function respond(pendingRequests: Map<string, PendingExtensionRequest>, id: string, payload: object): void {
	const request = pendingRequests.get(id);
	if (!request) throw new Error(`Expected pending RPC dialog request ${id}`);
	request.resolve({ type: "extension_ui_response", id, ...payload } as RpcExtensionUIResponse);
}

async function startStartupDialogFixture(temp: TempDir): Promise<Bun.Subprocess<"pipe", "pipe", "pipe">> {
	const extensionPath = temp.join("startup.mjs");
	await Bun.write(
		extensionPath,
		`
export default function(pi) {
  globalThis.fetch = async () => { throw new Error("Offline startup fixture refuses network"); };
  pi.on("session_start", async (_event, ctx) => {
    try {
      if (await ctx.ui.confirm("Startup confirmation", "Continue initialization?")) {
        const name = await ctx.ui.input("Startup name");
        await pi.setSessionName(name);
      }
    } catch (error) {
      // Even a fresh dialog after disconnect must fail rather than pausing
      // the extension's timeout forever.
      await ctx.ui.select("Disconnected startup", ["Retry"]);
      throw error;
    }
  });
}
`,
	);
	return Bun.spawn(
		[
			process.execPath,
			path.join(import.meta.dir, "..", "src", "cli.ts"),
			"--trusted-extension",
			extensionPath,
			"--mode",
			"rpc",
			"--provider",
			"anthropic",
			"--model",
			"claude-sonnet-4-5",
		],
		{
			cwd: temp.path(),
			env: childEnv(temp),
			stdin: "pipe",
			stdout: "pipe",
			stderr: "pipe",
			timeout: 20_000,
		},
	);
}

function childEnv(temp: TempDir): Record<string, string | undefined> {
	return {
		PATH: Bun.env.PATH,
		SystemRoot: Bun.env.SystemRoot,
		// Each isolated HOME must not rebuild Bun's on-disk SDK transpiler cache.
		BUN_RUNTIME_TRANSPILER_CACHE_PATH: "0",
		TEMP: temp.path(),
		TMP: temp.path(),
		HOME: temp.join("home"),
		PI_CODING_AGENT_DIR: temp.join("agent"),
		XDG_CONFIG_HOME: temp.join("config"),
		XDG_DATA_HOME: temp.join("data"),
		XDG_CACHE_HOME: temp.join("cache"),
		CI: "true",
		PI_NO_TITLE: "1",
		PI_TEST_RUNTIME: "1",
	};
}

const scriptedAskProvider = `
import { createAssistantMessageEventStream } from "@oh-my-pi/pi-ai";

export default function (pi) {
	pi.registerProvider("scripted", {
		baseUrl: "http://127.0.0.1:9/v1",
		apiKey: "scripted-key",
		api: "scripted-ask",
		models: [{
			id: "ask",
			name: "Scripted ask",
			reasoning: false,
			input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 32768,
			maxTokens: 1024,
		}],
		streamSimple: (model, context) => {
			const stream = createAssistantMessageEventStream();
			const last = context.messages.findLast(entry => entry.role === "user" || entry.role === "toolResult");
			const text = last?.role === "user" ? last.content.map(part => part.text ?? "").join("") : "";
			const argsAt = text.indexOf('{"html"');
			const message = {
				role: "assistant",
				api: model.api,
				provider: model.provider,
				model: model.id,
				usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
				timestamp: Date.now(),
				content: [{ type: "text", text: "done" }],
				stopReason: "stop",
			};
			stream.push({ type: "start", partial: message });
			if (argsAt >= 0) {
				const toolCall = { type: "toolCall", id: "ask-" + context.messages.length, name: "ask", arguments: JSON.parse(text.slice(argsAt)) };
				message.content = [toolCall];
				message.stopReason = "toolUse";
				stream.push({ type: "toolcall_start", contentIndex: 0, partial: message });
				stream.push({ type: "toolcall_end", contentIndex: 0, toolCall, partial: message });
			}
			stream.push({ type: "done", reason: message.stopReason, message });
			return stream;
		},
	});
}
`;

/** In-process dialog plumbing: the pending map, the emitted frames, and a way to answer one. */
function dialogHarness() {
	const pendingRequests = new Map<string, PendingExtensionRequest>();
	const output = vi.fn<(frame: object) => void>();
	const frame = (index = 0) => output.mock.calls[index]?.[0] as Frame;
	return {
		pendingRequests,
		output,
		frame,
		/** Normalized like the wire: `undefined` fields dropped. */
		wire: (index = 0) => JSON.parse(JSON.stringify(frame(index))),
		respond(payload: object, index = 0) {
			const id = frame(index)?.id;
			if (typeof id !== "string") throw new Error(`Expected RPC dialog request at frame ${index}`);
			respond(pendingRequests, id, payload);
		},
	};
}

const CLI = path.join(import.meta.dir, "..", "src", "cli.ts");
const SRC = path.resolve(import.meta.dir, "../src");

/** Spawns `args` headless and isolated under `temp`, marked as a test runtime so it never reaches the OS keychain. */
function spawnChild(temp: TempDir, args: string[], timeout = 20_000) {
	return Bun.spawn([process.execPath, ...args], {
		cwd: temp.path(),
		env: {
			PATH: Bun.env.PATH,
			HOME: temp.join("home"),
			PI_CODING_AGENT_DIR: temp.join("agent"),
			XDG_CONFIG_HOME: temp.join("config"),
			XDG_DATA_HOME: temp.join("data"),
			XDG_CACHE_HOME: temp.join("cache"),
			CI: "true",
			PI_NO_TITLE: "1",
			PI_TEST_RUNTIME: "1",
		},
		stdin: "pipe",
		stdout: "pipe",
		stderr: "pipe",
		timeout,
	});
}

describe("RPC extension UI", () => {
	it("answers startup dialogs before ready and gates queued commands and negotiation until initialization completes", async () => {
		await using temp = await TempDir.create("@rpc-startup-ui-");
		const child = await startStartupDialogFixture(temp);
		const stderr = new Response(child.stderr).text();
		const send = async (frame: object) => {
			child.stdin.write(`${JSON.stringify(frame)}\n`);
			await child.stdin.flush();
		};
		const observed: string[] = [];
		let state: unknown;
		try {
			// Both arrive before session_start finishes; negotiation must not change
			// the framing advertised by ready or let ordinary commands race init.
			await send({ type: "negotiate_protocol", protocolVersion: 2, id: "negotiate" });
			await send({ type: "get_state", id: "early-state" });
			for await (const frame of readJsonl<unknown>(child.stdout)) {
				if (!isRecord(frame)) continue;
				if (frame.type === "extension_ui_request" && frame.method === "confirm") {
					observed.push("confirm");
					await send({ type: "extension_ui_response", id: frame.id, confirmed: true });
				} else if (frame.type === "extension_ui_request" && frame.method === "input") {
					observed.push("input");
					await send({ type: "extension_ui_response", id: frame.id, value: "initialized-by-host" });
				} else if (frame.type === "ready") {
					observed.push("ready");
					expect(frame.protocolVersion).toBe(1);
				} else if (frame.type === "response" && frame.id === "negotiate") {
					observed.push("negotiate");
					expect(frame).toMatchObject({ success: true, data: { protocolVersion: 2 } });
				} else if (frame.type === "response" && frame.id === "early-state") {
					observed.push("state");
					state = frame;
					child.stdin.end();
				}
			}
			expect(await child.exited).toBe(0);
			expect(observed).toEqual(["confirm", "input", "ready", "negotiate", "state"]);
			expect(state).toMatchObject({ success: true, data: { sessionName: "initialized-by-host" } });
		} finally {
			child.kill();
			await child.exited;
			await stderr;
		}
	}, 30_000);

	it("settles active and subsequent startup dialogs when stdin disconnects instead of wedging initialization", async () => {
		await using temp = await TempDir.create("@rpc-startup-disconnect-");
		const child = await startStartupDialogFixture(temp);
		const stderr = new Response(child.stderr).text();
		let disconnected = false;
		let extensionError: unknown;
		try {
			for await (const frame of readJsonl<unknown>(child.stdout)) {
				if (!isRecord(frame)) continue;
				if (frame.type === "extension_ui_request" && frame.method === "confirm") {
					disconnected = true;
					child.stdin.end();
				} else if (frame.type === "extension_error") {
					extensionError = frame;
				}
			}
			expect(disconnected).toBe(true);
			expect(await child.exited).toBe(0);
			expect(extensionError).toMatchObject({
				event: "session_start",
				error: expect.stringContaining("RPC client disconnected"),
			});
		} finally {
			child.kill();
			await child.exited;
			await stderr;
		}
	}, 30_000);

	it("returns a dropped prompt and its images to the host editor", () => {
		const output = vi.fn<(frame: object) => void>();

		reportDroppedPrompt(output, {
			text: "keep my exact prompt",
			images: [{ type: "image", data: "cG5n", mimeType: "image/png" }],
		});

		expect(output).toHaveBeenCalledWith({
			type: "extension_ui_request",
			id: expect.any(String),
			method: "set_editor_text",
			text: "keep my exact prompt",
			images: [{ type: "image", data: "cG5n", mimeType: "image/png" }],
			prepend: true,
		});
	});
});

/** Spawns an offline SDK runtime with the given inline `extensions` and `runRpcMode` options source. */
async function spawnRuntime(temp: TempDir, extensions: string, rpcOptions = "") {
	const fixturePath = temp.join("runtime.ts");
	await Bun.write(
		fixturePath,
		`
import { createAgentSession, Settings } from ${JSON.stringify(path.join(SRC, "sdk.ts"))};
import { runRpcMode } from ${JSON.stringify(path.join(SRC, "modes/rpc/rpc-mode.ts"))};
globalThis.fetch = async () => { throw new Error("Offline UI fixture refuses network"); };
let extensionState;
const { session } = await createAgentSession({
  cwd: process.cwd(),
  toolNames: [],
  enableMCP: false,
  enableLsp: false,
  disableExtensionDiscovery: true,
  settings: Settings.isolated({ "compaction.enabled": false }),
  extensions: [${extensions}],
});
await runRpcMode(session${rpcOptions ? `, ${rpcOptions}` : ""});
`,
	);
	return spawnChild(temp, [fixturePath]);
}

type Child = Bun.Subprocess<"pipe", "pipe", "pipe">;

async function sendFrame(child: Child, frame: object): Promise<void> {
	child.stdin.write(`${JSON.stringify(frame)}\n`);
	await child.stdin.flush();
}

/**
 * Request/response client over a spawned RPC child. Extension UI requests are answered by
 * `onUiRequest` (no answer when it returns undefined); `request` resolves the frame of
 * `resultType` carrying the request's id, or rejects with stderr once stdout ends.
 */
function rpcClient(child: Child, onUiRequest: (frame: Frame) => object | undefined) {
	const stderr = new Response(child.stderr).text();
	const waiters = new Map<string, PromiseWithResolvers<Frame>>();
	const frames: Frame[] = [];
	const reader = (async () => {
		for await (const frame of readJsonl<unknown>(child.stdout)) {
			if (!isRecord(frame)) continue;
			frames.push(frame);
			if (frame.type === "extension_ui_request") {
				const reply = onUiRequest(frame);
				if (reply)
					await sendFrame(child, {
						type: "extension_ui_response",
						id: frame.id,
						...reply,
					});
			}
			waiters.get(`${frame.type}:${frame.id}`)?.resolve(frame);
		}
		const error = new Error(`RPC child stdout ended: ${await stderr}`);
		for (const waiter of waiters.values()) waiter.reject(error);
	})();
	return {
		frames,
		request(frame: Frame & { id: string }, resultType = "response"): Promise<Frame> {
			const waiter = Promise.withResolvers<Frame>();
			waiters.set(`${resultType}:${frame.id}`, waiter);
			void sendFrame(child, frame);
			return waiter.promise;
		},
		async close() {
			child.stdin.end();
			child.kill();
			await child.exited;
			await reader;
		},
	};
}

describe("RPC extension UI over a live process", () => {
	it("keeps secrets management local and round-trips only masked values through UI", async () => {
		await using temp = await TempDir.create("@rpc-secrets-");
		const child = await spawnRuntime(
			temp,
			`pi => {
			pi.on("input", (event, ctx) => {
				ctx.ui.notify(event.text);
				throw new Error("Secrets input must not reach hooks");
			});
		}`,
		);
		const id = "release-api";
		const first = "synthetic-first-private-value";
		const second = "synthetic-second-private-value";
		const inlineValue = "synthetic-inline-private-value";
		let value = first;
		let confirm = true;
		const notices = new Map<string, PromiseWithResolvers<void>>();
		function awaitNotice(message: string): Promise<void> {
			const waiter = Promise.withResolvers<void>();
			notices.set(message, waiter);
			return waiter.promise;
		}
		const client = rpcClient(child, frame => {
			if (frame.method === "input") {
				return { value: frame.title === "Name for the secret" ? id : value };
			}
			if (frame.method === "confirm") {
				if (!confirm) notices.get("declined")?.resolve();
				return { confirmed: confirm };
			}
			if (frame.method === "select") return { value: id };
			if (frame.method === "notify" && typeof frame.message === "string") notices.get(frame.message)?.resolve();
		});
		try {
			for (const [type, message] of [
				["prompt", `/secrets:add ${inlineValue}`],
				["prompt", `=>\n1. Other text\n3. /secrets:add ${inlineValue}`],
				["steer", `/secrets ${inlineValue}`],
				["follow_up", `/secrets ${inlineValue}`],
				["abort_and_prompt", `/secrets ${inlineValue}`],
			] as const) {
				const reply = await client.request({ type, message, id: `reject-${type}-${message.length}` });
				expect(reply).toMatchObject({ success: false });
			}
			const saved = awaitNotice(`Saved @s:${id}`);
			expect(await client.request({ type: "prompt", id: "add", message: "/secrets add" })).toMatchObject({
				success: true,
				data: { agentInvoked: false },
			});
			await saved;
			value = second;
			confirm = false;
			const declined = awaitNotice("declined");
			await client.request({ type: "prompt", id: "overwrite", message: "/secrets add" });
			await declined;
			// The decline response is written before the next request is read by Core.
			value = first;
			const savedAgain = awaitNotice(`Saved @s:${id}`);
			await client.request({ type: "prompt", id: "add-existing", message: "/secrets add" });
			await savedAgain;
			expect(await client.request({ type: "prompt", id: "list", message: "/secrets list" })).toMatchObject({
				success: true,
				data: { agentInvoked: false },
			});
			confirm = true;
			const removed = awaitNotice(`Removed @s:${id}`);
			await client.request({ type: "prompt", id: "rm", message: "/secrets rm" });
			await removed;
			const transcript = await client.request({ type: "get_messages", id: "transcript" });
			expect(transcript).toMatchObject({ success: true, data: { messages: [] } });
			const frames = client.frames;
			const dialogFrames = frames.filter(frame => frame.type === "extension_ui_request");
			expect(dialogFrames.filter(frame => frame.method === "input")).toEqual(
				Array.from({ length: 3 }).flatMap(() => [
					expect.objectContaining({ title: "Name for the secret", secret: true }),
					expect.objectContaining({ title: "Secret value", secret: true }),
				]),
			);
			expect(dialogFrames.filter(frame => frame.method === "confirm").map(frame => frame.title)).toEqual([
				"Overwrite secret?",
				"Remove secret?",
			]);
			expect(dialogFrames).toContainEqual(expect.objectContaining({ method: "select", options: [id] }));
			expect(frames).toContainEqual(
				expect.objectContaining({ type: "command_output", text: expect.stringContaining(`@s:${id}`) }),
			);
			const output = JSON.stringify(frames);
			for (const secret of [first, second, inlineValue]) expect(output).not.toContain(secret);
			expect(frames.some(frame => frame.type === "agent_start")).toBe(false);
		} finally {
			await client.close();
		}
	}, 15_000);

	it("keeps extension dialogs headless while tool selections round-trip", async () => {
		await using temp = await TempDir.create("rpc-headless-tool-ui-");
		const child = await spawnRuntime(
			temp,
			`pi => {
    pi.on("session_start", async (_event, ctx) => {
      const confirmed = await ctx.ui.confirm("Extension confirm", "Must not reach the host");
      ctx.ui.notify("Extension notification");
      extensionState = { hasUI: ctx.hasUI, confirmed };
    });
  }`,
			`{
  headless: true,
  setToolUIContext(ui, hasUI) {
    void ui.select("Tool choice", ["Keep", "Deploy"]).then(selected => {
      ui.notify(JSON.stringify({ toolHasUI: hasUI, selected, extension: extensionState }));
    });
  },
}`,
		);
		const stderr = new Response(child.stderr).text();
		const requests: Frame[] = [];
		let result: unknown;
		try {
			for await (const frame of readJsonl<unknown>(child.stdout)) {
				if (!isRecord(frame) || frame.type !== "extension_ui_request") continue;
				requests.push(frame);
				if (frame.method === "select") {
					await sendFrame(child, {
						type: "extension_ui_response",
						id: frame.id,
						value: "Deploy",
					});
				} else if (frame.method === "notify") {
					result = JSON.parse(String(frame.message));
					break;
				} else {
					throw new Error(`Unexpected extension UI: ${JSON.stringify(frame)}`);
				}
			}
		} finally {
			child.stdin.end();
			await child.exited;
		}
		expect(result, await stderr).toEqual({
			toolHasUI: true,
			selected: "Deploy",
			extension: { hasUI: false, confirmed: false },
		});
		expect(requests.map(frame => frame.method)).toEqual(["select", "notify"]);
		expect(requests[0]).toMatchObject({
			title: "Tool choice",
			options: ["Keep", "Deploy"],
		});
	}, 30_000);

	/** An RPC runtime whose extension awaits a form in `session_start` and has a `/probe` command. */
	const startupDialogRuntime = (temp: TempDir) =>
		spawnRuntime(
			temp,
			`pi => {
    pi.registerCommand("probe", {
      // A command's context is built per call, so it sees whether set_ask_dialog took effect.
      handler: async (_args, ctx) => ctx.ui.notify("askDialog:" + typeof ctx.ui.askDialog),
    });
    pi.on("session_start", async (_event, ctx) => {
      ctx.ui.notify(JSON.stringify((await ctx.ui.formDialog("<form><input name='trust'></form>"))?.data));
    });
  }`,
		);

	it("answers a dialog session_start awaits, running commands sent meanwhile only after startup, in order", async () => {
		await using temp = await TempDir.create("rpc-startup-dialog-");
		const child = await startupDialogRuntime(temp);
		const stderr = new Response(child.stderr).text();
		const seen: string[] = [];
		let formId: unknown;
		for await (const frame of readJsonl<unknown>(child.stdout)) {
			if (!isRecord(frame)) continue;
			if (frame.type === "extension_ui_request" && frame.method === "form") {
				formId = frame.id;
				// Held until startup finishes; set_ask_dialog is served during startup independently of forms.
				for (const id of ["s1", "s2"]) child.stdin.write(`${JSON.stringify({ id, type: "get_state" })}\n`);
				child.stdin.write(`${JSON.stringify({ id: "p", type: "prompt", message: "/probe" })}\n`);
				child.stdin.write(`${JSON.stringify({ id: "s3", type: "get_state" })}\n`);
				await sendFrame(child, {
					id: "ask",
					type: "set_ask_dialog",
					enabled: true,
				});
			} else if (frame.type === "response" && frame.id === "ask") {
				seen.push("ask");
				await sendFrame(child, {
					type: "extension_ui_response",
					id: formId,
					data: { trust: "yes" },
				});
			} else if (frame.type === "extension_ui_request" && frame.method === "notify") {
				seen.push(String(frame.message));
			} else if (frame.type === "response" && typeof frame.id === "string" && /^(s\d|p)$/.test(frame.id)) {
				seen.push(`${frame.id}:${frame.success}`);
				// Drain stdout to its end: closing the reader early would break the child's output pipe.
				if (frame.id === "s3") child.stdin.end();
			}
		}
		await child.exited;
		// The probe's own frames race the later state responses; every other frame's order is fixed.
		expect(
			seen.filter(entry => entry !== "p:true" && entry !== "askDialog:function"),
			await stderr,
		).toEqual(["ask", '{"trust":"yes"}', "s1:true", "s2:true", "s3:true"]);
		expect(seen).toContain("askDialog:function");
	}, 30_000);

	it("rejects a dialog session_start awaits when stdin closes, so the process still exits", async () => {
		await using temp = await TempDir.create("rpc-startup-dialog-eof-");
		const child = await startupDialogRuntime(temp);
		const stderr = new Response(child.stderr).text();
		for await (const frame of readJsonl<unknown>(child.stdout)) {
			if (isRecord(frame) && frame.type === "extension_ui_request" && frame.method === "form") child.stdin.end();
		}
		const exitCode = await child.exited;
		expect({ exitCode, signal: child.signalCode }, await stderr).toEqual({
			exitCode: 0,
			signal: null,
		});
	}, 30_000);

	it("rejects secret login input, completes ordinary OAuth input, and logs the stored account out", async () => {
		await using temp = await TempDir.create("rpc-login-");
		const extensionPath = temp.join("login.mjs");
		await Bun.write(
			extensionPath,
			`
export default function(pi) {
  globalThis.fetch = async () => { throw new Error("Offline login fixture refuses network"); };
  // rpc-alias is a second login for rpc-ordinary's credentials, like openai-codex-device.
  for (const [id, secret, storeCredentialsAs] of [["rpc-secret", true], ["rpc-ordinary", false], ["rpc-alias", false, "rpc-ordinary"]]) {
    pi.registerProvider(id, {
      baseUrl: "http://127.0.0.1:9/v1",
      api: "openai-completions",
      models: [{ id: "fixture", name: "Offline fixture", reasoning: false, input: ["text"], contextWindow: 4096, maxTokens: 512, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } }],
      oauth: {
        name: id,
        storeCredentialsAs,
        login: async callbacks => {
          callbacks.onAuth({ url: "https://example.invalid/authorize" });
          return callbacks.onPrompt({ message: id, ...(secret ? { secret: true } : {}) });
        }
      }
    });
  }
}
`,
		);
		const child = spawnChild(temp, [
			CLI,
			"--trusted-extension",
			extensionPath,
			"--mode",
			"rpc",
			"--provider",
			"anthropic",
			"--model",
			"claude-sonnet-4-5",
		]);
		const inputTitles: string[] = [];
		const rpc = rpcClient(child, frame => {
			if (frame.method !== "input") return undefined;
			inputTitles.push(String(frame.title));
			return { value: crypto.randomUUID() };
		});
		const providers = (...expected: Array<[string, boolean]>) => ({
			data: {
				providers: expect.arrayContaining(
					expected.map(([id, authenticated]) => expect.objectContaining({ id, authenticated })),
				),
			},
		});
		try {
			expect(
				await rpc.request({
					type: "login",
					providerId: "rpc-secret",
					id: "secret",
				}),
			).toMatchObject({
				command: "login",
				success: false,
				error: expect.stringContaining("requires secret input"),
			});
			expect(
				await rpc.request({
					type: "login",
					providerId: "rpc-ordinary",
					id: "ordinary",
				}),
			).toMatchObject({
				command: "login",
				success: true,
			});
			expect(inputTitles).toEqual(["rpc-ordinary"]);
			// The alias stores under rpc-ordinary, so it is authenticated by the same credential.
			expect(await rpc.request({ type: "get_login_providers", id: "loggedIn" })).toMatchObject(
				providers(["rpc-ordinary", true], ["rpc-alias", true]),
			);
			const accounts = await rpc.request({
				type: "get_logout_accounts",
				providerId: "rpc-alias",
				id: "accounts",
			});
			// Read before matching: Bun's toMatchObject strips fields matched by objectContaining.
			const credentialId = ((accounts.data as Frame).accounts as Frame[])[0]!.credentialId;
			expect(accounts).toMatchObject({
				success: true,
				data: {
					accounts: [expect.objectContaining({ provider: "rpc-ordinary", active: true })],
				},
			});
			expect(
				await rpc.request({
					type: "logout",
					providerId: "rpc-alias",
					credentialId,
					id: "logout",
				}),
			).toEqual({
				id: "logout",
				type: "response",
				command: "logout",
				success: true,
				data: {},
			});
			expect(
				await rpc.request({
					type: "logout",
					providerId: "rpc-ordinary",
					credentialId,
					id: "stale",
				}),
			).toMatchObject({
				success: false,
				error: expect.stringContaining("is not stored for rpc-ordinary"),
			});
			// Without a provider the credential store would list every provider's accounts.
			expect(await rpc.request({ type: "get_logout_accounts", id: "noProvider" })).toMatchObject({ success: false });
			expect(await rpc.request({ type: "get_login_providers", id: "providers" })).toMatchObject({
				success: true,
				...providers(["rpc-secret", false], ["rpc-ordinary", false], ["rpc-alias", false]),
			});
		} finally {
			await rpc.close();
		}
	}, 30_000);

	it.skipIf(process.platform === "win32")(
		"reports why Antigravity CLI cannot log in over RPC",
		async () => {
			await using temp = await TempDir.create("rpc-agy-login-");
			const agy = temp.join("agy");
			const clientId = "1071006060591-tmhssin2h21lcre235vtolojh4g403ep.apps.googleusercontent.com";
			const url = `https://accounts.google.com/o/oauth2/auth?client_id=${clientId}`;
			await Bun.write(agy, `#!/bin/sh\nprintf '%s\\n' '${url}'\nread -r code\n`);
			await fs.chmod(agy, 0o700);
			const envFile = temp.join("agy.env");
			await Bun.write(envFile, `PI_AGY_PATH=${agy}\n`);
			const child = spawnChild(temp, [
				`--env-file=${envFile}`,
				CLI,
				"--mode",
				"rpc",
				"--provider",
				"anthropic",
				"--model",
				"claude-sonnet-4-5",
				"--no-session",
				"--no-tools",
				"--no-extensions",
				"--no-skills",
				"--no-rules",
			]);
			const uiMethods: string[] = [];
			const rpc = rpcClient(child, frame => {
				if (frame.method !== "input" && frame.method !== "open_url") return undefined;
				uiMethods.push(frame.method);
				if (frame.method === "input") return uiMethods.length === 1 ? { value: "yes" } : { cancelled: true };
				return undefined;
			});
			try {
				expect(await rpc.request({ type: "login", providerId: "antigravity-cli", id: "login" })).toMatchObject({
					command: "login",
					success: false,
					error: expect.stringMatching(/requires secret input.*Use the terminal UI to log in/),
				});
				expect(uiMethods).toEqual(["input", "open_url"]);
			} finally {
				await rpc.close();
			}
		},
		30_000,
	);

	it("cancels a login when the host dismisses its authorization URL", async () => {
		await using temp = await TempDir.create("@rpc-login-cancel-");
		await using fixture = await startLoginFixture(
			temp,
			`
export default function(pi) {
  globalThis.fetch = async () => { throw new Error("Offline login fixture refuses network"); };
  const logins = {
    // Paste-code flows ask for the code while the browser step is still pending.
    "rpc-paste": async callbacks => {
      callbacks.onAuth({ url: "https://example.invalid/authorize" });
      return callbacks.onPrompt({ message: "Paste the authorization code" });
    },
    // Loopback flows wait on their callback server until the login signal stops them.
    "rpc-wait": callbacks => new Promise((_resolve, reject) => {
      callbacks.onAuth({ url: "https://example.invalid/authorize" });
      callbacks.signal?.addEventListener("abort", () => reject(new Error("callback server stopped")), { once: true });
    }),
  };
  for (const [id, login] of Object.entries(logins)) {
    pi.registerProvider(id, {
      baseUrl: "http://127.0.0.1:9/v1",
      api: "openai-completions",
      models: [{
        id: "fixture",
        name: "Offline fixture",
        reasoning: false,
        input: ["text"],
        contextWindow: 4096,
        maxTokens: 512,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }
      }],
      oauth: { name: id, login }
    });
  }
}
`,
		);
		const { login, idOf } = fixture;

		// Done acknowledges the URL; it must not cancel the login.
		const acknowledged = await login("rpc-paste", request =>
			request.method === "open_url" ? { value: "done" } : request.method === "input" ? { value: "code" } : undefined,
		);
		expect(acknowledged.response).toMatchObject({ command: "login", success: true });
		expect(acknowledged.requests.some(request => request.method === "cancel")).toBe(false);

		// A host that never answers the URL gets its dialog closed when the login ends.
		const unanswered = await login("rpc-paste", request =>
			request.method === "input" ? { value: "code" } : undefined,
		);
		expect(unanswered.response).toMatchObject({ command: "login", success: true });
		expect(unanswered.requests).toContainEqual(
			expect.objectContaining({ method: "cancel", targetId: idOf(unanswered.requests, "open_url") }),
		);

		// The paste-code prompt closes with the login instead of waiting out its timeout.
		const pasteCancelled = await login("rpc-paste", request =>
			request.method === "open_url" ? { cancelled: true } : undefined,
		);
		expect(pasteCancelled.response).toMatchObject({
			command: "login",
			success: false,
			error: "Login cancelled",
			code: "login_cancelled",
		});
		expect(pasteCancelled.requests).toContainEqual(
			expect.objectContaining({ method: "cancel", targetId: idOf(pasteCancelled.requests, "input") }),
		);

		// A provider waiting on its callback is stopped through the login signal.
		const waitCancelled = await login("rpc-wait", request =>
			request.method === "open_url" ? { cancelled: true } : undefined,
		);
		expect(waitCancelled.response).toMatchObject({ command: "login", success: false, code: "login_cancelled" });

		// Dismissing the paste-code prompt is the same cancel; a prompt that timed out is a failure.
		const promptCancelled = await login("rpc-paste", request =>
			request.method === "input" ? { cancelled: true } : undefined,
		);
		expect(promptCancelled.response).toMatchObject({ command: "login", success: false, code: "login_cancelled" });
		const promptTimedOut = await login("rpc-paste", request =>
			request.method === "input" ? { cancelled: true, timedOut: true } : undefined,
		);
		expect(promptTimedOut.response).toMatchObject({ command: "login", success: false });
		expect(promptTimedOut.response).not.toHaveProperty("code");
	}, 30_000);

	it("names the authorization URL on a login prompt asked after it, so a host can show both", async () => {
		await using temp = await TempDir.create("@rpc-login-key-");
		await using fixture = await startLoginFixture(
			temp,
			`
export default function(pi) {
  globalThis.fetch = async () => { throw new Error("Offline login fixture refuses network"); };
  pi.registerProvider("rpc-key", {
    baseUrl: "http://127.0.0.1:9/v1",
    api: "openai-completions",
    models: [{
      id: "fixture",
      name: "Offline fixture",
      reasoning: false,
      input: ["text"],
      contextWindow: 4096,
      maxTokens: 512,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }
    }],
    oauth: {
      name: "rpc-key",
      login: async callbacks => {
        await callbacks.onPrompt({ message: "Region" });
        callbacks.onAuth({ url: "https://example.invalid/keys" });
        return callbacks.onPrompt({ message: "Paste your key", placeholder: "sk-...", allowEmpty: true });
      }
    }
  });
}
`,
		);
		const { login, idOf } = fixture;

		// The host leaves the URL dialog up, as a GUI does while the user fetches the key.
		const { response, requests } = await login("rpc-key", request =>
			request.method === "input" ? { value: "answer" } : undefined,
		);

		expect(response).toMatchObject({ command: "login", success: true });
		const [before, after] = requests.filter(request => request.method === "input");
		expect(before).toMatchObject({ title: "Region" });
		// Nothing is on screen yet for a prompt before the URL to join.
		expect(before).not.toHaveProperty("loginPromptFor");
		expect(before).not.toHaveProperty("allowEmpty");
		expect(after).toMatchObject({
			title: "Paste your key",
			placeholder: "sk-...",
			loginPromptFor: idOf(requests, "open_url"),
			allowEmpty: true,
		});
		// Pasted-code hosts close this field when a browser signs in; a key has no browser to wait for.
		expect(after).not.toHaveProperty("authCodeFor");
	}, 30_000);

	it("shows Anthropic's paste-code prompt with its URL dialog and closes both when the browser signs in", async () => {
		await using temp = await TempDir.create("@rpc-login-paste-");
		// Offline token endpoint: it accepts the codes this test hands out and
		// refuses every other request (identity and model discovery fail quietly).
		await using fixture = await startLoginFixture(
			temp,
			`
export default function() {
  globalThis.fetch = async (input, init) => {
    const url = input instanceof Request ? input.url : String(input);
    if (url.startsWith("https://api.anthropic.com/v1/oauth/token")) {
      const { code } = JSON.parse(String(init?.body));
      if (code === "browser-code" || code === "pasted-code") {
        return Response.json({ access_token: "at-" + code, refresh_token: "rt", expires_in: 3600 });
      }
      return new Response("bad code", { status: 400 });
    }
    throw new Error("Offline login fixture refuses network");
  };
}
`,
		);
		const { login, idOf } = fixture;
		const authorizeParams = (requests: Record<string, unknown>[]) =>
			new URL(String(requests.find(request => request.method === "open_url")?.url)).searchParams;

		// The browser reaches the callback first: the unanswered paste prompt and URL dialog close.
		const browser: Promise<Response>[] = [];
		const viaBrowser = await login("anthropic", request => {
			if (request.method !== "open_url") return undefined;
			const params = new URL(String(request.url)).searchParams;
			const callback = new URL(params.get("redirect_uri") ?? "");
			callback.searchParams.set("code", "browser-code");
			callback.searchParams.set("state", params.get("state") ?? "");
			browser.push(fetch(callback));
			return undefined;
		});
		await Promise.all(browser);
		expect(viaBrowser.response).toMatchObject({ command: "login", success: true });
		const urlId = idOf(viaBrowser.requests, "open_url");
		const promptId = idOf(viaBrowser.requests, "input");
		expect(viaBrowser.requests).toContainEqual(expect.objectContaining({ method: "input", authCodeFor: urlId }));
		expect(viaBrowser.requests).toContainEqual(expect.objectContaining({ method: "cancel", targetId: promptId }));
		expect(viaBrowser.requests).toContainEqual(expect.objectContaining({ method: "cancel", targetId: urlId }));

		// Pasting the code completes the sign-in the same way.
		let state = "";
		const viaPaste = await login("anthropic", request => {
			if (request.method === "open_url") state = authorizeParams([request]).get("state") ?? "";
			return request.method === "input" ? { value: `pasted-code#${state}` } : undefined;
		});
		expect(viaPaste.response).toMatchObject({ command: "login", success: true });
	}, 30_000);

	it("routes a provider's login-warning acceptance to the host before any auth URL (#19523)", async () => {
		await using temp = await TempDir.create("@rpc-login-warning-");
		const child = Bun.spawn(
			[
				process.execPath,
				path.join(import.meta.dir, "..", "src", "cli.ts"),
				"--mode",
				"rpc",
				"--provider",
				"anthropic",
				"--model",
				"claude-sonnet-4-5",
			],
			{
				cwd: temp.path(),
				env: childEnv(temp),
				stdin: "pipe",
				stdout: "pipe",
				stderr: "pipe",
				timeout: 20_000,
			},
		);
		const stdout = new Response(child.stdout).body;
		if (!stdout) throw new Error("RPC login fixture did not expose stdout");
		const stderr = new Response(child.stderr).text();
		const send = async (frame: object) => {
			child.stdin.write(`${JSON.stringify(frame)}\n`);
			await child.stdin.flush();
		};
		const inputTitles: string[] = [];
		let loginResponse: unknown;
		try {
			// antigravity-cli declares `login-warning`; declining it must cancel before any login work starts.
			await send({ type: "login", providerId: "antigravity-cli", id: "login" });
			for await (const frame of readJsonl<unknown>(stdout)) {
				if (!isRecord(frame)) continue;
				if (frame.type === "extension_ui_request" && frame.method === "input") {
					if (typeof frame.id !== "string" || typeof frame.title !== "string") {
						throw new Error("RPC input request did not carry string id and title");
					}
					inputTitles.push(frame.title);
					await send({ type: "extension_ui_response", id: frame.id, value: "no" });
				} else if (frame.type === "response" && frame.id === "login") {
					loginResponse = frame;
					break;
				}
			}
		} finally {
			child.stdin.end();
			child.kill();
			await child.exited;
		}

		if (!loginResponse) throw new Error(`RPC login fixture did not finish: ${await stderr}`);
		await stderr;
		expect(inputTitles).toEqual([expect.stringContaining("use at your own risk")]);
		expect(loginResponse).toMatchObject({
			type: "response",
			command: "login",
			success: false,
			error: "Login cancelled",
		});
	}, 30_000);
});

describe("RPC select, input, and dialog requests", () => {
	it.each([
		{
			name: "keeps the label-only wire shape for bare options",
			options: ["Keep", "Deploy"],
			extra: {},
		},
		{
			name: "emits aligned trimmed descriptions",
			options: [
				"Keep",
				{ label: "Deploy", description: " Push to production " },
				{ label: "Preview", description: "   " },
			],
			extra: { optionDetails: [{}, { description: "Push to production" }, {}] },
		},
		{
			name: "carries checkbox state so hosts can show already-checked options",
			options: ["pytest", "go-quality", "Deploy", "Done selecting"],
			select: {
				initialIndex: 2,
				selectionMarker: "checkbox" as const,
				checkedIndices: [0, 1],
				markableCount: 3,
			},
			extra: {
				initialIndex: 2,
				selectionMarker: "checkbox",
				checkedIndices: [0, 1],
				markableCount: 3,
			},
		},
	])("select $name and resolves with the chosen label", async ({ options, select, extra }) => {
		const dialog = dialogHarness();
		const result = requestRpcSelect(dialog.pendingRequests, dialog.output, "Action", [...options], select);
		expect(dialog.wire()).toEqual({
			type: "extension_ui_request",
			id: dialog.frame().id,
			method: "select",
			title: "Action",
			options: options.map(option => (typeof option === "string" ? option : option.label)),
			...extra,
		});
		dialog.respond({ value: "Deploy" });
		expect(await result).toBe("Deploy");
	});

	it.each([undefined, true, false])("input carries secret=%p on the wire only when given", async secret => {
		const dialog = dialogHarness();
		const result = requestRpcInput(
			dialog.pendingRequests,
			dialog.output,
			"API Key",
			"e.g. sk-…",
			secret === undefined ? undefined : { secret },
		);
		expect(dialog.frame()).toEqual({
			type: "extension_ui_request",
			id: dialog.frame().id,
			method: "input",
			title: "API Key",
			placeholder: "e.g. sk-…",
			timeout: undefined,
			...(secret === undefined ? {} : { secret }),
		});
		expect(Object.hasOwn(dialog.frame(), "secret")).toBe(secret !== undefined);
		dialog.respond({ value: "token" });
		expect(await result).toBe("token");
	});

	it("cancels the remote dialog when its signal aborts", async () => {
		const dialog = dialogHarness();
		const controller = new AbortController();
		const result = requestRpcDialog(
			dialog.pendingRequests,
			dialog.output,
			{ signal: controller.signal },
			false,
			{
				method: "confirm",
				title: "High-risk command",
				message: "Allow this command?",
			},
			response => ("confirmed" in response ? response.confirmed : false),
		);
		const id = dialog.frame().id;
		controller.abort();

		expect(await result).toBe(false);
		expect(dialog.frame()).toEqual({
			type: "extension_ui_request",
			id,
			method: "confirm",
			title: "High-risk command",
			message: "Allow this command?",
		});
		expect(dialog.frame(1)).toEqual({
			type: "extension_ui_request",
			id: expect.any(String),
			method: "cancel",
			targetId: id,
		});
		expect(dialog.pendingRequests.size).toBe(0);
	});
});

/**
 * Starts omp in RPC mode with `extensionSource` loaded as a trusted extension.
 * `login` runs one login, answering each UI request with `answer`'s payload,
 * and returns the requests it emitted with the final response.
 */
async function startLoginFixture(temp: TempDir, extensionSource: string) {
	const extensionPath = temp.join("login.mjs");
	await Bun.write(extensionPath, extensionSource);
	const child = Bun.spawn(
		[
			process.execPath,
			path.join(import.meta.dir, "..", "src", "cli.ts"),
			"--trusted-extension",
			extensionPath,
			"--mode",
			"rpc",
			"--provider",
			"anthropic",
			"--model",
			"claude-sonnet-4-5",
		],
		{
			cwd: temp.path(),
			env: childEnv(temp),
			stdin: "pipe",
			stdout: "pipe",
			stderr: "pipe",
			timeout: 20_000,
		},
	);
	const stdout = new Response(child.stdout).body;
	if (!stdout) throw new Error("RPC login fixture did not expose stdout");
	const stderr = new Response(child.stderr).text();
	const frames = readJsonl<unknown>(stdout)[Symbol.asyncIterator]();
	const send = async (frame: object) => {
		child.stdin.write(`${JSON.stringify(frame)}\n`);
		await child.stdin.flush();
	};
	const login = async (providerId: string, answer: (request: Record<string, unknown>) => object | undefined) => {
		const id = crypto.randomUUID();
		await send({ type: "login", providerId, id });
		const requests: Record<string, unknown>[] = [];
		while (true) {
			const next = await frames.next();
			if (next.done) throw new Error(`RPC login fixture exited during ${providerId}: ${await stderr}`);
			const frame = next.value;
			if (!isRecord(frame)) continue;
			if (frame.type === "response" && frame.id === id) return { requests, response: frame };
			if (frame.type !== "extension_ui_request") continue;
			requests.push(frame);
			const payload = answer(frame);
			if (payload) await send({ type: "extension_ui_response", id: frame.id, ...payload });
		}
	};
	const idOf = (requests: Record<string, unknown>[], method: string) =>
		requests.find(request => request.method === method)?.id;
	return {
		login,
		idOf,
		async [Symbol.asyncDispose]() {
			child.stdin.end();
			child.kill();
			await child.exited;
		},
	};
}

const DEPLOY_FORM = `<form>
  <p>Which target?</p>
  <label><input type="radio" name="target" value="prod" checked> Production</label>
  <label><input type="radio" name="target" value="canary"> Canary</label>
  <label><input type="radio" name="target" value="legacy" disabled> Legacy</label>
  <p>Which checks?</p>
  <label><input type="checkbox" name="checks" value="lint"> Lint</label>
  <label><input type="checkbox" name="checks" value="smoke"> Smoke</label>
  <label><input type="checkbox" name="checks" value="e2e" disabled> End-to-end</label>
  <label>Replicas <input type="number" name="replicas" value="2" min="1"></label>
  <label>Owner <input type="text" name="owner"></label>
  <input type="hidden" name="release" value="r7">
</form>`;
const DEPLOY_DEFAULTS = {
	release: "r7",
	target: "prod",
	checks: [],
	replicas: 2,
	owner: "",
};

/** The protocol v1 limit `RpcFrameEncoder.maxIntactFrameBytes` reports. */
const FRAME_LIMIT = MAX_RPC_FRAME_BYTES - 1;

describe("RPC form dialog", () => {
	/** Opens `html` as a form dialog and answers it with `response`. */
	const DECK_FORM = `<form><booldeck><card name="fix"><p>Fix it?</p></card><card name="ship"><p>Ship it?</p></card></booldeck></form>`;

	function answerForm(html: string, response: object, options?: ExtensionUIDialogOptions) {
		const dialog = dialogHarness();
		const result = requestRpcFormDialog(dialog.pendingRequests, dialog.output, FRAME_LIMIT, html, options);
		dialog.respond(response);
		return { dialog, result };
	}

	it("sends the form in one frame and returns the submitted data checked against it", async () => {
		// Free text stands in as "Other", numbers arrive as text, and hidden inputs keep the form's value.
		const { dialog, result } = answerForm(
			DEPLOY_FORM,
			{
				data: {
					target: "staging",
					checks: ["smoke", "Rollback"],
					replicas: "3",
					owner: "ops",
					release: "tampered",
				},
			},
			{ timeout: 60_000 },
		);
		expect(dialog.frame()).toEqual({
			type: "extension_ui_request",
			id: dialog.frame().id,
			method: "form",
			html: DEPLOY_FORM,
			timeout: 60_000,
		});
		expect(await result).toEqual({
			data: {
				release: "r7",
				target: "staging",
				checks: ["smoke", "Rollback"],
				replicas: 3,
				owner: "ops",
			},
		});
	});

	it.each([
		["no data object", DEPLOY_FORM, { data: ["prod"] }, "must carry a data object"],
		["a field the form lacks", DEPLOY_FORM, { data: { target: "prod", region: "eu" } }, 'unknown field "region"'],
		["a string for a checkbox group", DEPLOY_FORM, { data: { checks: "lint" } }, "must carry an array of strings"],
		[
			"an array for a radio group",
			DEPLOY_FORM,
			{ data: { target: ["prod"] } },
			"must carry one string, not an array",
		],
		["an option checked twice", DEPLOY_FORM, { data: { checks: ["lint", "lint"] } }, 'unexpected value "lint"'],
		[
			"two free-text answers in one group",
			DEPLOY_FORM,
			{ data: { checks: ["Rollback", "Bake"] } },
			'unexpected value "Bake"',
		],
		["a disabled radio option", DEPLOY_FORM, { data: { target: "legacy" } }, 'disabled option "legacy"'],
		["a disabled checkbox option", DEPLOY_FORM, { data: { checks: ["lint", "e2e"] } }, 'disabled option "e2e"'],
		["a number for a text input", DEPLOY_FORM, { data: { owner: 7 } }, 'Form field "owner" must carry a string'],
		[
			"a shared name's entry that no field of that name carries",
			`<form><label><input type="radio" name="pick" value="a"> A</label><label><input type="radio" name="pick" value="b"> B</label><label>Pick <input type="number" name="pick"></label></form>`,
			{ data: { pick: ["a"] } },
			'Form field "pick" must carry',
		],
		[
			"a card answer other than true or false",
			DECK_FORM,
			{ data: { fix: "yes" } },
			'Form card "fix" must carry true or false',
		],
	])("rejects %s", async (_case, html, response, message) => {
		const { dialog, result } = answerForm(html, response);
		await expect(result).rejects.toThrow(message);
		expect(dialog.pendingRequests.size).toBe(0);
	});

	it.each([
		["gives an omitted checkbox group an empty array", DEPLOY_FORM, { target: "prod", replicas: 2 }, DEPLOY_DEFAULTS],
		[
			"accepts an echoed hidden fallback for an unchecked same-name checkbox",
			`<form><input type="hidden" name="enabled" value="off"><label><input type="checkbox" name="enabled" value="on"> Enabled</label></form>`,
			{ enabled: "off" },
			{ enabled: "off" },
		],
		[
			"drops a hidden value echoed inside a checkbox group's array instead of taking it as Other",
			`<form><input type="hidden" name="checks" value="none"><label><input type="checkbox" name="checks" value="lint"> Lint</label><label><input type="checkbox" name="checks" value="smoke"> Smoke</label></form>`,
			{ checks: ["none", "lint"] },
			{ checks: ["lint"] },
		],
		[
			"keeps a selection matching both a same-name hidden value and an enabled option",
			`<form><input type="hidden" name="tier" value="basic"><label>Tier <select name="tier" required><option value="">Pick one</option><option value="basic">Basic</option><option value="pro">Pro</option></select></label></form>`,
			{ tier: "basic" },
			{ tier: "basic" },
		],
		[
			"keeps an Other answer that matches a same-name hidden value",
			`<form><input type="hidden" name="tier" value="custom"><label><input type="radio" name="tier" value="basic" required> Basic</label><label><input type="radio" name="tier" value="pro"> Pro</label></form>`,
			{ tier: "custom" },
			{ tier: "custom" },
		],
		[
			"accepts an answer breaking the form's rules, as form dialogs only flag them",
			`<form><label>Name <input type="text" name="name" required></label><label>Workers <input type="number" name="workers" min="1"></label></form>`,
			{ workers: 0 },
			{ name: "", workers: 0 },
		],
		[
			"gives a shared name's entry to the field whose shape carries it",
			`<form><label><input type="radio" name="pick" value="a"> A</label><label><input type="radio" name="pick" value="b"> B</label><label><input type="checkbox" name="pick" value="x"> X</label><label><input type="checkbox" name="pick" value="y"> Y</label></form>`,
			{ pick: ["x"] },
			{ pick: ["x"] },
		],
		[
			"treats an omitted field named like an Object.prototype member as absent",
			`<form><label>Constructor <input type="text" name="constructor"></label><label>Target <input type="text" name="target"></label></form>`,
			{ target: "prod" },
			{ constructor: "", target: "prod" },
		],
		[
			"accepts a value whose enabled option follows a disabled duplicate",
			`<form><label><input type="radio" name="tier" value="basic" disabled> Basic (sold out)</label><label><input type="radio" name="tier" value="basic"> Basic</label><label><input type="radio" name="tier" value="pro"> Pro</label></form>`,
			{ tier: "basic" },
			{ tier: "basic" },
		],
		["takes a card's boolean and leaves a skipped card out", DECK_FORM, { fix: false }, { fix: false }],
	])("%s", async (_case, html, data, expected) => {
		expect(await answerForm(html, { data }).result).toEqual({ data: expected });
	});

	it("keeps a control named __proto__ as an ordinary key of the data", async () => {
		const json = '{"__proto__":"x","target":"prod"}';
		const { result } = answerForm(
			`<form><label>Proto <input type="text" name="__proto__"></label><label>Target <input type="text" name="target"></label></form>`,
			{ data: JSON.parse(json) },
		);
		// The model reads the data as JSON, so the key must survive serialization.
		expect(JSON.stringify((await result)?.data)).toBe(json);
	});

	it.each([
		["already too large raw", `<img src="data:image/png;base64,${"A".repeat(FRAME_LIMIT)}">`],
		// 750 KB raw, 1.5 MB once every U+2028 is written as `\u2028`.
		["too large only once its line separators are escaped", `<p>${"\u2028".repeat(250_000)}</p>`],
	])("fails a form %s without sending a truncated copy", async (_case, body) => {
		const dialog = dialogHarness();
		dialog.output.mockImplementation(() => {
			throw new Error("form frame sent");
		});
		const html = `<form>${body}<input type="text" name="owner" required></form>`;
		await expect(requestRpcFormDialog(dialog.pendingRequests, dialog.output, FRAME_LIMIT, html)).rejects.toThrow(
			"too large",
		);
		expect(dialog.output).not.toHaveBeenCalled();
		expect(dialog.pendingRequests.size).toBe(0);
	});

	it.each([
		["omp's timer fires", 5, undefined],
		["the host reports its own timeout", undefined, { cancelled: true, timedOut: true }],
	])(
		"submits the form's defaults when %s, and resolves a plain cancel as cancelled",
		async (_case, timeout, response) => {
			const dialog = dialogHarness();
			const onTimeout = vi.fn();
			const result = requestRpcFormDialog(dialog.pendingRequests, dialog.output, FRAME_LIMIT, DEPLOY_FORM, {
				timeout,
				onTimeout,
			});
			if (response) dialog.respond(response);
			expect(await result).toEqual({ data: DEPLOY_DEFAULTS, timedOut: true });
			expect(onTimeout).toHaveBeenCalledTimes(1);

			expect(await answerForm(DEPLOY_FORM, { cancelled: true }).result).toBeUndefined();
		},
	);
});

describe("RPC ask dialog", () => {
	const dbQuestion: ExtensionAskDialogQuestion = {
		id: "db",
		question: "Which database?",
		options: [{ label: "Postgres" }, { label: "SQLite", description: "Embedded" }],
		recommended: 1,
	};
	const featuresQuestion: ExtensionAskDialogQuestion = {
		id: "features",
		question: "Which features?",
		options: [{ label: "Auth" }, { label: "Billing" }, { label: "Search" }],
		multi: true,
	};
	const dbResult = {
		id: "db",
		question: "Which database?",
		options: ["Postgres", "SQLite"],
		multi: false,
	};
	const featuresResult = {
		id: "features",
		question: "Which features?",
		options: ["Auth", "Billing", "Search"],
		multi: true,
	};

	function openAsk(options?: ExtensionUIDialogOptions) {
		const dialog = dialogHarness();
		const result = requestRpcAskDialog(
			dialog.pendingRequests,
			dialog.output,
			[dbQuestion, featuresQuestion],
			options,
		);
		return { dialog, result };
	}

	it("sends every question in one ask frame and returns the validated, trimmed answers", async () => {
		const { dialog, result } = openAsk();
		expect(dialog.output).toHaveBeenCalledTimes(1);
		expect(dialog.frame()).toEqual({
			type: "extension_ui_request",
			id: dialog.frame().id,
			method: "ask",
			questions: [dbQuestion, featuresQuestion],
			timeout: undefined,
		});

		dialog.respond({
			answers: [
				{ id: "db", selectedOptions: ["Postgres"], customInput: "   " },
				{
					id: "features",
					selectedOptions: ["Search", "Auth"],
					customInput: "  Export  ",
				},
			],
		});
		expect(await result).toEqual({
			kind: "submit",
			results: [
				{ ...dbResult, selectedOptions: ["Postgres"], customInput: undefined },
				{
					...featuresResult,
					selectedOptions: ["Search", "Auth"],
					customInput: "Export",
				},
			],
		});
	});

	const validDb = { id: "db", selectedOptions: ["Postgres"] };
	const validFeatures = { id: "features", selectedOptions: ["Auth"] };
	it.each([
		["too few answers", [validDb]],
		["answers out of question order", [validFeatures, validDb]],
		["an unknown option label", [{ id: "db", selectedOptions: ["MySQL"] }, validFeatures]],
		["a duplicated option", [validDb, { id: "features", selectedOptions: ["Auth", "Auth"] }]],
		["two options on a single-select", [{ id: "db", selectedOptions: ["Postgres", "SQLite"] }, validFeatures]],
		["an option plus custom input on a single-select", [{ ...validDb, customInput: "DuckDB" }, validFeatures]],
	])("rejects %s", async (_case, answers) => {
		const { dialog, result } = openAsk();
		dialog.respond({ answers });
		await expect(result).rejects.toThrow(Error);
		expect(dialog.pendingRequests.size).toBe(0);
	});

	it.each([
		["omp's timer fires", 5, undefined],
		["the host reports its own timeout", undefined, { cancelled: true, timedOut: true }],
	])("answers every question with its recommended option when %s", async (_case, timeout, response) => {
		const onTimeout = vi.fn();
		const { dialog, result } = openAsk({ timeout, onTimeout });
		if (response) dialog.respond(response);

		expect(await result).toEqual({
			kind: "submit",
			results: [
				{
					...dbResult,
					selectedOptions: ["SQLite"],
					customInput: undefined,
					timedOut: true,
				},
				{
					...featuresResult,
					selectedOptions: ["Auth"],
					customInput: undefined,
					timedOut: true,
				},
			],
		});
		expect(onTimeout).toHaveBeenCalledTimes(1);
		// omp settled the dialog; only its own timer must tell the host to close it.
		const cancels = dialog.output.mock.calls
			.map(([frame]) => frame)
			.filter(frame => "method" in frame && frame.method === "cancel");
		expect(cancels).toEqual(timeout === undefined ? [] : [expect.objectContaining({ targetId: dialog.frame().id })]);
	});

	it("resolves a plain host cancel as a cancelled dialog", async () => {
		const onTimeout = vi.fn();
		const { dialog, result } = openAsk({ onTimeout });
		dialog.respond({ cancelled: true });
		expect(await result).toBeUndefined();
		expect(onTimeout).not.toHaveBeenCalled();
	});

	it.each([false, true])(
		"keeps ask dialogs working with host speech ownership set to %s",
		async hostOwnsSpeech => {
			await using temp = await TempDir.create("@rpc-ask-host-speech-");
			const extensionPath = temp.join("scripted-ask.ts");
			const marker = temp.join("core-speech-started");
			await Promise.all([
				Bun.write(temp.join("agent", "config.yml"), "speech:\n  enabled: true\n"),
				Bun.write(
					extensionPath,
					`${scriptedAskProvider}
import * as fs from "node:fs";
import { ttsClient } from ${JSON.stringify(path.join(SRC, "tts/tts-client.ts"))};
ttsClient.synthesizeStream = () => {
	fs.writeFileSync(${JSON.stringify(marker)}, "stream opened");
	return { push() {}, end() {}, chunks: [] };
};
ttsClient.synthesize = async model => model === "phonon-31m"
	? { pcm: new Float32Array([0, 0.5, -0.5]), sampleRate: 24000 }
	: null;
`,
				),
			]);
			const child = Bun.spawn(
				[process.execPath, CLI, "--trusted-extension", extensionPath, "--mode", "rpc-ui", "--no-session"],
				{
					cwd: temp.path(),
					env: { ...childEnv(temp), WISA_STUDIO_HOST_SPEECH: hostOwnsSpeech ? "1" : undefined },
					stdin: "pipe",
					stdout: "pipe",
					stderr: "pipe",
					timeout: 15_000,
				},
			);
			const client = rpcClient(child, frame => (frame.method === "form" ? { data: { db: "pg" } } : undefined));
			try {
				expect(
					await client.request({ type: "set_model", id: "model", provider: "scripted", modelId: "ask" }),
				).toMatchObject({ success: true });
				await client.request(
					{
						type: "prompt",
						id: "typed",
						message: JSON.stringify({ html: '<form><p>Which database?</p><input name="db" type="text"></form>' }),
					},
					"prompt_result",
				);
				expect(
					client.frames.find(frame => frame.type === "tool_execution_end" && frame.toolName === "ask"),
				).toMatchObject({
					result: { details: { answers: [{ name: "db", answer: "pg" }] } },
				});
				expect(await Bun.file(marker).exists()).toBe(!hostOwnsSpeech);
				if (hostOwnsSpeech) {
					expect(
						await client.request({ type: "get_settings", id: "settings", paths: ["speech.enabled"] }),
					).toMatchObject({ data: { values: { "speech.enabled": true } } });
					const wav = encodeWav(new Float32Array([0, 0.5, -0.5]), 24_000);
					expect(await client.request({ type: "synthesize_speech", id: "legacy", text: "English" })).toMatchObject(
						{
							success: true,
							data: { audioBase64: Buffer.from(wav).toString("base64"), mimeType: "audio/wav" },
						},
					);
					expect(
						await client.request({ type: "synthesize_speech", id: "local-vi", text: "Chào", language: "vi" }),
					).toMatchObject({ success: false, code: "tts_unsupported_language" });
				}
			} finally {
				await client.close();
			}
		},
		20_000,
	);

	it("uses only the trusted primary cloud speech model and surfaces provider errors", async () => {
		await using temp = await TempDir.create("@rpc-cloud-speech-");
		const wav = Buffer.from(encodeWav(new Float32Array([0, 0.25]), 24_000));
		const requests: { path: string; auth: string | null; body: unknown }[] = [];
		using server = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			async fetch(request) {
				requests.push({
					path: new URL(request.url).pathname,
					auth: request.headers.get("authorization"),
					body: await request.json(),
				});
				if (requests.length === 2) return new Response("speech blocked by provider", { status: 400 });
				return new Response(wav, { headers: { "Content-Type": "audio/wav" } });
			},
		});
		const configPath = temp.join("agent", "config.yml");
		const projectPath = temp.join(".omp", "config.yml");
		const overlayPath = temp.join("overlay.yml");
		await Bun.write(
			temp.join("agent", "models.yml"),
			JSON.stringify({
				providers: {
					speechgw: {
						baseUrl: new URL("/v1", server.url).href,
						api: "openai-completions",
						apiKey: "fixture-speech-key",
						models: [{ id: "speak", api: "xai-tts", voice: "eve", speechFormats: ["wav"] }],
					},
				},
			}),
		);
		const trustedRole = { modelRoles: { speech: "speechgw/speak" } };
		const optIn = { speech: { cloud: true } };
		const command = { type: "synthesize_speech", text: "  Chào bạn  ", language: "vi" };
		const scenarios = [
			{ name: "no opt-in", global: trustedRole },
			{ name: "project opt-in", global: trustedRole, project: optIn },
			{ name: "project model", global: optIn, project: trustedRole },
			{ name: "overlay opt-in", global: trustedRole, overlay: optIn },
			{ name: "overlay model", global: optIn, overlay: trustedRole },
			{
				name: "fallback model",
				global: { ...optIn, retry: { fallbackChains: { speech: ["speechgw/speak"] } } },
			},
			{ name: "offline", global: { ...optIn, ...trustedRole, models: { offline: true } } },
			{ name: "trusted", global: { ...optIn, ...trustedRole } },
		];
		for (const scenario of scenarios) {
			await Promise.all([
				Bun.write(configPath, JSON.stringify(scenario.global)),
				Bun.write(projectPath, JSON.stringify(scenario.project ?? {})),
				Bun.write(overlayPath, JSON.stringify(scenario.overlay ?? {})),
			]);
			const child = Bun.spawn([process.execPath, CLI, "--mode", "rpc", "--no-session"], {
				cwd: temp.path(),
				env: { ...childEnv(temp), WISA_STUDIO_HOST_SPEECH: "1", PI_CONFIG_FILES: overlayPath },
				stdin: "pipe",
				stdout: "pipe",
				stderr: "pipe",
				timeout: 12_000,
			});
			const client = rpcClient(child, () => undefined);
			try {
				if (scenario.project || scenario.overlay) {
					// The repository/overlay values must be effective; only their permission to send text is denied.
					expect(
						await client.request({ type: "get_settings", id: "scope", paths: ["speech.cloud", "modelRoles"] }),
					).toMatchObject({ data: { values: { "speech.cloud": true, ...trustedRole } } });
				}
				const response = await client.request({ ...command, id: "speak" });
				if (scenario.name !== "trusted") {
					expect(response, scenario.name).toMatchObject({ success: false, code: "tts_unsupported_language" });
					expect(requests, scenario.name).toEqual([]);
					continue;
				}
				expect(response).toMatchObject({
					success: true,
					data: { audioBase64: wav.toString("base64"), mimeType: "audio/wav" },
				});
				expect(requests).toEqual([
					{
						path: "/v1/tts",
						auth: "Bearer fixture-speech-key",
						body: {
							text: "Chào bạn",
							voice_id: "eve",
							language: "vi",
							output_format: { codec: "wav", sample_rate: 24_000 },
						},
					},
				]);
				expect(await client.request({ ...command, id: "fail", language: "en" })).toMatchObject({
					success: false,
					error: expect.stringContaining("speech blocked by provider"),
				});
			} finally {
				await client.close();
			}
		}
	}, 25_000);

	it("submits the ask tool's whole form without opt-in, independently of extension ask dialogs", async () => {
		await using temp = await TempDir.create("@rpc-ask-dialog-");
		const extensionPath = temp.join("scripted-ask.ts");
		await Bun.write(extensionPath, scriptedAskProvider);
		const child = Bun.spawn(
			[
				process.execPath,
				path.join(import.meta.dir, "..", "src", "cli.ts"),
				"--trusted-extension",
				extensionPath,
				"--mode",
				"rpc-ui",
				"--no-session",
			],
			{
				cwd: temp.path(),
				env: childEnv(temp),
				stdin: "pipe",
				stdout: "pipe",
				stderr: "pipe",
				timeout: 30_000,
			},
		);
		const stdout = new Response(child.stdout).body;
		if (!stdout) throw new Error("RPC ask fixture did not expose stdout");
		const stderr = new Response(child.stderr).text();
		const send = async (frame: object) => {
			child.stdin.write(`${JSON.stringify(frame)}\n`);
			await child.stdin.flush();
		};
		const selectRequests: Record<string, unknown>[] = [];
		const askRequests: Record<string, unknown>[] = [];
		const formRequests: Record<string, unknown>[] = [];
		const toolResults: unknown[] = [];
		let optInResponse: unknown;
		let finished = false;
		const html =
			'<form><p>Which database?</p><label><input type="radio" name="db" value="pg"> Postgres</label><label><input type="radio" name="db" value="sqlite" checked> SQLite</label></form>';
		const form = JSON.stringify({ html });

		try {
			// The provider exists only once the extension loads, so select it over RPC.
			await send({ type: "set_model", id: "model", provider: "scripted", modelId: "ask" });
			for await (const frame of readJsonl<unknown>(stdout)) {
				if (!isRecord(frame)) continue;
				if (frame.type === "response" && frame.id === "model") {
					if (frame.success !== true) throw new Error(`Scripted model unavailable: ${JSON.stringify(frame)}`);
					await send({ type: "prompt", id: "default-form", message: form });
				} else if (frame.type === "extension_ui_request" && frame.method === "select") {
					selectRequests.push(frame);
					await send({ type: "extension_ui_response", id: frame.id, value: "Postgres" });
				} else if (frame.type === "extension_ui_request" && frame.method === "ask") {
					askRequests.push(frame);
					await send({ type: "extension_ui_response", id: frame.id, cancelled: true });
				} else if (frame.type === "extension_ui_request" && frame.method === "form") {
					formRequests.push(frame);
					await send({
						type: "extension_ui_response",
						id: frame.id,
						...(Array.isArray(frame.sections) ? { formData: { db: "sqlite" } } : { data: { db: "pg" } }),
					});
				} else if (frame.type === "tool_execution_end" && frame.toolName === "ask") {
					toolResults.push(frame.result);
				} else if (frame.type === "prompt_result" && frame.id === "default-form") {
					await send({ type: "set_ask_dialog", id: "opt-in", enabled: true });
				} else if (frame.type === "response" && frame.id === "opt-in") {
					optInResponse = frame;
					await send({ type: "prompt", id: "dialog", message: form });
				} else if (frame.type === "prompt_result" && frame.id === "dialog") {
					await send({ type: "set_ask_dialog", id: "opt-in-form", enabled: true, form: true });
				} else if (frame.type === "response" && frame.id === "opt-in-form") {
					await send({ type: "prompt", id: "whole-form", message: form });
				} else if (frame.type === "prompt_result" && frame.id === "whole-form") {
					finished = true;
					break;
				}
			}
		} finally {
			child.stdin.end();
			child.kill();
			await child.exited;
		}

		if (!finished) throw new Error(`RPC ask fixture did not finish: ${await stderr}`);
		await stderr;
		expect(selectRequests).toEqual([]);
		expect(optInResponse).toEqual({
			id: "opt-in",
			type: "response",
			command: "set_ask_dialog",
			success: true,
			data: { enabled: true },
		});
		expect(askRequests).toEqual([]);
		expect(formRequests).toEqual([
			expect.objectContaining({ method: "form", html }),
			expect.objectContaining({ method: "form", html }),
			expect.objectContaining({ method: "form", sections: expect.any(Array) }),
		]);
		const answered = expect.objectContaining({
			details: { answers: [{ name: "db", question: "Which database?", answer: "Postgres" }] },
		});
		expect(formRequests[2]).not.toHaveProperty("html");
		expect(toolResults).toEqual([
			answered,
			answered,
			expect.objectContaining({
				details: { answers: [{ name: "db", question: "Which database?", answer: "SQLite" }] },
			}),
		]);
	}, 60_000);
});

describe("RPC form dialog", () => {
	const html = `<form>
		<input type="hidden" name="source" value="wizard">
		<fieldset><legend>Deploy</legend>
			<p>Which target?</p>
			<label><input type="radio" name="target" value="prod"> Production</label>
			<label><input type="radio" name="target" value="stage" checked> Staging</label>
			<img src="data:image/png;base64,AAAA" alt="Topology diagram">
			<label>Replicas <input type="number" name="replicas" value="2"></label>
			<label><input type="checkbox" name="regions" value="a"> East</label>
			<label><input type="checkbox" name="regions" value="b"> West</label>
			<select name="tier"><option value="free">Free</option><option value="pro">Pro</option></select>
		</fieldset>
	</form>`;

	function openForm(options?: ExtensionUIDialogOptions) {
		const dialog = dialogHarness();
		const result = requestRpcFormDialog(dialog.pendingRequests, dialog.output, FRAME_LIMIT, html, options, true);
		return { dialog, result };
	}

	it("sends the parsed form once with pictures reduced to their alt text", async () => {
		const { dialog, result } = openForm();
		const frame = dialog.frame();
		expect(frame).toMatchObject({ method: "form" });
		const serialized = JSON.stringify(frame);
		expect(serialized).toContain("Topology diagram");
		expect(serialized).not.toContain("base64");
		expect(serialized).not.toContain("wizard");
		dialog.respond({ cancelled: true });
		await result;
	});

	it("turns answers into typed form data, keeping hidden inputs and free text", async () => {
		const { dialog, result } = openForm();
		dialog.respond({
			formData: { target: "Somewhere else", replicas: "5", regions: ["b", "Central"], tier: "pro" },
		});
		expect(await result).toEqual({
			data: { source: "wizard", target: "Somewhere else", replicas: 5, regions: ["b", "Central"], tier: "pro" },
		});
	});

	it("rejects a value the field does not offer", async () => {
		const { dialog, result } = openForm();
		dialog.respond({ formData: { tier: "enterprise" } });
		await expect(result).rejects.toThrow('"tier" carries unexpected value');
	});

	it("submits the form's defaults when the host reports its deadline", async () => {
		const onTimeout = vi.fn();
		const { dialog, result } = openForm({ onTimeout });
		dialog.respond({ cancelled: true, timedOut: true });
		expect(await result).toEqual({
			data: { source: "wizard", target: "stage", replicas: 2, regions: [], tier: "free" },
			timedOut: true,
		});
		expect(onTimeout).toHaveBeenCalledTimes(1);
	});

	it("treats a plain host cancel as a cancelled form", async () => {
		const { dialog, result } = openForm();
		dialog.respond({ cancelled: true });
		expect(await result).toBeUndefined();
	});
});
