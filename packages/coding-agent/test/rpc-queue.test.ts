import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as path from "node:path";
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import type { SessionQueuedMessage } from "@oh-my-pi/pi-coding-agent/session/agent-session-types";
import { Agent } from "@oh-my-pi/pi-agent-core";
import { createMockModel, type MockCall } from "@oh-my-pi/pi-ai/providers/mock";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import {
	applyRpcGetQueue,
	applyRpcQueueClear,
	applyRpcQueueEdit,
	applyRpcQueueMove,
	applyRpcQueueRemove,
} from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-queue";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { convertToLlm } from "@oh-my-pi/pi-coding-agent/session/messages";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { TempDir } from "@oh-my-pi/pi-utils";

/**
 * Contract tests for the queue-management RPC commands (get_queue /
 * queue_remove / queue_move / queue_clear). Pins the wire shapes and the
 * displayability contract: only user-restorable entries are listed and
 * cleared — advisor cards, hidden companions, and internal steers are
 * excluded from get_queue and survive queue_clear (mirroring the default
 * AgentSession.clearQueue filtering). Ids are stable per entry, never array
 * indices.
 */

let tempDir: TempDir;
let authStorage: AuthStorage | undefined;
let session: AgentSession;
let modelCalls: readonly MockCall[];

beforeEach(async () => {
	tempDir = TempDir.createSync("@pi-rpc-queue-");
	const model = getBundledModel("anthropic", "claude-sonnet-4-5");
	if (!model) throw new Error("Expected claude-sonnet-4-5 model to exist");

	authStorage = await AuthStorage.create(path.join(tempDir.path(), "testauth.db"));
	authStorage.keys.setRuntime("anthropic", "test-key");
	const modelRegistry = new ModelRegistry(authStorage, path.join(tempDir.path(), "models.yml"));
	const settings = Settings.isolated({ "compaction.enabled": false });

	const mock = createMockModel({ handler: () => ({ content: ["done"] }) });
	modelCalls = mock.calls;
	const agent = new Agent({
		getApiKey: () => "test-key",
		initialState: { model, systemPrompt: ["Test"], tools: [], messages: [] },
		convertToLlm,
		streamFn: mock.stream,
	});
	session = new AgentSession({
		agent,
		sessionManager: SessionManager.inMemory(tempDir.path()),
		settings,
		modelRegistry,
		toolRegistry: new Map(),
	});
});

afterEach(async () => {
	await session.dispose();
	authStorage?.close();
	authStorage = undefined;
	tempDir.removeSync();
});

/** The shape AgentSession#queueUserMessage enqueues for a user steer/follow-up. */
function userQueued(text: string, timestamp: number): AgentMessage {
	return { role: "user", content: text, attribution: "user", timestamp };
}

function advisorCard(timestamp: number): AgentMessage {
	return {
		role: "custom",
		customType: "advisor",
		content: "advisor note",
		display: true,
		attribution: "agent",
		timestamp,
	} as AgentMessage;
}

function hiddenUserCompanion(timestamp: number, content = "notice"): AgentMessage {
	return {
		role: "custom",
		customType: "ultrathink-notice",
		content,
		display: false,
		attribution: "user",
		timestamp,
	} as AgentMessage;
}

/** Hidden agent-authored internal steer (goal/plan context family). */
function hiddenInternalSteer(timestamp: number): AgentMessage {
	return {
		role: "custom",
		customType: "goal-mode-context",
		content: "internal",
		display: false,
		attribution: "agent",
		timestamp,
	} as AgentMessage;
}

function structuredUserCommand(timestamp: number): AgentMessage {
	return {
		role: "custom",
		customType: "skill",
		content: "expanded skill prompt",
		display: true,
		attribution: "user",
		details: { __queueChipText: "/skill run" },
		timestamp,
	} as AgentMessage;
}

describe("applyRpcGetQueue", () => {
	it("lists both lanes in insertion order with stable ids, text, and timestamps", () => {
		session.agent.steer(userQueued("steer me", 100));
		session.agent.followUp(userQueued("later", 200));
		session.agent.steer(userQueued("steer again", 300));

		expect(applyRpcGetQueue(session)).toEqual({
			steering: [
				{ id: "s1", text: "steer me", editable: true, timestamp: 100 },
				{ id: "s3", text: "steer again", editable: true, timestamp: 300 },
			],
			followUp: [{ id: "f2", text: "later", editable: true, timestamp: 200 }],
		});
	});

	it("excludes advisor cards, hidden companions, and internal steers", () => {
		session.agent.steer(advisorCard(10));
		session.agent.steer(hiddenInternalSteer(20));
		session.agent.steer(userQueued("visible steer", 30));
		session.agent.followUp(hiddenUserCompanion(40));
		session.agent.followUp(userQueued("visible follow-up", 50));

		const queue = applyRpcGetQueue(session);
		expect(queue.steering.map(entry => entry.text)).toEqual(["visible steer"]);
		expect(queue.followUp.map(entry => entry.text)).toEqual(["visible follow-up"]);
		// The hidden/agent-authored entries stay queued server-side.
		expect(session.agent.peekSteeringQueue()).toHaveLength(3);
		expect(session.agent.peekFollowUpQueue()).toHaveLength(2);
	});

	it("keeps ids stable across session-style queue filtering", () => {
		session.agent.steer(userQueued("keep one", 1));
		const card = advisorCard(2);
		session.agent.steer(card);
		session.agent.steer(userQueued("keep two", 3));
		const before = applyRpcGetQueue(session).steering.map(entry => entry.id);

		// #extractQueuedAdvisorCards-style reinsertion of survivors by reference.
		session.agent.replaceQueues(
			session.agent.peekSteeringQueue().filter(message => message !== card),
			[...session.agent.peekFollowUpQueue()],
		);

		expect(applyRpcGetQueue(session).steering.map(entry => entry.id)).toEqual(before);
	});
});

it("the primary model receives a language marker only for the spoken prompt", async () => {
	await session.prompt("spoken question", { voiceLanguage: "zh" });
	await session.prompt("typed question");
	await session.prompt("synthetic turn", { synthetic: true, voiceLanguage: "vi" });
	const first = modelCalls[0]?.context.messages.findLast(message => message.role === "user");
	expect(first?.content).toEqual([
		{ type: "text", text: expect.stringContaining("Voice Mode / spoken input: confirmed language zh") },
		{ type: "text", text: "spoken question" },
	]);
	const last = modelCalls.at(-1)?.context.messages;
	expect(last?.findLast(message => message.role === "user")?.content).toEqual([
		{ type: "text", text: "typed question" },
	]);
	expect(JSON.stringify(last)).toContain("synthetic turn");
	expect(JSON.stringify(last)).not.toContain("confirmed language vi");
});

describe("applyRpcQueueEdit", () => {
	it("preserves spoken input metadata during an in-place queue edit and model conversion", async () => {
		await session.withQueueDrainPaused(async () => {
			await session.steer("spoken before edit", undefined, { voiceLanguage: "vi" });
			await session.followUp("ordinary follow-up");
			const id = applyRpcGetQueue(session).steering[0]!.id;
			expect(applyRpcQueueEdit(session, id, "spoken after edit")).toEqual({ updated: true });
			const [spoken] = session.agent.peekSteeringQueue();
			const [typed] = session.agent.peekFollowUpQueue();
			expect(spoken).toMatchObject({
				voiceLanguage: "vi",
				content: [{ type: "text", text: "spoken after edit" }],
			});
			if (typed?.role !== "user") throw new Error("Expected the typed follow-up to be a user message");
			expect(typed).not.toHaveProperty("voiceLanguage");
			const modelMessages = convertToLlm([spoken!, typed]);
			expect(modelMessages[0]).toMatchObject({
				content: [
					{ type: "text", text: expect.stringContaining("Voice Mode / spoken input: confirmed language vi") },
					{ type: "text", text: "spoken after edit" },
				],
			});
			expect(modelMessages[1]).toEqual(typed);
			expect(spoken).toMatchObject({ content: [{ type: "text", text: "spoken after edit" }] });
			applyRpcQueueClear(session);
		});
	});

	it("updates plain user text while preserving id, images, timestamp, and lane", () => {
		const image = { type: "image" as const, data: "aGVsbG8=", mimeType: "image/png" };
		session.agent.followUp({
			role: "user",
			content: [{ type: "text", text: "before" }, image],
			attribution: "user",
			timestamp: 42,
		});
		const before = applyRpcGetQueue(session).followUp[0]!;

		expect(applyRpcQueueEdit(session, before.id, "  after  ")).toEqual({ updated: true });

		expect(applyRpcGetQueue(session)).toEqual({
			steering: [],
			followUp: [{ id: before.id, text: "after", images: [image], editable: true, timestamp: 42 }],
		});
	});

	it("rejects empty text and structured queued commands", () => {
		session.agent.followUp(userQueued("plain", 1));
		session.agent.followUp(structuredUserCommand(2));
		const [plain, structured] = applyRpcGetQueue(session).followUp;

		expect(() => applyRpcQueueEdit(session, plain!.id, " \n ")).toThrow("Queued message text cannot be empty");
		expect(structured!.editable).toBe(false);
		expect(() => applyRpcQueueEdit(session, structured!.id, "replacement")).toThrow(
			"Structured queued commands cannot be edited",
		);
	});
});

describe("applyRpcQueueRemove", () => {
	it("removes exactly the addressed entry from its lane", () => {
		session.agent.steer(userQueued("drop me", 1));
		session.agent.steer(userQueued("keep me", 2));
		session.agent.followUp(userQueued("untouched", 3));
		const target = applyRpcGetQueue(session).steering[0];

		expect(applyRpcQueueRemove(session, target.id)).toEqual({ removed: true });

		const queue = applyRpcGetQueue(session);
		expect(queue.steering.map(entry => entry.text)).toEqual(["keep me"]);
		expect(queue.followUp.map(entry => entry.text)).toEqual(["untouched"]);
	});

	it("removes the entry's contiguous hidden companions", () => {
		session.agent.followUp(hiddenUserCompanion(1, "attached notice"));
		session.agent.followUp(userQueued("drop me", 2));
		const [target] = applyRpcGetQueue(session).followUp;

		expect(applyRpcQueueRemove(session, target!.id)).toEqual({ removed: true });
		expect(session.agent.peekFollowUpQueue()).toEqual([]);
	});

	it("throws on an unknown id (wire: error response)", () => {
		session.agent.steer(userQueued("real", 1));
		expect(() => applyRpcQueueRemove(session, "s999")).toThrow("Unknown queued message id: s999");
		// A consumed id is equally unknown on the second attempt.
		const [{ id }] = applyRpcGetQueue(session).steering;
		applyRpcQueueRemove(session, id);
		expect(() => applyRpcQueueRemove(session, id)).toThrow(`Unknown queued message id: ${id}`);
	});
});

describe("applyRpcQueueMove", () => {
	it("reorders within the entry's own lane and returns the final index", () => {
		session.agent.followUp(userQueued("a", 1));
		session.agent.followUp(userQueued("b", 2));
		session.agent.followUp(userQueued("c", 3));
		session.agent.steer(userQueued("other lane", 4));
		const [a, , c] = applyRpcGetQueue(session).followUp;

		expect(applyRpcQueueMove(session, c.id, 0)).toEqual({ lane: "followUp", index: 0 });
		expect(applyRpcGetQueue(session).followUp.map(entry => entry.text)).toEqual(["c", "a", "b"]);

		// toIndex clamps into the post-removal range instead of erroring.
		expect(applyRpcQueueMove(session, a.id, 99)).toEqual({ lane: "followUp", index: 2 });
		expect(applyRpcGetQueue(session).followUp.map(entry => entry.text)).toEqual(["c", "b", "a"]);

		// The untouched lane keeps its order.
		expect(applyRpcGetQueue(session).steering.map(entry => entry.text)).toEqual(["other lane"]);
	});

	it("switches lanes when toLane is given and keeps the stable id addressable", () => {
		session.agent.steer(userQueued("interrupt", 1));
		session.agent.followUp(userQueued("a", 2));
		session.agent.followUp(userQueued("b", 3));
		const [steer] = applyRpcGetQueue(session).steering;

		// steering → followUp appends at the clamped end; the id keeps working.
		expect(applyRpcQueueMove(session, steer.id, Number.MAX_SAFE_INTEGER, "followUp")).toEqual({
			lane: "followUp",
			index: 2,
		});
		expect(applyRpcGetQueue(session).steering).toEqual([]);
		expect(applyRpcGetQueue(session).followUp.map(entry => entry.text)).toEqual(["a", "b", "interrupt"]);

		// followUp → steering with an explicit index lands exactly there.
		expect(applyRpcQueueMove(session, steer.id, 0, "steering")).toEqual({ lane: "steering", index: 0 });
		expect(applyRpcGetQueue(session).steering.map(entry => entry.text)).toEqual(["interrupt"]);
		expect(applyRpcGetQueue(session).followUp.map(entry => entry.text)).toEqual(["a", "b"]);
	});

	it("reorders by visible index and keeps hidden companions attached", () => {
		session.agent.followUp(hiddenUserCompanion(1, "notice a"));
		session.agent.followUp(userQueued("a", 2));
		session.agent.followUp(hiddenUserCompanion(3, "notice b"));
		session.agent.followUp(userQueued("b", 4));
		const [, b] = applyRpcGetQueue(session).followUp;

		expect(applyRpcQueueMove(session, b!.id, 0)).toEqual({ lane: "followUp", index: 0 });
		expect(applyRpcGetQueue(session).followUp.map(entry => entry.text)).toEqual(["b", "a"]);
		expect(
			session.agent.peekFollowUpQueue().map(message => ("content" in message ? message.content : undefined)),
		).toEqual(["notice b", "b", "notice a", "a"]);
	});

	it("throws on an unknown id", () => {
		expect(() => applyRpcQueueMove(session, "f999", 0)).toThrow("Unknown queued message id: f999");
	});
});

describe("applyRpcQueueClear", () => {
	it("clears both lanes when no lane is given and reports user-restorable removals", () => {
		session.agent.steer(userQueued("steer", 1));
		session.agent.steer(advisorCard(2));
		session.agent.followUp(hiddenUserCompanion(3));
		session.agent.followUp(userQueued("follow-up", 4));
		session.agent.followUp(hiddenInternalSteer(5));

		expect(applyRpcQueueClear(session)).toEqual({ removed: 2 });

		expect(applyRpcGetQueue(session)).toEqual({ steering: [], followUp: [] });
		// Advisor cards and internal steers survive; the hidden companion rode
		// out with its user message (mirroring clearQueue's keep-filter).
		expect(session.agent.peekSteeringQueue()).toHaveLength(1);
		expect(session.agent.peekFollowUpQueue()).toHaveLength(1);
	});

	it("clears only the addressed lane when lane is given", () => {
		session.agent.steer(userQueued("steer", 1));
		session.agent.followUp(userQueued("follow-up", 2));
		session.agent.followUp(advisorCard(3));

		expect(applyRpcQueueClear(session, "steering")).toEqual({ removed: 1 });

		const queue = applyRpcGetQueue(session);
		expect(queue.steering).toEqual([]);
		expect(queue.followUp.map(entry => entry.text)).toEqual(["follow-up"]);
		// The follow-up lane was not filtered at all: its advisor card survives.
		expect(session.agent.peekFollowUpQueue()).toHaveLength(2);
	});
});

describe("queue RPC input validation", () => {
	it("rejects malformed wire values before mutating either lane", () => {
		session.agent.steer(userQueued("steer", 1));
		session.agent.followUp(userQueued("follow-up", 2));
		const before = applyRpcGetQueue(session);

		expect(() => applyRpcQueueEdit(session, 1, "replacement")).toThrow("queueId must be a non-empty string");
		expect(() => applyRpcQueueEdit(session, before.steering[0]!.id, null)).toThrow("text must be a string");
		expect(() => applyRpcQueueRemove(session, null)).toThrow("queueId must be a non-empty string");
		expect(() => applyRpcQueueMove(session, before.steering[0]!.id, "0")).toThrow("toIndex must be a finite number");
		expect(() => applyRpcQueueMove(session, before.steering[0]!.id, 0, "other")).toThrow(
			'toLane must be "steering" or "followUp"',
		);
		expect(() => applyRpcQueueClear(session, null)).toThrow('lane must be "steering" or "followUp"');

		expect(applyRpcGetQueue(session)).toEqual(before);
	});
});

describe("queue_update session event", () => {
	interface QueueSnapshot {
		steering: SessionQueuedMessage[];
		followUp: SessionQueuedMessage[];
	}

	function comparable(snapshot: QueueSnapshot) {
		const stripImages = ({ images: _images, ...message }: SessionQueuedMessage) => message;
		return {
			steering: snapshot.steering.map(stripImages),
			followUp: snapshot.followUp.map(stripImages),
		};
	}

	/** Subscribe and collect every queue_update payload, in emission order. */
	function collectQueueUpdates(): QueueSnapshot[] {
		const updates: QueueSnapshot[] = [];
		session.subscribe(event => {
			if (event.type === "queue_update") {
				updates.push({ steering: [...event.steering], followUp: [...event.followUp] });
			}
		});
		return updates;
	}

	it("emits an authoritative snapshot on every enqueue", () => {
		const updates = collectQueueUpdates();
		session.agent.steer(userQueued("first", 1));
		session.agent.followUp(userQueued("second", 2));

		expect(updates).toEqual([
			{ steering: [{ id: "s1", text: "first", editable: true, timestamp: 1 }], followUp: [] },
			{
				steering: [{ id: "s1", text: "first", editable: true, timestamp: 1 }],
				followUp: [{ id: "f2", text: "second", editable: true, timestamp: 2 }],
			},
		]);
	});

	it("emits on edit, remove, move, and clear with the post-mutation snapshot", () => {
		session.agent.followUp(userQueued("a", 1));
		session.agent.followUp(userQueued("b", 2));
		const updates = collectQueueUpdates();
		const [a, b] = applyRpcGetQueue(session).followUp;

		session.removeQueuedMessageById(a!.id);
		session.editQueuedMessageById(b!.id, "edited");
		session.moveQueuedMessageById(b!.id, 0);
		session.agent.steer(advisorCard(3));
		session.clearQueuedMessages();

		// Removal, edit, and clear change the visible snapshot. Moving the only
		// remaining entry and adding an advisor card do not.
		const edited = { id: "f2", text: "edited", editable: true, timestamp: 2 };
		expect(updates.map(comparable)).toEqual([
			{ steering: [], followUp: [{ id: "f2", text: "b", editable: true, timestamp: 2 }] },
			{ steering: [], followUp: [edited] },
			{ steering: [], followUp: [] },
		]);
		// The advisor card still sits in the agent queue — excluded from snapshots.
		expect(session.agent.peekSteeringQueue()).toHaveLength(1);
	});

	it("emits when the drain consumes queued entries", async () => {
		const updates = collectQueueUpdates();
		session.agent.steer(userQueued("drain me", 1));

		await session.agent.continue();

		expect(updates[0]).toEqual({
			steering: [{ id: "s1", text: "drain me", editable: true, timestamp: 1 }],
			followUp: [],
		});
		expect(updates.at(-1)).toEqual({ steering: [], followUp: [] });
		expect(session.agent.hasQueuedMessages()).toBe(false);
	});
});
