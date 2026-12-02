import { afterEach, describe, expect, spyOn, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { ImageContent } from "@oh-my-pi/pi-ai";
import {
	handleRpcSessionChange,
	type RpcSessionChangeCommand,
	type RpcSessionChangeResult,
	type RpcSessionChangeSession,
} from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-mode";
import { RpcSubagentRegistry, readRpcSubagentTranscript } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-subagents";
import type { RpcSubagentFrame, RpcSubagentSubscriptionLevel } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-types";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import {
	type SubagentRoutingPayload,
	TASK_SUBAGENT_ROUTING_CHANNEL,
} from "@oh-my-pi/pi-coding-agent/task/session-observer-registry";
import type { AgentProgress } from "@oh-my-pi/pi-coding-agent/task/task-details";
import {
	type SubagentEventPayload,
	type SubagentLifecyclePayload,
	type SubagentProgressPayload,
	TASK_SUBAGENT_EVENT_CHANNEL,
	TASK_SUBAGENT_LIFECYCLE_CHANNEL,
	TASK_SUBAGENT_PROGRESS_CHANNEL,
} from "@oh-my-pi/pi-coding-agent/task";
import { EventBus } from "@oh-my-pi/pi-coding-agent/utils/event-bus";
import { removeSyncWithRetries } from "@oh-my-pi/pi-utils";
import { startFakeRpcServer } from "./helpers/ucodingagen23";

const SESSION_FILE = "/tmp/subagent.jsonl";
const tempPaths: string[] = [];
const registries: RpcSubagentRegistry[] = [];

afterEach(() => {
	for (const registry of registries.splice(0)) registry.dispose();
	for (const tempPath of tempPaths.splice(0)) removeSyncWithRetries(tempPath);
});

function createProgress(overrides: Partial<AgentProgress> = {}): AgentProgress {
	return {
		index: 0,
		id: "SubagentA",
		agent: "task",
		agentSource: "bundled",
		status: "running",
		task: "Do work",
		assignment: "Implement work",
		description: "Worker",
		recentTools: [],
		recentOutput: [],
		toolCount: 0,
		requests: 0,
		tokens: 0,
		cost: 0,
		durationMs: 0,
		...overrides,
	};
}

function createRegistryWithSnapshot(): RpcSubagentRegistry {
	const eventBus = new EventBus();
	const registry = new RpcSubagentRegistry(eventBus, () => {});
	eventBus.emit(TASK_SUBAGENT_LIFECYCLE_CHANNEL, {
		id: "SubagentA",
		index: 0,
		agent: "task",
		agentSource: "bundled",
		status: "started",
		sessionFile: "/tmp/subagent.jsonl",
	} satisfies SubagentLifecyclePayload);
	expect(registry.getSubagents()).toHaveLength(1);
	return registry;
}

type SessionChangeStubOptions = {
	newSession?: boolean;
	switchSession?: boolean;
	fork?: boolean;
	branch?: {
		selectedText: string;
		selectedImages: ImageContent[];
		cancelled: boolean;
	};
	isStreaming?: boolean;
	isCompacting?: boolean;
};

function createSessionChangeSession(options: SessionChangeStubOptions): RpcSessionChangeSession {
	return {
		isStreaming: options.isStreaming ?? false,
		isCompacting: options.isCompacting ?? false,
		newSession: async (_options?: unknown) => options.newSession ?? true,
		switchSession: async (_sessionPath: string) => options.switchSession ?? true,
		branch: async (_entryId: string) =>
			options.branch ?? {
				selectedText: "branched text",
				selectedImages: [],
				cancelled: false,
			},
		fork: async (_entryId?: string) => options.fork ?? true,
	};
}

function tracked(level?: RpcSubagentSubscriptionLevel) {
	const frames: RpcSubagentFrame[] = [];
	const bus = new EventBus();
	const registry = new RpcSubagentRegistry(bus, frame => frames.push(frame), undefined, () => "current-session");
	registries.push(registry);
	if (level) registry.setSubscriptionLevel(level);
	const lifecycle = (overrides: Partial<SubagentLifecyclePayload> = {}) =>
		bus.emit(TASK_SUBAGENT_LIFECYCLE_CHANNEL, {
			id: "SubagentA",
			index: 0,
			agent: "task",
			agentSource: "bundled",
			status: "started",
			sessionFile: SESSION_FILE,
			...overrides,
		} satisfies SubagentLifecyclePayload);
	const progress = () =>
		bus.emit(TASK_SUBAGENT_PROGRESS_CHANNEL, {
			index: 0,
			agent: "task",
			agentSource: "bundled",
			task: "Do work",
			assignment: "Implement work",
			parentToolCallId: "toolu_parent",
			sessionFile: SESSION_FILE,
			progress: {
				index: 0,
				id: "SubagentA",
				agent: "task",
				agentSource: "bundled",
				status: "running",
				task: "Do work",
				assignment: "Implement work",
				description: "Worker",
				recentTools: [],
				recentOutput: [],
				toolCount: 0,
				requests: 0,
				tokens: 0,
				cost: 0,
				durationMs: 0,
			},
		} satisfies SubagentProgressPayload);
	const event = (id = "SubagentA") =>
		bus.emit(TASK_SUBAGENT_EVENT_CHANNEL, { id, event: { type: "agent_start" } } satisfies SubagentEventPayload);
	return { frames, bus, registry, lifecycle, progress, event };
}

describe("RPC subagent registry", () => {
	test("defaults subagent frame emission to off while tracking snapshots", () => {
		const { frames, registry, lifecycle, progress, event } = tracked();
		expect(registry.getSubscriptionLevel()).toBe("off");
		lifecycle({ parentToolCallId: "toolu_parent" });
		progress();
		event();
		expect(frames).toHaveLength(0);
		expect(registry.getSubagents()).toMatchObject([
			{ id: "SubagentA", status: "running", sessionFile: SESSION_FILE },
		]);
	});

	test("emits progress frames after explicit progress subscription and snapshots tracked subagents", () => {
		const { frames, registry, lifecycle, progress } = tracked("progress");
		lifecycle({ parentToolCallId: "toolu_parent" });
		progress();
		expect(frames.map(frame => frame.type)).toEqual(["subagent_lifecycle", "subagent_progress"]);
		expect(registry.getSubagents()).toMatchObject([
			{
				id: "SubagentA",
				status: "running",
				task: "Do work",
				assignment: "Implement work",
				sessionFile: SESSION_FILE,
				parentToolCallId: "toolu_parent",
			},
		]);
	});

	test("publishes only owned routing preflight and settles it without admitting ordinary early progress", () => {
		const { bus, frames, registry, lifecycle, progress } = tracked("progress");
		const selecting: SubagentRoutingPayload = {
			rootSessionId: "current-session",
			attemptId: "attempt-a",
			progress: {
				index: 0,
				agent: "task",
				agentSource: "bundled",
				task: "Do work",
				parentToolCallId: "toolu_parent",
				progress: createProgress({ status: "pending", modelRouting: { status: "selecting" } }),
			},
		};
		const publish = (payload: SubagentRoutingPayload) => bus.emit(TASK_SUBAGENT_ROUTING_CHANNEL, payload);
		const aborted: SubagentRoutingPayload = {
			...selecting,
			progress: {
				...selecting.progress,
				progress: createProgress({ status: "aborted", modelRouting: { status: "kept" } }),
			},
		};
		progress();
		publish({ ...selecting, rootSessionId: "other-session" });
		expect(frames).toHaveLength(0);
		publish(selecting);
		progress();
		lifecycle({ parentToolCallId: "other-call" });
		publish({ ...aborted, attemptId: "attempt-b" });
		expect(frames).toEqual([{ type: "subagent_progress", payload: selecting.progress }]);
		expect(registry.getReportedSubagent("SubagentA")).toBeUndefined();
		expect(() => registry.resolveSessionFile({ subagentId: "SubagentA" })).toThrow();
		publish(aborted);
		expect(frames.at(-1)).toEqual({ type: "subagent_progress", payload: aborted.progress });
		expect(registry.getSubagents().find(row => row.id === "SubagentA")).toMatchObject({ status: "aborted" });

		registry.clear();
		publish(selecting);
		lifecycle({ parentToolCallId: "toolu_parent" });
		progress();
		publish(aborted);
		expect(frames.slice(-3).map(frame => frame.type)).toEqual(["subagent_progress", "subagent_lifecycle", "subagent_progress"]);
		expect(registry.getReportedSubagent("SubagentA")).toMatchObject({ status: "running", sessionFile: SESSION_FILE });
	});

	test("clears stale snapshots when the active RPC session changes", () => {
		AgentRegistry.resetGlobalForTests();
		const eventBus = new EventBus();
		const registry = new RpcSubagentRegistry(eventBus, () => {});
		AgentRegistry.global().register({
			id: "SubagentA",
			displayName: "SubagentA",
			kind: "sub",
			session: null,
			status: "idle",
		});
		AgentRegistry.global().register({
			id: "RegistryOnly",
			displayName: "RegistryOnly",
			kind: "advisor",
			session: null,
			status: "parked",
		});
		eventBus.emit(TASK_SUBAGENT_LIFECYCLE_CHANNEL, {
			id: "SubagentA",
			index: 0,
			agent: "task",
			agentSource: "bundled",
			status: "started",
			sessionFile: "/tmp/subagent.jsonl",
		} satisfies SubagentLifecyclePayload);

		expect(registry.getSubagents()).toHaveLength(2);
		registry.clear();

		expect(registry.getSubagents()).toHaveLength(0);
		// A real lifecycle in the new session may reuse the stable id and must
		// become visible again instead of remaining permanently filtered.
		eventBus.emit(TASK_SUBAGENT_LIFECYCLE_CHANNEL, {
			id: "SubagentA",
			index: 0,
			agent: "task",
			agentSource: "bundled",
			status: "started",
			sessionFile: "/tmp/new-subagent.jsonl",
		} satisfies SubagentLifecyclePayload);
		expect(registry.getSubagents()).toMatchObject([{ id: "SubagentA", sessionFile: "/tmp/new-subagent.jsonl" }]);
		registry.dispose();
		AgentRegistry.resetGlobalForTests();
	});
	test("clears stale snapshots after successful RPC session changes", async () => {
		const cases: Array<{
			command: RpcSessionChangeCommand;
			session: RpcSessionChangeSession;
			expected: RpcSessionChangeResult;
		}> = [
			{
				command: { type: "new_session", parentSession: "/tmp/parent.jsonl" },
				session: createSessionChangeSession({ newSession: true }),
				expected: { type: "new_session", data: { cancelled: false } },
			},
			{
				command: { type: "drop_session" },
				session: createSessionChangeSession({ newSession: true }),
				expected: { type: "drop_session", data: { cancelled: false } },
			},
			{
				command: { type: "switch_session", sessionPath: "/tmp/next.jsonl" },
				session: createSessionChangeSession({ switchSession: true }),
				expected: { type: "switch_session", data: { cancelled: false } },
			},
			{
				command: { type: "branch", entryId: "entry-1" },
				session: createSessionChangeSession({
					branch: {
						selectedText: "Branch text",
						selectedImages: [],
						cancelled: false,
					},
				}),
				expected: {
					type: "branch",
					data: { text: "Branch text", cancelled: false },
				},
			},
			{
				command: { type: "fork", entryId: "entry-1" },
				session: createSessionChangeSession({ fork: true }),
				expected: { type: "fork", data: { cancelled: false } },
			},
		];

		for (const testCase of cases) {
			const registry = createRegistryWithSnapshot();
			try {
				const result = await handleRpcSessionChange(testCase.session, testCase.command, registry);

				expect(result).toEqual(testCase.expected);
				expect(registry.getSubagents()).toHaveLength(0);
				expect(() => registry.resolveSessionFile({ subagentId: "SubagentA" })).toThrow(
					/Unknown subagent or session file unavailable/,
				);
			} finally {
				registry.dispose();
			}
		}
	});

	test("keeps stale snapshots when RPC session changes are cancelled", async () => {
		const cases: Array<{
			command: RpcSessionChangeCommand;
			session: RpcSessionChangeSession;
			expected: RpcSessionChangeResult;
		}> = [
			{
				command: { type: "new_session", parentSession: "/tmp/parent.jsonl" },
				session: createSessionChangeSession({ newSession: false }),
				expected: { type: "new_session", data: { cancelled: true } },
			},
			{
				command: { type: "drop_session" },
				session: createSessionChangeSession({ newSession: false }),
				expected: { type: "drop_session", data: { cancelled: true } },
			},
			{
				command: { type: "switch_session", sessionPath: "/tmp/next.jsonl" },
				session: createSessionChangeSession({ switchSession: false }),
				expected: { type: "switch_session", data: { cancelled: true } },
			},
			{
				command: { type: "branch", entryId: "entry-1" },
				session: createSessionChangeSession({
					branch: { selectedText: "", selectedImages: [], cancelled: true },
				}),
				expected: { type: "branch", data: { text: "", cancelled: true } },
			},
			{
				command: { type: "fork" },
				session: createSessionChangeSession({ fork: false }),
				expected: { type: "fork", data: { cancelled: true } },
			},
		];

		for (const testCase of cases) {
			const registry = createRegistryWithSnapshot();
			try {
				const result = await handleRpcSessionChange(testCase.session, testCase.command, registry);

				expect(result).toEqual(testCase.expected);
				expect(registry.getSubagents()).toMatchObject([{ id: "SubagentA" }]);
				expect(registry.resolveSessionFile({ subagentId: "SubagentA" })).toBe("/tmp/subagent.jsonl");
			} finally {
				registry.dispose();
			}
		}
	});

	test("drop_session passes the destructive new-session option", async () => {
		let receivedOptions: unknown;
		const session: RpcSessionChangeSession = {
			...createSessionChangeSession({ newSession: true }),
			newSession: async options => {
				receivedOptions = options;
				return true;
			},
		};

		expect(await handleRpcSessionChange(session, { type: "drop_session" })).toEqual({
			type: "drop_session",
			data: { cancelled: false },
		});
		expect(receivedOptions).toEqual({ drop: true });
	});

	test("drop_session refuses to delete while the session is compacting", async () => {
		const session = createSessionChangeSession({ isCompacting: true });

		await expect(handleRpcSessionChange(session, { type: "drop_session" })).rejects.toThrow(
			"Cannot delete a session while it is running",
		);
	});

	test("retains terminal snapshots with last-known labels while retaining transcript selectors", () => {
		const eventBus = new EventBus();
		const registry = new RpcSubagentRegistry(eventBus, () => {});
		const sessionFile = "/tmp/subagent.jsonl";
		eventBus.emit(TASK_SUBAGENT_LIFECYCLE_CHANNEL, {
			id: "SubagentA",
			index: 0,
			agent: "task",
			agentSource: "bundled",
			status: "started",
			sessionFile,
		} satisfies SubagentLifecyclePayload);
		eventBus.emit(TASK_SUBAGENT_PROGRESS_CHANNEL, {
			index: 0,
			agent: "task",
			agentSource: "bundled",
			// The wire's task is the full rendered prompt template for task-tool
			// spawns; assignment carries the raw task text.
			task: "<rendered template>…Implement work…</rendered template>",
			assignment: "Implement work",
			sessionFile,
			progress: createProgress({ durationMs: 19_800 }),
		} satisfies SubagentProgressPayload);

		expect(registry.getSubagents()).toHaveLength(1);
		eventBus.emit(TASK_SUBAGENT_LIFECYCLE_CHANNEL, {
			id: "SubagentA",
			index: 0,
			agent: "task",
			agentSource: "bundled",
			status: "completed",
			sessionFile,
		} satisfies SubagentLifecyclePayload);

		// Terminal rows stay discoverable with their last-known labels and final
		// progress — the GUI keeps showing the finished card (elapsed from
		// durationMs) instead of a blank rediscovered row.
		expect(registry.getSubagents()).toMatchObject([
			{
				id: "SubagentA",
				status: "completed",
				task: "<rendered template>…Implement work…</rendered template>",
				assignment: "Implement work",
				progress: { durationMs: 19_800 },
			},
		]);
		expect(registry.resolveSessionFile({ subagentId: "SubagentA" })).toBe(sessionFile);
		expect(registry.resolveSessionFile({ sessionFile })).toBe(sessionFile);
		registry.dispose();
	});

	test("lists agents in spawn order across task calls, and a revived agent keeps its place", () => {
		const eventBus = new EventBus();
		const registry = new RpcSubagentRegistry(eventBus, () => {});
		const lifecycle = (id: string, index: number, callId: string, status: "started" | "completed") =>
			eventBus.emit(TASK_SUBAGENT_LIFECYCLE_CHANNEL, {
				id,
				index,
				agent: "task",
				agentSource: "bundled",
				status,
				parentToolCallId: callId,
			} satisfies SubagentLifecyclePayload);
		const now = spyOn(Date, "now");
		try {
			now.mockReturnValue(1_000);
			lifecycle("Zed", 0, "call-1", "started");
			lifecycle("Yew", 1, "call-1", "started");
			now.mockReturnValue(2_000);
			lifecycle("Amy", 0, "call-2", "started");
			lifecycle("Zed", 0, "call-1", "completed");
			now.mockReturnValue(3_000);
			lifecycle("Zed", 0, "call-1", "started");
		} finally {
			now.mockRestore();
		}

		expect(registry.getSubagents().map(row => [row.id, row.spawnedAt])).toEqual([
			["Zed", 1_000],
			["Yew", 1_000],
			["Amy", 2_000],
		]);
		registry.dispose();
	});

	test("an idle registry ref never resurrects a finished agent; parked refs stay revivable", () => {
		AgentRegistry.resetGlobalForTests();
		try {
			const eventBus = new EventBus();
			const registry = new RpcSubagentRegistry(eventBus, () => {});
			const sessionFile = "/tmp/subagent.jsonl";
			eventBus.emit(TASK_SUBAGENT_LIFECYCLE_CHANNEL, {
				id: "SubagentA",
				index: 0,
				agent: "task",
				agentSource: "bundled",
				status: "started",
				sessionFile,
			} satisfies SubagentLifecyclePayload);
			eventBus.emit(TASK_SUBAGENT_PROGRESS_CHANNEL, {
				index: 0,
				agent: "task",
				agentSource: "bundled",
				task: "Do work",
				assignment: "Implement work",
				sessionFile,
				progress: createProgress({ durationMs: 19_800 }),
			} satisfies SubagentProgressPayload);
			eventBus.emit(TASK_SUBAGENT_LIFECYCLE_CHANNEL, {
				id: "SubagentA",
				index: 0,
				agent: "task",
				agentSource: "bundled",
				status: "completed",
				sessionFile,
			} satisfies SubagentLifecyclePayload);

			// Finished agents stay registered as idle refs (agent-registry
			// retention model): the ref merge must not flip the card back live.
			const agents = AgentRegistry.global();
			const ref = agents.register({
				id: "SubagentA",
				displayName: "SubagentA",
				kind: "sub",
				session: null,
				status: "idle",
			});
			expect(registry.getSubagents()).toMatchObject([
				{
					id: "SubagentA",
					status: "completed",
					assignment: "Implement work",
					progress: { durationMs: 19_800 },
				},
			]);

			// A resumable ref status (abort → park) legitimately takes over the card.
			agents.setStatus("SubagentA", "parked", ref);
			expect(registry.getSubagents()).toMatchObject([
				{
					id: "SubagentA",
					status: "parked",
					assignment: "Implement work",
					progress: { durationMs: 19_800 },
				},
			]);

			// Once the ref goes away the terminal snapshot remains.
			agents.unregister("SubagentA", ref);
			expect(registry.getSubagents()).toMatchObject([{ id: "SubagentA", status: "completed" }]);
			registry.dispose();
		} finally {
			AgentRegistry.resetGlobalForTests();
		}
	});

	test("marks a claimed-running registry ref without an attached turn as stale", () => {
		AgentRegistry.resetGlobalForTests();
		try {
			const registry = new RpcSubagentRegistry(new EventBus(), () => {});
			AgentRegistry.global().register({
				id: "Zombie",
				displayName: "Zombie",
				kind: "sub",
				session: null,
				status: "running",
			});

			expect(registry.getSubagents()).toMatchObject([{ id: "Zombie", status: "running", live: false }]);
			registry.dispose();
		} finally {
			AgentRegistry.resetGlobalForTests();
		}
	});

	test("gates raw subagent events behind the events subscription level, and stops after dispose", () => {
		const { frames, registry, event } = tracked();
		const counts: number[] = [];
		for (const level of ["off", "events", "progress", "events"] as const) {
			registry.setSubscriptionLevel(level);
			event();
			counts.push(frames.length);
		}
		expect(counts).toEqual([0, 1, 1, 2]);
		expect(frames[0]).toEqual({
			type: "subagent_event",
			payload: { id: "SubagentA", event: { type: "agent_start" } },
		});
		registry.dispose();
		registry.setSubscriptionLevel("events");
		event();
		expect(frames).toHaveLength(2);
	});

	test("forwards nested subagent frames published on the shared observability bus", () => {
		const { frames, lifecycle, event } = tracked("events");
		lifecycle({ id: "Kid", index: 1, parentToolCallId: "call-1", sessionFile: undefined });
		lifecycle({ id: "Kid.Grandkid", index: 2, parentToolCallId: "call-2", sessionFile: undefined });
		event("Kid.Grandkid");
		expect(frames.map(frame => [frame.type, "id" in frame.payload ? frame.payload.id : undefined])).toEqual([
			["subagent_lifecycle", "Kid"],
			["subagent_lifecycle", "Kid.Grandkid"],
			["subagent_event", "Kid.Grandkid"],
		]);
	});

	test("scopes observability to each root session — another tree's bus stays invisible", () => {
		const a = tracked("events");
		const b = tracked("events");
		b.lifecycle({ id: "Kid", index: 1 });
		expect(a.frames).toEqual([]);
		expect(b.frames).toHaveLength(1);
	});
});

describe("readRpcSubagentTranscript", () => {
	const tempDir = () => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-rpc-subagent-transcript-"));
		tempPaths.push(dir);
		return dir;
	};

	test("returns complete JSONL entries and byte cursor", async () => {
		const dir = tempDir();
		const sessionFile = path.join(dir, "session.jsonl");
		const timestamp = "2026-06-09T00:00:00.000Z";
		const complete = [
			{ type: "session", id: "s1", timestamp, cwd: dir },
			{
				type: "message",
				id: "m1",
				parentId: null,
				timestamp,
				message: { role: "user", content: [{ type: "text", text: "hello" }] },
			},
		]
			.map(entry => `${JSON.stringify(entry)}\n`)
			.join("");
		await Bun.write(sessionFile, `${complete}{"type":"message"`);

		const result = await readRpcSubagentTranscript(sessionFile);
		expect(result.entries).toHaveLength(2);
		expect(result.messages).toHaveLength(1);
		expect(result.nextByte).toBe(Buffer.byteLength(complete, "utf8"));
		expect(result.reset).toBe(false);
	});

	test("returns empty cursor result for missing transcript files", async () => {
		const sessionFile = path.join(tempDir(), "missing.jsonl");
		expect(await readRpcSubagentTranscript(sessionFile, 42)).toEqual({
			sessionFile,
			fromByte: 42,
			nextByte: 42,
			reset: false,
			entries: [],
			messages: [],
		});
	});
});

describe("RpcClient subagent frames", () => {
	test("dispatches subagent frames and session-specific events", async () => {
		const subagent = { id: "SubagentA", index: 0, agent: "task", agentSource: "bundled" };
		const progress = {
			...subagent,
			status: "running",
			task: "Do work",
			assignment: "Implement work",
			recentTools: [],
			recentOutput: [],
			toolCount: 0,
			tokens: 0,
			cost: 0,
			durationMs: 0,
		};
		const { client, stop } = await startFakeRpcServer(
			() => `
	const subagent = ${JSON.stringify(subagent)};
	if (frame.type === "set_subagent_subscription") respond(frame, { level: frame.level });
	if (frame.type === "get_subagents") respond(frame, { subagents: [{ ...subagent, status: "running", lastUpdate: 1 }] });
	if (frame.type === "get_subagent_messages") {
		respond(frame, { sessionFile: frame.sessionFile || ${JSON.stringify(SESSION_FILE)}, fromByte: frame.fromByte || 0, nextByte: 0, reset: false, entries: [], messages: [] });
	}
	if (frame.type === "prompt") {
		respond(frame);
		write({ type: "notice", level: "info", message: "subagent test" });
		write({ type: "subagent_lifecycle", payload: { ...subagent, status: "started", sessionFile: ${JSON.stringify(SESSION_FILE)} } });
		write({ type: "subagent_progress", payload: { index: 0, agent: "task", agentSource: "bundled", task: "Do work", assignment: "Implement work", sessionFile: ${JSON.stringify(SESSION_FILE)}, progress: ${JSON.stringify(progress)} } });
		write({ type: "subagent_event", payload: { id: "SubagentA", event: { type: "agent_start" } } });
		write({ type: "agent_end", messages: [] });
		write({ type: "prompt_result", id: frame.id, agentInvoked: true, status: "completed" });
	}`,
		);
		try {
			const lifecycleIds: string[] = [];
			const progressTasks: string[] = [];
			const rawEventTypes: string[] = [];
			const sessionEventTypes: string[] = [];
			client.onSubagentLifecycle(payload => lifecycleIds.push(payload.id));
			client.onSubagentProgress(payload => progressTasks.push(payload.task));
			client.onSubagentEvent(payload => rawEventTypes.push(payload.event.type));
			client.onSessionEvent(event => sessionEventTypes.push(event.type));

			// Plain await, not `.resolves`: on Windows Bun's in-place promise wait never services the child pipe.
			expect(await client.setSubagentSubscription("events")).toBe("events");
			await client.promptAndWait("Trigger subagent frames");
			expect(await client.getSubagents()).toHaveLength(1);
			expect(await client.getSubagentMessages({ sessionFile: SESSION_FILE })).toMatchObject({
				sessionFile: SESSION_FILE,
			});
			expect(lifecycleIds).toEqual(["SubagentA"]);
			expect(progressTasks).toEqual(["Do work"]);
			expect(rawEventTypes).toEqual(["agent_start"]);
			expect(sessionEventTypes).toContain("notice");
		} finally {
			await stop();
		}
	});
});
