import { afterEach, expect, it, vi } from "bun:test";
import * as path from "node:path";
import { applyRpcAbortSubagent, applyRpcReviveSubagent } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-agents";
import { RpcSubagentRegistry } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-subagents";
import { AgentRegistry, MAIN_AGENT_ID } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import type { AgentSessionHandle } from "@oh-my-pi/pi-coding-agent/session/agent-session-handle";
import { EventBus } from "@oh-my-pi/pi-coding-agent/utils/event-bus";
import { TempDir } from "@oh-my-pi/pi-utils";

afterEach(() => AgentRegistry.resetGlobalForTests());

it("lists current-root helper records without granting transcript or lifecycle access", async () => {
	await using tmp = await TempDir.create("@omp-rpc-roster-");
	const scope = { sessionId: "current", sessionFile: path.join(tmp.path(), "current.jsonl") };
	const registry = AgentRegistry.global();
	const abort = vi.fn(async () => {});
	const session = { abort, runStartedAt: 100 } as unknown as AgentSessionHandle;
	const put = (id: string, rootSessionId: string, parentId: string, kind: "main" | "sub") =>
		registry.register({
			id,
			displayName: id,
			kind,
			parentId,
			session,
			status: "running",
			sessionFile: path.join(tmp.path(), "separate-store", `${id}.jsonl`),
			history: { rootSessionId },
		});
	registry.register({ id: MAIN_AGENT_ID, displayName: "Main", kind: "main", session, sessionFile: scope.sessionFile });
	const coordinator = put("Coordinator", scope.sessionId, MAIN_AGENT_ID, "main");
	const reviewer = put("Reviewer", scope.sessionId, coordinator.id, "sub");
	const previous = put("PreviousCoordinator", "previous", MAIN_AGENT_ID, "main");
	const previousWorker = put("PreviousReviewer", "previous", previous.id, "sub");
	const ordinary = registry.register({
		id: "Worker",
		displayName: "Worker",
		kind: "sub",
		parentId: MAIN_AGENT_ID,
		session,
		sessionFile: path.join(tmp.path(), "current", "Worker.jsonl"),
		history: { rootSessionId: scope.sessionId },
	});

	const rpc = new RpcSubagentRegistry(new EventBus(), () => {}, () => scope.sessionFile, () => scope.sessionId);
	try {
		const rows = new Map(rpc.getSubagents().map(row => [row.agent, row]));
		expect([...rows.keys()].sort()).toEqual(["Coordinator", "Reviewer", "Worker"]);
		expect(rows.get("Worker")).toMatchObject({ id: ordinary.id, sessionFile: ordinary.sessionFile });
		const coordinatorRow = rows.get("Coordinator")!;
		const reviewerRow = rows.get("Reviewer")!;
		expect(reviewerRow.parentSubagentId).toBe(coordinatorRow.id);
		for (const [row, source] of [[coordinatorRow, coordinator], [reviewerRow, reviewer]] as const) {
			expect(row).toMatchObject({ status: "running", live: true, rosterOnly: true });
			expect(row.id).not.toBe(source.id);
			expect(row.sessionFile).toBeUndefined();
			for (const id of [row.id, source.id]) {
				expect(() => rpc.resolveSessionFile({ subagentId: id })).toThrow("Unknown subagent");
				expect(await applyRpcAbortSubagent(id, scope)).toEqual({ ok: false, reason: "not_found" });
				expect(await applyRpcReviveSubagent(id, scope)).toEqual({ ok: false, reason: "not_found" });
			}
			expect(() => rpc.resolveSessionFile({ sessionFile: source.sessionFile! })).toThrow("Unknown subagent session file");
		}
		// Even after the helper leaves the registry, a lingering external worker does not become actionable.
		registry.unregister(coordinator.id, coordinator);
		expect(await applyRpcAbortSubagent(reviewer.id, scope)).toEqual({ ok: false, reason: "not_found" });
		expect(await applyRpcReviveSubagent(previousWorker.id, scope)).toEqual({ ok: false, reason: "not_found" });
		expect(abort).not.toHaveBeenCalled();
	} finally {
		rpc.dispose();
	}
});
