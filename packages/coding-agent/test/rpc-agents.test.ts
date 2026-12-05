import { afterEach, describe, expect, it, vi } from "bun:test";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import {
	applyRpcAbortSubagent,
	applyRpcReviveSubagent,
	buildRpcAgentDefinitions,
} from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-agents";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AgentLifecycleManager } from "@oh-my-pi/pi-coding-agent/registry/agent-lifecycle";
import { AgentRegistry, MAIN_AGENT_ID } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { USER_INTERRUPT_LABEL } from "@oh-my-pi/pi-coding-agent/session/messages";

/**
 * Contract tests for the per-subagent lifecycle RPC actions (TUI Agent Hub
 * `x`/`r` parity): refusal reasons for the main agent / advisor transcripts /
 * unknown ids, abort semantics for a running subagent, and revive idempotence.
 */

function stubSession(): AgentSession {
	return { abort: vi.fn(async () => {}) } as unknown as AgentSession;
}

afterEach(() => {
	// The lifecycle manager captures the registry at construction — reset both
	// or it keeps reading the pre-reset registry instance.
	AgentLifecycleManager.resetGlobalForTests();
	AgentRegistry.resetGlobalForTests();
});

describe("buildRpcAgentDefinitions", () => {
	it("exposes discoverable workspace definitions with their source metadata", async () => {
		const result = await buildRpcAgentDefinitions({
			sessionManager: { getCwd: () => process.cwd() },
			model: undefined,
			modelRegistry: { getAvailable: () => [] },
			settings: Settings.isolated(),
		} as unknown as AgentSession);
		const task = result.agents.find(agent => agent.name === "task");
		expect(task).toMatchObject({
			name: "task",
			description: expect.any(String),
			source: expect.stringMatching(/^(bundled|user|project)$/),
		});
	});

	it("projects an eligible catalog role and reports a parent fallback or manual override honestly", async () => {
		const model = (provider: string, id: string) =>
			buildModel({
				id,
				name: id,
				provider,
				api: "openai-completions",
				baseUrl: "https://example.test",
				reasoning: false,
				input: ["text"],
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
				contextWindow: 128_000,
				maxTokens: 8_192,
			});
		const parent = model("openai", "parent-model");
		const scoutModel = model("anthropic", "claude-haiku-4-5");
		const session = {
			sessionManager: { getCwd: () => process.cwd() },
			model: parent,
			modelRegistry: { getAvailable: () => [parent, scoutModel], isSelectorSuppressed: vi.fn(() => false) },
			settings: Settings.isolated({
				modelRoles: { default: "openai/parent-model" },
				task: { agentModelOverrides: { sonic: ["openai/parent-model", "anthropic/claude-haiku-4-5"] } },
			}),
		};
		const definitions = () => buildRpcAgentDefinitions(session as unknown as AgentSession);
		const { agents } = await definitions();
		expect(agents.find(agent => agent.name === "scout")).toMatchObject({
			effectiveResolved: "anthropic/claude-haiku-4-5",
			modelSelection: { source: "catalogRole", role: "smol", provider: "anthropic", usesParentFallback: false },
		});
		expect(agents.find(agent => agent.name === "sonic")).toMatchObject({
			effectiveResolved: "openai/parent-model",
			modelSelection: { source: "override", provider: "openai", usesParentFallback: false },
		});
		session.modelRegistry.isSelectorSuppressed.mockReturnValue(true);
		expect((await definitions()).agents.find(agent => agent.name === "scout")).toMatchObject({
			effectiveResolved: "openai/parent-model",
			modelSelection: { source: "catalogRole", role: "smol", provider: "openai", usesParentFallback: true },
		});
	});
});

const scope = { sessionId: "current", sessionFile: undefined };

describe("applyRpcAbortSubagent", () => {
	it("refuses the main agent", async () => {
		expect(await applyRpcAbortSubagent(MAIN_AGENT_ID, scope)).toEqual({ ok: false, reason: "main_agent" });
	});

	it("refuses unknown ids", async () => {
		expect(await applyRpcAbortSubagent("ghost", scope)).toEqual({ ok: false, reason: "not_found" });
	});

	it("refuses read-only advisor transcripts", async () => {
		AgentRegistry.global().register({ id: "adv", displayName: "advisor", kind: "advisor", session: null });
		expect(await applyRpcAbortSubagent("adv", scope)).toEqual({ ok: false, reason: "advisor_readonly" });
	});

	it("aborts a running subagent with the user-interrupt reason and releases it", async () => {
		const session = stubSession();
		AgentRegistry.global().register({ id: "sub1", displayName: "worker", kind: "sub", session });
		const result = await applyRpcAbortSubagent("sub1", scope);
		expect(result).toEqual({ ok: true });
		expect(session.abort).toHaveBeenCalledWith({ reason: USER_INTERRUPT_LABEL });
	});

	it("releases an already-stopped subagent without calling abort", async () => {
		const session = stubSession();
		AgentRegistry.global().register({
			id: "sub2",
			displayName: "worker",
			kind: "sub",
			session: null,
			status: "aborted",
		});
		const result = await applyRpcAbortSubagent("sub2", scope);
		expect(result).toEqual({ ok: true });
		expect(session.abort).not.toHaveBeenCalled();
	});
});

describe("applyRpcReviveSubagent", () => {
	it("refuses the main agent", async () => {
		expect(await applyRpcReviveSubagent(MAIN_AGENT_ID, scope)).toEqual({ ok: false, reason: "main_agent" });
	});

	it("refuses unknown ids", async () => {
		expect(await applyRpcReviveSubagent("ghost", scope)).toEqual({ ok: false, reason: "not_found" });
	});

	it("refuses read-only advisor transcripts", async () => {
		AgentRegistry.global().register({ id: "adv", displayName: "advisor", kind: "advisor", session: null });
		expect(await applyRpcReviveSubagent("adv", scope)).toEqual({ ok: false, reason: "advisor_readonly" });
	});

	it("is idempotent for a live agent", async () => {
		AgentRegistry.global().register({ id: "sub1", displayName: "worker", kind: "sub", session: stubSession() });
		expect(await applyRpcReviveSubagent("sub1", scope)).toEqual({ ok: true });
	});

	it("maps a parked agent with no reviver to not_parked", async () => {
		AgentRegistry.global().register({
			id: "sub2",
			displayName: "worker",
			kind: "sub",
			session: null,
			sessionFile: "/tmp/nonexistent-session-file.jsonl",
			status: "parked",
		});
		expect(await applyRpcReviveSubagent("sub2", scope)).toEqual({ ok: false, reason: "not_parked" });
	});
});
