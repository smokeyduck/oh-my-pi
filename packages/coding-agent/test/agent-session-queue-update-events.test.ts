/**
 * Contract: `AgentSession` emits `queue_update` (the RPC-facing snapshot mirrored by `listQueuedMessages()`)
 * whenever the displayable steering/follow-up queue actually changes, and never repeats an unchanged snapshot.
 */
import { afterEach, describe, expect, it } from "bun:test";
import type { Context, SimpleStreamOptions } from "@oh-my-pi/pi-ai";
import type { MockHandler, MockResponse } from "@oh-my-pi/pi-ai/providers/mock";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import type { SessionQueuedMessage } from "@oh-my-pi/pi-coding-agent/session/agent-session-types";
import { convertToLlm } from "@oh-my-pi/pi-coding-agent/session/messages";
import { createTestSession, disposeTestSessions } from "./helpers/t-agent-session-7";

interface QueueSnapshot {
	steering: readonly string[];
	followUp: readonly string[];
	liveSteered: number;
}

interface QueueUpdateSnapshot {
	steering: readonly SessionQueuedMessage[];
	followUp: readonly SessionQueuedMessage[];
}

/** `queue_update` carries structured entries; the legacy state snapshot carries text only. */
function queueTexts(snapshot: QueueUpdateSnapshot): Omit<QueueSnapshot, "liveSteered"> {
	return {
		steering: snapshot.steering.map(message => message.text),
		followUp: snapshot.followUp.map(message => message.text),
	};
}

const EMPTY_UPDATE: QueueUpdateSnapshot = { steering: [], followUp: [] };
const EMPTY: QueueSnapshot = { steering: [], followUp: [], liveSteered: 0 };

afterEach(disposeTestSessions);

function create(responses: MockHandler[], followUpMode: "all" | "one-at-a-time" = "one-at-a-time") {
	const { session } = createTestSession({ responses, agent: { convertToLlm, followUpMode } });
	const updates: QueueUpdateSnapshot[] = [];
	session.subscribe(event => {
		if (event.type !== "queue_update") return;
		updates.push({ steering: event.steering, followUp: event.followUp });
	});
	return { target: session, updates };
}

/** One-shot gate: `wait()` (or the mock `response`) signals `reached`, then blocks until `release()`. */
function hold() {
	const reached = Promise.withResolvers<void>();
	const gate = Promise.withResolvers<void>();
	const wait = () => {
		reached.resolve();
		return gate.promise;
	};
	const response = async (): Promise<MockResponse> => {
		await wait();
		return { content: ["held"] };
	};
	return { reached: reached.promise, release: () => gate.resolve(), wait, response };
}

/** Run `fn` at the first turn's yield boundary, while the session is still streaming. */
function onFirstYield(target: AgentSession, fn: () => Promise<void>): void {
	let ran = false;
	target.agent.setOnBeforeYield(async () => {
		if (ran) return;
		ran = true;
		await fn();
	});
}

/**
 * The first response stays open and claims a steer through live steering (like OpenAI Responses `response.steer`);
 * `finish` then ends it without recording the steer, else it stays open until aborted.
 */
async function claimLiveSteer(finish: boolean) {
	const streaming = Promise.withResolvers<void>();
	const claimed = Promise.withResolvers<void>();
	const liveResponse = async (_context: Context, options?: SimpleStreamOptions): Promise<MockResponse> => {
		const { liveSteering: live, signal } = options ?? {};
		if (!live || !signal) throw new Error("live steering was not offered");
		streaming.resolve();
		await live.wait(signal);
		if (!(await live.claim(signal))) throw new Error("steer was not claimed");
		claimed.resolve();
		if (!finish) await new Promise(resolve => signal.addEventListener("abort", resolve, { once: true }));
		return { content: ["ok"] };
	};
	const { target, updates } = create([liveResponse, { content: ["answered"] }], finish ? "all" : "one-at-a-time");
	const running = target.prompt("start");
	await streaming.promise;
	await target.steer("use tabs");
	await claimed.promise;
	expect(target.getQueuedMessages()).toMatchObject({ steering: ["use tabs"], followUp: [], liveSteered: 1 });
	return { target, updates, running };
}

describe("AgentSession queue_update events", () => {
	it("shows both queued follow-ups, then one after removal, then empty after delivery", async () => {
		const { target, updates } = create([{ content: ["turn one"] }, { content: ["turn two"] }], "all");
		let streamingAtInject: boolean | undefined;
		let removedFirst: boolean | undefined;
		onFirstYield(target, async () => {
			streamingAtInject = target.isStreaming;
			await target.followUp("first");
			await target.followUp("second");
			removedFirst = target.removeQueuedMessage("first", "followUp");
		});

		await target.prompt("hello");

		expect(streamingAtInject).toBe(true);
		expect(removedFirst).toBe(true);
		// The surviving entry remains visible but becomes read-only during delivery.
		expect(updates.map(update => update.followUp.map(({ text, editable }) => ({ text, editable })))).toEqual([
			[{ text: "first", editable: true }],
			[{ text: "first", editable: true }, { text: "second", editable: true }],
			[{ text: "second", editable: true }],
			[{ text: "second", editable: false }],
			[],
		]);
		expect(updates.every(update => update.steering.length === 0)).toBe(true);

		// get_state's RPC-facing text snapshot matches the last emitted event.
		expect(target.getQueuedMessages()).toMatchObject({ ...queueTexts(updates.at(-1)!), liveSteered: 0 });
		for (let i = 1; i < updates.length; i++) {
			expect(updates[i]).not.toEqual(updates[i - 1]);
		}
	});

	it("never re-emits when a mutation leaves the displayable queue unchanged", async () => {
		const { target, updates } = create([{ content: ["turn one"] }]);
		await target.steer("kept");
		target.agent.clearFollowUpQueue();

		expect(updates.map(queueTexts)).toEqual([{ steering: ["kept"], followUp: [] }]);
	});

	it("satisfies the snapshot-string-removal invariant for every queued chip", async () => {
		const { target } = create([{ content: ["turn one"] }, { content: ["turn two"] }]);
		let result: unknown;
		onFirstYield(target, async () => {
			await target.steer("steer one");
			await target.followUp("follow one");
			await target.followUp("follow two");
			const snapshot = target.getQueuedMessages();
			const removed = [
				...snapshot.steering.map(text => target.removeQueuedMessage(text, "steering")),
				...snapshot.followUp.map(text => target.removeQueuedMessage(text, "followUp")),
			];
			result = { snapshot, removed, remaining: target.getQueuedMessages() };
		});

		await target.prompt("hello");

		const snapshot = { steering: ["steer one"], followUp: ["follow one", "follow two"], liveSteered: 0 };
		expect(result).toMatchObject({ snapshot, removed: [true, true, true], remaining: EMPTY });
	});

	it("replaces a rich draft with the edited text in both queue updates and the next model call", async () => {
		let delivered: Context["messages"] | undefined;
		const { target, updates } = create([
			{ content: ["one"] },
			context => {
				delivered = context.messages;
				return { content: ["two"] };
			},
		]);
		onFirstYield(target, async () => {
			await target.followUp("original", undefined, { richText: ["original"], voiceLanguage: "vi" });
			const id = target.listQueuedMessages().followUp[0]!.id;
			expect(target.editQueuedMessageById(id, "edited")).toBe(true);
			expect(updates.at(-1)?.followUp).toMatchObject([{ id, text: "edited", richText: ["edited"] }]);
		});
		await target.prompt("hello");
		const prompt = delivered?.findLast(message => message.role === "user");
		expect(prompt?.content).toEqual([
			{ type: "text", text: expect.stringContaining("Voice Mode / spoken input: confirmed language vi") },
			{ type: "text", text: "edited" },
		]);
	});

	it("announces a live steer claim and its withdrawal by the interrupt path", async () => {
		const { target, updates, running } = await claimLiveSteer(false);
		expect(updates.at(-1)?.steering).toMatchObject([{ text: "use tabs", editable: false }]);

		// The interrupt path (Esc) is what takes a live-steered message back.
		expect(target.clearQueue({ forInterrupt: true }).steering.map(message => message.text)).toEqual(["use tabs"]);
		expect(updates.at(-1)).toEqual(EMPTY_UPDATE);
		expect(target.getQueuedMessages()).toMatchObject(EMPTY);
		await target.abort();
		await running;
	});

	it("keeps a live-steered message listed until the run restores it", async () => {
		const { target, updates, running } = await claimLiveSteer(true);
		await running;

		// The live claim is visible but read-only until restored, under the original queue ID.
		const id = updates[0]?.steering[0]?.id;
		expect(updates.map(update => update.steering.map(({ id, text, editable }) => ({ id, text, editable })))).toEqual([
			[{ id, text: "use tabs", editable: true }],
			[{ id, text: "use tabs", editable: false }],
			[{ id, text: "use tabs", editable: true }],
		]);
		expect(target.getQueuedMessages()).toMatchObject({ steering: ["use tabs"], followUp: [], liveSteered: 0 });
	});

	it("drops a claimed custom steer from queue_update once the transcript records it", async () => {
		const [firstCall, secondCall, prepare] = [hold(), hold(), hold()];
		const { target, updates } = create([
			firstCall.response,
			secondCall.response,
			{ content: ["answered follow-up"] },
		]);
		// Hold the steering preparation after its claim is installed and before it commits.
		const prepareQueued = target.agent.prepareQueuedMessages!;
		target.agent.prepareQueuedMessages = async (messages, signal, queue) => {
			if (queue === "steering") await prepare.wait();
			return prepareQueued(messages, signal, queue);
		};
		const custom = (text: string) => ({
			customType: "q",
			content: text,
			display: true,
			attribution: "user" as const,
		});
		const running = target.prompt("start");

		await firstCall.reached;
		await target.promptCustomMessage(custom("STEER_CUSTOM"), { streamingBehavior: "steer" });
		firstCall.release();
		await prepare.reached;
		// The claim counts as pending input during preparation, never the transient empty queue before it.
		expect(target.getQueuedMessages()).toMatchObject({ ...queueTexts(updates.at(-1)!), liveSteered: 0 });
		expect(queueTexts(updates.at(-1)!)).toEqual({ steering: ["STEER_CUSTOM"], followUp: [] });

		// A different queue arriving mid-preparation must not freeze the claimed steer into later snapshots.
		await target.promptCustomMessage(custom("FOLLOW_CUSTOM"), { streamingBehavior: "followUp" });
		expect(queueTexts(updates.at(-1)!)).toEqual({ steering: ["STEER_CUSTOM"], followUp: ["FOLLOW_CUSTOM"] });

		const steerCleared = Promise.withResolvers<void>();
		target.subscribe(event => event.type === "queue_update" && !event.steering.length && steerCleared.resolve());
		prepare.release();
		await secondCall.reached;
		await steerCleared.promise;
		const steerRecorded = { steering: [], followUp: ["FOLLOW_CUSTOM"], liveSteered: 0 };
		expect(target.getQueuedMessages()).toMatchObject(steerRecorded);
		expect(queueTexts(updates.at(-1)!)).toEqual({ steering: [], followUp: ["FOLLOW_CUSTOM"] });

		secondCall.release();
		await running;
		expect(target.getQueuedMessages()).toMatchObject(EMPTY);
		expect(updates.at(-1)).toEqual(EMPTY_UPDATE);
		const customs = target.sessionManager.getBranch().flatMap(e => (e.type === "custom_message" ? [e.content] : []));
		expect(customs).toEqual(["STEER_CUSTOM", "FOLLOW_CUSTOM"]);
	});

	it("keeps a delivered follow-up listed until the transcript records it", async () => {
		const { target } = create([{ content: ["turn one"] }, { content: ["turn two"] }], "all");
		const recorded = () =>
			target.agent.state.messages.some(m => m.role === "user" && JSON.stringify(m.content).includes("later"));
		const recordedWhenUnlisted: boolean[] = [];
		let listed = false;
		target.subscribe(event => {
			if (event.type !== "queue_update") return;
			if (event.followUp.some(message => message.text === "later")) listed = true;
			else if (listed) {
				listed = false;
				recordedWhenUnlisted.push(recorded());
			}
		});
		const request = hold();
		target.agent.addBeforeModelCallHook(async () => {
			if (target.agent.peekDeliveringMessages("followUp").length) await request.wait();
		});
		onFirstYield(target, () => target.followUp("later"));

		const running = target.prompt("hello");
		await request.reached;
		expect(recorded()).toBe(false);
		expect(target.getQueuedMessages()).toMatchObject({ steering: [], followUp: ["later"], liveSteered: 0 });
		request.release();
		await running;
		expect(target.getQueuedMessages()).toMatchObject(EMPTY);
		expect(recordedWhenUnlisted).toEqual([true]);
	});
});
