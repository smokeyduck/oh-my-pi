import * as fs from "node:fs";
import * as path from "node:path";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { runRpcMode } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-mode";
import { cfgBtwInject } from "@oh-my-pi/pi-coding-agent/modes/settings";
import { createAgentSession } from "@oh-my-pi/pi-coding-agent/sdk";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { untilAborted } from "@oh-my-pi/pi-utils";

// Real SDK session and RPC dispatch with a persisted session; only the model is scripted.
// A main prompt containing "slow main" streams until aborted. The side channel is scripted at
// `runEphemeralTurn` (the provider stream is covered by AgentSession tests): a question
// containing "slow" streams one chunk, then waits for its abort signal, where it writes
// `btw-aborted` and emits a late chunk that must never reach the host; "fail" rejects;
// a question starting with "steer" drafts an `<inject>` block only when instructed;
// "verify sources" pauses during synthetic tool activity; anything else streams two
// chunks naming the number of replayed context messages.
const cwd = process.cwd();
const authStorage = await AuthStorage.create(path.join(cwd, "auth.db"));
authStorage.keys.setRuntime("anthropic", "test-key");
const modelRegistry = new ModelRegistry(authStorage, path.join(cwd, "models.yml"));
const settings = await Settings.init({ inMemory: true, cwd });
if (process.env.BTW_INJECT !== undefined) cfgBtwInject.set(settings, process.env.BTW_INJECT === "1");
const { session } = await createAgentSession({
	cwd,
	agentDir: cwd,
	sessionManager: SessionManager.create(cwd, path.join(cwd, "sessions"), undefined, {
		kind: process.env.BTW_CHAT === "1" ? "chat" : undefined,
	}),
	authStorage,
	modelRegistry,
	settings,
	model: getBundledModel("anthropic", "claude-sonnet-4-5"),
	disableExtensionDiscovery: true,
	skills: [],
	contextFiles: [],
	workspaceTree: { rootPath: cwd, rendered: "", truncated: false, totalLines: 0, agentsMdFiles: [] },
	promptTemplates: [],
	slashCommands: [],
	enableMCP: false,
	enableLsp: false,
});
session.agent.streamFn = createMockModel({
	handler: context => ({
		content: ["Main answer."],
		// The delay only bounds a leaked process.
		delayMs: JSON.stringify(context.messages.at(-1)).includes("slow main") ? 600_000 : 0,
	}),
}).stream;
session.runEphemeralTurn = async args => {
	const reply = (text: string) => ({
		replyText: text,
		assistantMessage: {
			role: "assistant" as const,
			content: [{ type: "text" as const, text }],
			api: "anthropic-messages" as const,
			provider: "anthropic",
			model: "claude-sonnet-4-5",
			usage: {
				input: 0,
				output: 0,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 0,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			stopReason: "stop" as const,
			timestamp: Date.now(),
		},
	});
	const [instruction, question = ""] = args.promptText.split("\nQuestion:\n", 2);
	if (question.includes("verify sources")) {
		if (args.btwTools !== "read-only") return reply("Answered without tools.");
		const proceed = Promise.withResolvers<void>();
		const watcher = fs.watch(cwd, (_kind, name) => {
			if (name === "btw-continue") proceed.resolve();
		});
		try {
			await args.onTextDelta?.("Checking sources. ");
			args.onToolActivity?.({ tool: "read_workspace_file", status: "running" });
			await untilAborted(args.signal, () => proceed.promise);
			args.onToolActivity?.({ tool: "read_workspace_file", status: "complete" });
			args.onToolActivity?.({ tool: "web_search", status: "running" });
			args.onToolActivity?.({ tool: "web_search", status: "error" });
			await args.onTextDelta?.("Verified the workspace only.");
			return reply("Checking sources. Verified the workspace only.");
		} finally {
			watcher.close();
		}
	}
	if (question.startsWith("steer")) {
		const text = instruction?.includes("</inject>")
			? "Draft below.\n<inject>\tFix the failing build first.  </inject>"
			: "Fix the build first.";
		await args.onTextDelta?.(text);
		return reply(text);
	}
	if (question.includes("fail")) throw new Error("provider exploded");
	if (question.includes("slow")) {
		args.onTextDelta?.("Thinking");
		const { promise, reject } = Promise.withResolvers<never>();
		args.signal?.addEventListener(
			"abort",
			() => {
				fs.writeFileSync(path.join(cwd, "btw-aborted"), "");
				args.onTextDelta?.("late");
				reject(new Error("aborted"));
			},
			{ once: true },
		);
		return promise;
	}
	const text = `Answer with ${args.history?.length ?? 0} context messages.`;
	args.onTextDelta?.(text.slice(0, 7));
	args.onTextDelta?.(text.slice(7));
	return reply(text);
};
await runRpcMode(session);
