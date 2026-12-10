import { describe, expect, it } from "bun:test";
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import { encodeRpcFrame, MAX_RPC_FRAME_BYTES } from "../src/modes/rpc/rpc-frame";
import {
	attachRpcMessageEntryIds,
	attachRpcTranscriptEntryIds,
	pageRpcMessages,
	pageRpcTranscriptWindow,
	type RpcMessageSnapshot,
} from "../src/modes/rpc/rpc-messages";
import type { SessionEntry } from "../src/session/session-entries";

function message(index: number, bytes = 32 * 1024): AgentMessage {
	return { role: "user", content: `${index}:${"x".repeat(bytes)}`, timestamp: index };
}

const snapshot: RpcMessageSnapshot = {
	sessionId: "session-1",
	leafId: "leaf-1",
	messageCount: 40,
};

describe("RPC message pagination", () => {
	it("exposes persisted tree ids for cloned and display-rewritten messages", () => {
		const user = message(1, 8);
		const assistant = {
			role: "assistant",
			content: [{ type: "text", text: "answer" }],
			provider: "openai",
			model: "gpt-test",
			timestamp: 2,
			stopReason: "stop",
		} as AgentMessage;
		const branch = [
			{ type: "message", id: "user-entry", parentId: null, timestamp: "2026-01-01", message: user },
			{
				type: "message",
				id: "assistant-entry",
				parentId: "user-entry",
				timestamp: "2026-01-01",
				message: assistant,
			},
		] as SessionEntry[];
		const displayAssistant = {
			...assistant,
			content: [{ type: "text", text: "deobfuscated answer" }],
		} as AgentMessage;

		expect(attachRpcMessageEntryIds([structuredClone(user), displayAssistant], branch)).toMatchObject([
			{ role: "user", entryId: "user-entry" },
			{ role: "assistant", entryId: "assistant-entry" },
		]);
	});

	it("exposes persisted ids for tool results and exact transcript projections", () => {
		const toolResult = {
			role: "toolResult",
			toolCallId: "call-1",
			toolName: "read",
			content: [{ type: "text", text: "done" }],
			isError: false,
			timestamp: 3,
		} as AgentMessage;
		const branch = [
			{ type: "message", id: "tool-entry", parentId: null, timestamp: "2026-01-01", message: toolResult },
		] as SessionEntry[];

		expect(attachRpcMessageEntryIds([toolResult], branch)).toMatchObject([{ entryId: "tool-entry" }]);
		expect(attachRpcMessageEntryIds([toolResult], [], () => "settled-entry")).toMatchObject([
			{ entryId: "settled-entry" },
		]);
		expect(attachRpcTranscriptEntryIds(structuredClone([toolResult]), ["tool-entry"])).toMatchObject([
			{ entryId: "tool-entry" },
		]);
	});

	it("reconstructs a large history from v1-safe pages without loss or overlap", () => {
		const messages = Array.from({ length: snapshot.messageCount }, (_, index) => message(index));
		const reconstructed: AgentMessage[] = [];
		let cursor: string | undefined;
		let pageCount = 0;

		do {
			const page = pageRpcMessages(messages, snapshot, { cursor, limit: 256 });
			const encoded = encodeRpcFrame({
				id: `page-${pageCount}`,
				type: "response",
				command: "get_messages_page",
				success: true,
				data: page,
			});
			expect(Buffer.byteLength(encoded, "utf8")).toBeLessThanOrEqual(MAX_RPC_FRAME_BYTES);
			expect(JSON.parse(encoded).data).toEqual(page);
			reconstructed.push(...page.messages);
			cursor = page.nextCursor;
			pageCount++;
		} while (cursor);

		expect(pageCount).toBeGreaterThan(1);
		expect(reconstructed).toEqual(messages);
	});

	it("sizes pages by escaped bytes, so line breakers that fit raw still split across pages", () => {
		// 100,000 U+0085 are 200 KB raw but 600 KB as `\u0085` escapes: two fit 768 KiB raw, not 1 MiB escaped.
		const messages: AgentMessage[] = [0, 1].map(index => ({
			role: "user",
			content: `${index}:${"\u0085".repeat(100_000)}`,
			timestamp: index,
		}));
		const nelSnapshot = { sessionId: "session-3", leafId: "leaf-3", messageCount: messages.length };
		const first = pageRpcMessages(messages, nelSnapshot, { limit: 256 });
		expect(first.messages).toEqual([messages[0]]);
		const second = pageRpcMessages(messages, nelSnapshot, { cursor: first.nextCursor, limit: 256 });
		expect(second.messages).toEqual([messages[1]]);
		expect(second.nextCursor).toBeUndefined();

		for (const [index, page] of [first, second].entries()) {
			const encoded = encodeRpcFrame({
				id: `page-${index}`,
				type: "response",
				command: "get_messages_page",
				success: true,
				data: page,
			});
			expect(JSON.parse(encoded)).toMatchObject({ success: true, data: page });
		}
	});

	it("rejects a cursor after the session snapshot changes", () => {
		const messages = [message(0, 10), message(1, 10)];
		const original = { ...snapshot, messageCount: messages.length };
		const first = pageRpcMessages(messages, original, { limit: 1 });
		if (!first.nextCursor) throw new Error("Expected the second page cursor");

		expect(() =>
			pageRpcMessages(messages, { ...original, leafId: "leaf-2" }, { cursor: first.nextCursor, limit: 1 }),
		).toThrow("RPC message cursor is stale");
	});

	it("returns one individually oversized message so negotiated v2 can carry it losslessly", () => {
		const messages = [message(0, 2 * 1024 * 1024), message(1, 128)];
		const first = pageRpcMessages(
			messages,
			{ sessionId: "session-2", leafId: "leaf-2", messageCount: messages.length },
			{ limit: 10 },
		);

		expect(first.messages).toEqual([messages[0]]);
		expect(first.nextCursor).toBeDefined();
	});

	it("reads the tail first and keeps an older anchor valid across appends", () => {
		const messages = Array.from({ length: 40 }, (_, index) => message(index));
		const entryIds = messages.map((_, index) => `entry-${index}`);
		const tail = pageRpcTranscriptWindow(messages, entryIds);
		expect(tail.messages.at(-1)).toEqual({ ...messages[39], entryId: "entry-39" });
		expect(tail.messages.length).toBeLessThan(messages.length);
		expect(tail.olderThanEntryId).toBe(tail.messages[0]?.entryId);
		const appended = [...messages, message(40)];
		const appendedIds = [...entryIds, "entry-40"];
		const restored = tail.messages.map(row => row.entryId);
		let before = tail.olderThanEntryId;
		while (before !== undefined) {
			const older = pageRpcTranscriptWindow(appended, appendedIds, before);
			expect(older.messages.length).toBeGreaterThan(0);
			const ids = older.messages.map(row => row.entryId);
			expect(ids).not.toContain(before);
			restored.unshift(...ids);
			before = older.olderThanEntryId;
		}
		expect(restored).toEqual(entryIds);
		expect(() => pageRpcTranscriptWindow(messages, entryIds, "other-branch")).toThrow("RPC message cursor is stale");
	});

	it("keeps archive previews within the byte budget even when the nearest row is oversized", () => {
		const messages = [message(0, MAX_RPC_FRAME_BYTES + 1), message(1, 128)];
		const page = pageRpcMessages(messages, { ...snapshot, messageCount: messages.length }, { strictByteLimit: true });
		expect(page.messages).toEqual([messages[1]]);
		expect(page.totalMessages).toBe(2);
		expect(page.nextCursor).toBeUndefined();
	});
});
