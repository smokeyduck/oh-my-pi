import { afterEach, expect, it } from "bun:test";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { readRpcSubagentTranscript } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-subagents";
import { TempDir } from "@oh-my-pi/pi-utils";
import { makeAssistantMessage } from "./session-manager/helpers";

const managers: SessionManager[] = [];
afterEach(async () => {
	for (const manager of managers.splice(0)) await manager.close();
});

it("projects settled background output and file changes after reopen without changing model history or entry ids", async () => {
	using dir = TempDir.createSync("omp-rpc-job-result-");
	const manager = SessionManager.create(dir.path(), dir.path());
	managers.push(manager);
	manager.appendMessage({ role: "user", content: "run command", timestamp: 1 });
	manager.appendMessage({
		...makeAssistantMessage(),
		content: [{ type: "toolCall", id: "background", name: "bash", arguments: { command: "printf completed" } }],
	});
	const resultId = manager.appendMessage({
		role: "toolResult",
		toolCallId: "background",
		toolName: "bash",
		content: [{ type: "text", text: "Backgrounded" }],
		details: { async: { state: "running", jobId: "job-1" } },
		isError: false,
		timestamp: 2,
	});
	await manager.flush();
	const file = manager.getSessionFile()!;
	const before = await readRpcSubagentTranscript(file);
	const details = {
		async: { state: "completed", jobId: "job-1" },
		changes: [
			{
				tool: "write",
				mode: "execute",
				exitCode: 0,
				args: { path: "report.txt", content: "completed" },
				inner: { resolvedPath: "report.txt" },
			},
		],
	};
	manager.appendCustomEntry("job_result", {
		toolCallId: "background",
		toolName: "bash",
		result: { content: [{ type: "text", text: "completed stdout" }], details, isError: false },
	});
	await manager.flush();
	const incremental = await readRpcSubagentTranscript(file, before.nextByte);
	expect(incremental.messages).toHaveLength(1);
	expect(incremental.messages[0]).toMatchObject({
		role: "toolResult",
		toolCallId: "background",
		content: [{ type: "text", text: "completed stdout" }],
		details,
	});
	const reopened = await SessionManager.open(file, dir.path());
	managers.push(reopened);
	const transcript = reopened.buildSessionContext({ transcript: true });
	const index = transcript.messages.findIndex(message => message.role === "toolResult");
	expect(transcript.messageEntryIds?.[index]).toBe(resultId);
	expect(transcript.messages[index]).toMatchObject({ content: [{ type: "text", text: "completed stdout" }], details });
	expect(reopened.buildSessionContext().messages.find(message => message.role === "toolResult")).toMatchObject({
		content: [{ type: "text", text: "Backgrounded" }],
		details: { async: { state: "running" } },
	});
	const subagent = await readRpcSubagentTranscript(file);
	expect(subagent.messages.filter(message => message.role === "toolResult")).toEqual([incremental.messages[0]]);
});
