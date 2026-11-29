import { describe, expect, it, vi } from "bun:test";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { RpcGoalModeController } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-modes";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";

function createSession(overrides: Record<string, unknown> = {}) {
	const promptCustomMessage = vi.fn(async (_message: unknown, _options?: { onPromptAdmitted?: () => void }) => true);
	const setActiveToolsByName = vi.fn(async () => {});
	const session = {
		settings: Settings.isolated({ "goal.enabled": true }),
		getPlanModeState: vi.fn(() => undefined),
		getVibeModeState: vi.fn(() => undefined),
		getGoalModeState: vi.fn(() => undefined),
		getEnabledToolNames: vi.fn(() => ["read"]),
		setActiveToolsByName,
		isStreaming: false,
		promptCustomMessage,
		...overrides,
	} as unknown as AgentSession;
	return { session, promptCustomMessage, setActiveToolsByName };
}

describe("RpcGoalModeController guided interview", () => {
	it("preserves the model kickoff and exposes only command/initial metadata for transcript presentation", async () => {
		const fixture = createSession();
		const controller = new RpcGoalModeController({ session: fixture.session, onError: vi.fn() });

		expect(await controller.startGuidedInterview("  ship reliable sync  ")).toEqual({ started: true });
		expect(fixture.setActiveToolsByName).toHaveBeenCalledWith(["read", "goal"]);
		expect(fixture.promptCustomMessage).toHaveBeenCalledTimes(1);
		const [message, options] = fixture.promptCustomMessage.mock.calls[0] ?? [];
		expect(message).toMatchObject({
			customType: "command-invocation",
			display: true,
			details: { command: "guided-goal", initial: "ship reliable sync" },
		});
		expect(options).toMatchObject({
			streamingBehavior: "followUp",
			queueChipText: "/guided-goal ship reliable sync",
		});
	});

	it("answers once the interview turn is admitted, without waiting for the turn to end", async () => {
		const turn = Promise.withResolvers<boolean>();
		const promptCustomMessage = vi.fn(async (_message: unknown, options?: { onPromptAdmitted?: () => void }) => {
			options?.onPromptAdmitted?.();
			return turn.promise;
		});
		const fixture = createSession({ promptCustomMessage });
		const controller = new RpcGoalModeController({ session: fixture.session, onError: vi.fn() });

		expect(await controller.startGuidedInterview("ship reliable sync")).toEqual({ started: true });
		turn.resolve(true);
	});

	it("restores the prior tool set when the interview cannot be dispatched", async () => {
		const promptCustomMessage = vi.fn(async () => {
			throw new Error("dispatch failed");
		});
		const fixture = createSession({ promptCustomMessage });
		const controller = new RpcGoalModeController({ session: fixture.session, onError: vi.fn() });

		await expect(controller.startGuidedInterview()).rejects.toThrow("dispatch failed");
		expect(fixture.setActiveToolsByName).toHaveBeenNthCalledWith(1, ["read", "goal"]);
		expect(fixture.setActiveToolsByName).toHaveBeenNthCalledWith(2, ["read"]);
	});

	it("queues an interview during streaming without enabling ask outside the session policy", async () => {
		const fixture = createSession({ isStreaming: true });
		const controller = new RpcGoalModeController({ session: fixture.session, onError: vi.fn() });
		await controller.startGuidedInterview();
		expect(fixture.setActiveToolsByName).toHaveBeenCalledWith(["read", "goal"]);
		expect(fixture.promptCustomMessage).toHaveBeenCalledWith(
			expect.objectContaining({ details: { command: "guided-goal", initial: undefined } }),
			expect.objectContaining({ streamingBehavior: "followUp", queueChipText: "/guided-goal" }),
		);
	});
});
