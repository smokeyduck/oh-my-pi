import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as path from "node:path";
import { type } from "@oh-my-pi/omptype";
import { Agent, type AgentTool } from "@oh-my-pi/pi-agent-core";
import { CompactionCancelledError, ManualCompactionNoOpError } from "@oh-my-pi/pi-agent-core/compaction";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { RpcPlanApprovalController } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-plan";
import {
	applyRpcAbortCompaction,
	applyRpcFresh,
	applyRpcGetForceTool,
	applyRpcReloadPlugins,
	applyRpcSetForceTool,
	applyRpcSetPrewalk,
	applyRpcShakeContext,
} from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-session-actions";
import type { RpcAvailableSlashCommand } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-types";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { convertToLlm } from "@oh-my-pi/pi-coding-agent/session/messages";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { TempDir } from "@oh-my-pi/pi-utils";

/**
 * Contract tests for the one-shot session-action RPC commands (set_prewalk,
 * fresh, shake_context, reload_plugins, set_force_tool, get_force_tool): each
 * helper mirrors its TUI slash command's semantics and returns the pinned
 * wire shape. Force-tool tracking additionally pins the pending-force
 * lifecycle the GUI dialog renders: armed → spent on consumption → re-armed
 * on abort → dropped on explicit clear.
 */

let tempDir: TempDir;
let authStorage: AuthStorage | undefined;
let session: AgentSession;

beforeEach(async () => {
	tempDir = TempDir.createSync("@pi-rpc-session-actions-");
	const model = getBundledModel("anthropic", "claude-opus-4-6");
	if (!model) throw new Error("Expected claude-opus-4-6 model to exist");

	authStorage = await AuthStorage.create(path.join(tempDir.path(), "testauth.db"));
	authStorage.keys.setRuntime("anthropic", "test-key");
	const modelRegistry = new ModelRegistry(authStorage, path.join(tempDir.path(), "models.yml"));
	const settings = Settings.isolated({ "compaction.enabled": false });
	// Deterministic @smol resolution for set_prewalk: a catalog model with auth.
	settings.setModelRole("smol", "anthropic/claude-sonnet-4-5");

	const emptyObjectSchema = type("object");
	const bashTool: AgentTool = {
		name: "bash",
		label: "Bash",
		description: "Mock bash tool",
		parameters: emptyObjectSchema,
		execute: async () => ({ content: [{ type: "text" as const, text: "ok" }] }),
	};
	const writeTool: AgentTool = {
		name: "write",
		label: "Write",
		description: "Mock write tool",
		parameters: emptyObjectSchema,
		execute: async () => ({ content: [{ type: "text" as const, text: "ok" }] }),
	};

	const mock = createMockModel({ handler: () => ({ content: ["done"] }) });
	const agent = new Agent({
		getToolChoice: () => session.nextToolChoiceDirective(),
		getApiKey: () => "test-key",
		initialState: { model, systemPrompt: ["Test"], tools: [bashTool, writeTool], messages: [] },
		convertToLlm,
		streamFn: mock.stream,
	});
	session = new AgentSession({
		agent,
		sessionManager: SessionManager.inMemory(tempDir.path()),
		settings,
		modelRegistry,
		toolRegistry: new Map([
			[bashTool.name, bashTool],
			[writeTool.name, writeTool],
		]),
	});
});

afterEach(async () => {
	vi.restoreAllMocks();
	await session.dispose();
	authStorage?.close();
	authStorage = undefined;
	tempDir.removeSync();
});

describe("applyRpcSetPrewalk", () => {
	it("arms the resolved smol model and steers the plan nudge", () => {
		expect(applyRpcSetPrewalk(session, true)).toEqual({ enabled: true });
		expect(session.getPrewalkState()?.target.id).toBe("claude-sonnet-4-5");
		const nudges = session.agent
			.peekSteeringQueue()
			.filter(message => message.role === "custom" && message.customType === "prewalk-plan");
		expect(nudges).toHaveLength(1);
	});

	it("disarms a pending prewalk and pulls the queued nudge", () => {
		applyRpcSetPrewalk(session, true);
		expect(applyRpcSetPrewalk(session, false)).toEqual({ enabled: false });
		expect(session.getPrewalkState()).toBeUndefined();
		expect(session.agent.peekSteeringQueue()).toHaveLength(0);
	});

	it("disarm is idempotent when nothing is armed", () => {
		expect(applyRpcSetPrewalk(session, false)).toEqual({ enabled: false });
		expect(session.getPrewalkState()).toBeUndefined();
	});

	it("throws the TUI usage error when the role has no authenticated model", () => {
		session.settings.setModelRole("smol", "cerebras/zai-glm-4.7");
		expect(() => applyRpcSetPrewalk(session, true)).toThrow("No API key for cerebras/zai-glm-4.7");
		expect(session.getPrewalkState()).toBeUndefined();
	});
});

describe("applyRpcFresh", () => {
	it("rotates provider stream state and returns the empty data shape", () => {
		const previousSessionId = session.sessionId;
		expect(applyRpcFresh(session)).toEqual({});
		expect(session.sessionId).not.toBe(previousSessionId);
	});

	it("returns undefined while the session is busy (caller's busy refusal)", () => {
		vi.spyOn(session, "freshSession").mockReturnValue(undefined);
		expect(applyRpcFresh(session)).toBeUndefined();
	});
});

describe("applyRpcAbortCompaction", () => {
	const fakeSession = (state: { isCompacting: boolean; isBackgroundCompacting: boolean }) => {
		const abortCompaction = vi.fn();
		return { session: { ...state, abortCompaction }, abortCompaction };
	};

	it("cancels a background handoff, which is not a blocking compaction", () => {
		const { session, abortCompaction } = fakeSession({ isCompacting: false, isBackgroundCompacting: true });
		expect(applyRpcAbortCompaction(session)).toBe(true);
		expect(abortCompaction).toHaveBeenCalledTimes(1);
	});

	it("reports false and aborts nothing when no compaction runs", () => {
		const { session, abortCompaction } = fakeSession({ isCompacting: false, isBackgroundCompacting: false });
		expect(applyRpcAbortCompaction(session)).toBe(false);
		expect(abortCompaction).not.toHaveBeenCalled();
	});
});

describe("applyRpcShakeContext", () => {
	it("reports the elide summary for an empty session", async () => {
		await expect(applyRpcShakeContext(session, "elide")).resolves.toEqual({ removed: "Nothing to shake." });
	});

	it("reports the images summary for an empty session", async () => {
		await expect(applyRpcShakeContext(session, "images")).resolves.toEqual({
			removed: "No images found in this session.",
		});
	});

	it("reports the thinking summary for an empty session", async () => {
		await expect(applyRpcShakeContext(session, "thinking")).resolves.toEqual({
			removed: "No thinking blocks found in this session.",
		});
	});
});

describe("RpcPlanApprovalController", () => {
	it("saves an approved plan and starts a fresh session without dispatching it", async () => {
		const planPath = path.join(tempDir.path(), "plan.md");
		const savePath = path.join(tempDir.path(), "saved-plan.md");
		await Bun.write(planPath, "# Saved plan\n");
		session.setPlanModeState({ enabled: true, planFilePath: planPath });
		const controller = new RpcPlanApprovalController({ session, output: () => {}, onError: () => {} });
		controller.syncArmed();
		const proposalHandler = session.peekPlanProposalHandler();
		if (!proposalHandler) throw new Error("expected plan proposal handler");
		await proposalHandler("Saved plan");
		const previousSessionId = session.sessionId;

		await expect(controller.resolve({ approved: true, option: "save", savePath })).resolves.toEqual({
			approved: true,
			dispatched: false,
			reason: "saved",
			savedPath: savePath,
			freshSessionStarted: true,
		});
		expect(await Bun.file(savePath).text()).toBe("# Saved plan\n");
		expect(session.sessionId).not.toBe(previousSessionId);
		expect(session.getPlanModeState()).toBeUndefined();
	});

	it("reports a saved plan when an extension cancels the fresh session", async () => {
		const planPath = path.join(tempDir.path(), "plan.md");
		const savePath = path.join(tempDir.path(), "saved-plan.md");
		await Bun.write(planPath, "# Saved plan\n");
		session.setPlanModeState({ enabled: true, planFilePath: planPath });
		const controller = new RpcPlanApprovalController({ session, output: () => {}, onError: () => {} });
		controller.syncArmed();
		const proposalHandler = session.peekPlanProposalHandler();
		if (!proposalHandler) throw new Error("expected plan proposal handler");
		await proposalHandler("Saved plan");
		vi.spyOn(session, "newSession").mockResolvedValue(false);

		await expect(controller.resolve({ approved: true, option: "save", savePath })).resolves.toEqual({
			approved: true,
			dispatched: false,
			reason: "saved; new session cancelled",
			savedPath: savePath,
			freshSessionStarted: false,
		});
		expect(await Bun.file(savePath).text()).toBe("# Saved plan\n");
		expect(session.getPlanModeState()).toBeUndefined();
	});

	it.each([
		{ cause: new ManualCompactionNoOpError("Nothing to compact (session too small)"), dispatched: true },
		{ cause: new CompactionCancelledError(), dispatched: false },
		{ cause: new Error("Summarizer unavailable"), dispatched: false },
	])("dispatches an approved plan after a compaction no-op only ($cause.name)", async ({ cause, dispatched }) => {
		const planPath = path.join(tempDir.path(), "compact-plan.md");
		await Bun.write(planPath, "# Short plan\n\n- Verify the result.\n");
		session.setPlanModeState({ enabled: true, planFilePath: planPath });
		const controller = new RpcPlanApprovalController({ session, output: () => {}, onError: () => {} });
		controller.syncArmed();
		const propose = session.peekPlanProposalHandler();
		if (!propose) throw new Error("expected plan proposal handler");
		await propose("Short plan");
		vi.spyOn(session, "compact").mockRejectedValue(cause);
		const prompt = vi.spyOn(session, "prompt").mockResolvedValue(true);
		const notice = vi.spyOn(session, "emitNotice");

		const result = await controller.resolve({ approved: true, option: "compact" });
		expect(result).toMatchObject({ approved: true, dispatched });
		expect(session.getApprovedPlanReferencePath()).toBe(planPath);
		if (dispatched) {
			expect(prompt).toHaveBeenCalledWith(expect.stringContaining("Verify the result."), { synthetic: true });
			expect(notice).toHaveBeenCalledWith("warning", cause.message, "compaction");
		} else {
			expect(result.reason).toContain(cause.message);
			expect(prompt).not.toHaveBeenCalled();
		}
	});

	it.each([false, true])("retries plan execution after cancellation (todo: %s)", async todoEnabled => {
		const planPath = path.join(tempDir.path(), "retry-plan.md");
		const markdown = "# Reviewed plan\n\n- Check the result.\n";
		await Bun.write(planPath, markdown);
		session.setPlanModeState({ enabled: true, planFilePath: planPath });
		const controller = new RpcPlanApprovalController({ session, output: () => {}, onError: () => {} });
		controller.syncArmed();
		const propose = session.peekPlanProposalHandler();
		if (!propose) throw new Error("expected plan proposal handler");
		await propose("Reviewed plan");
		const previousSessionId = session.sessionId;
		vi.spyOn(session, "newSession").mockResolvedValueOnce(false);
		const prompt = vi.spyOn(session, "prompt").mockResolvedValue(true);
		vi.spyOn(session, "getEnabledToolNames").mockReturnValue(todoEnabled ? ["bash", "todo"] : ["bash"]);

		await expect(controller.resolve({ approved: true, option: "execute" })).rejects.toThrow("was not started");
		expect(session.sessionId).toBe(previousSessionId);
		expect(session.getPlanModeState()).toEqual({ enabled: true, planFilePath: planPath });
		expect(prompt).not.toHaveBeenCalled();

		await expect(controller.resolve({ approved: true, option: "execute" })).resolves.toEqual({
			approved: true,
			dispatched: true,
		});
		expect(session.sessionId).not.toBe(previousSessionId);
		expect(session.getApprovedPlanReferencePath()).toBe(planPath);
		expect(prompt).toHaveBeenCalledWith(expect.stringContaining(markdown.trim()), { synthetic: true });
		const execution = prompt.mock.calls[0]?.[0] ?? "";
		if (todoEnabled) expect(execution).toContain("Before execution: initialize todo tracking with `todo`.");
		else expect(execution).not.toContain("initialize todo tracking");
	});
});

describe("applyRpcReloadPlugins", () => {
	it("returns post-reload counts and hands the rebuilt command list to the frame callback", async () => {
		let refreshed: RpcAvailableSlashCommand[] | undefined;
		const result = await applyRpcReloadPlugins(session, commands => {
			refreshed = commands;
		});
		expect(typeof result.plugins).toBe("number");
		expect(typeof result.skills).toBe("number");
		expect(result.skills).toBe(session.skills.length);
		if (!refreshed) throw new Error("expected onCommandsRefreshed to fire");
		expect(result.commands).toBe(refreshed.length);
		// The palette list always carries the builtins, even in an empty cwd.
		expect(result.commands).toBeGreaterThan(0);
	});
});

describe("force-tool RPC commands", () => {
	it("arms and reports the pending forced tool", () => {
		expect(applyRpcSetForceTool(session, { tool: "write" })).toEqual({ tool: "write" });
		expect(applyRpcGetForceTool(session)).toEqual({ tool: "write" });
	});

	it("rejects unknown or inactive tools with the TUI validation error", () => {
		expect(() => applyRpcSetForceTool(session, { tool: "read" })).toThrow('Tool "read" is not currently active.');
		expect(applyRpcGetForceTool(session)).toEqual({ tool: null });
	});

	it("requires exactly one of tool or clear", () => {
		expect(() => applyRpcSetForceTool(session, {})).toThrow("exactly one of tool or clear");
		expect(() => applyRpcSetForceTool(session, { tool: "write", clear: true })).toThrow(
			"exactly one of tool or clear",
		);
	});

	it("clears a queued force so no directive survives", () => {
		applyRpcSetForceTool(session, { tool: "write" });
		expect(applyRpcSetForceTool(session, { clear: true })).toEqual({ tool: null });
		expect(applyRpcGetForceTool(session)).toEqual({ tool: null });
		expect(session.nextToolChoiceDirective()).toBeUndefined();
	});

	it("clears an in-flight force without re-arming it", () => {
		applyRpcSetForceTool(session, { tool: "write" });
		expect(session.nextToolChoiceDirective()).toEqual({ type: "tool", name: "write" });
		expect(session.toolChoiceQueue.hasInFlight).toBe(true);
		expect(applyRpcSetForceTool(session, { clear: true })).toEqual({ tool: null });
		expect(session.nextToolChoiceDirective()).toBeUndefined();
	});

	it("stays armed when the turn aborts (TUI requeue semantics)", () => {
		applyRpcSetForceTool(session, { tool: "write" });
		expect(session.nextToolChoiceDirective()).toEqual({ type: "tool", name: "write" });
		session.toolChoiceQueue.reject("aborted");
		expect(applyRpcGetForceTool(session)).toEqual({ tool: "write" });
		// The aborted force replays at the head so the next turn still honors it.
		expect(session.nextToolChoiceDirective()).toEqual({ type: "tool", name: "write" });
		// …and an explicit clear still drops the replayed copy.
		expect(applyRpcSetForceTool(session, { clear: true })).toEqual({ tool: null });
		expect(session.nextToolChoiceDirective()).toBeUndefined();
	});

	it("is spent once the forced call resolves", () => {
		applyRpcSetForceTool(session, { tool: "write" });
		expect(session.nextToolChoiceDirective()).toEqual({ type: "tool", name: "write" });
		session.toolChoiceQueue.resolve();
		expect(applyRpcGetForceTool(session)).toEqual({ tool: null });
		// The trailing "none" stop is bookkeeping: it still gates the next call.
		expect(session.nextToolChoiceDirective()).toBe("none");
		expect(session.nextToolChoiceDirective()).toBeUndefined();
	});
});
