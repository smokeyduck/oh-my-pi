import { expect, it } from "bun:test";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { MemorySessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { TempDir } from "@oh-my-pi/pi-utils";

it.each(["bashExecution", "pythonExecution"] as const)(
	"retains %s output across a session switch without a model reply",
	async role => {
		using tempDir = TempDir.createSync("gui-execution-persistence-");
		const session = SessionManager.create(tempDir.path(), tempDir.path());
		const result = {
			output: "retained local result",
			exitCode: 0,
			cancelled: false,
			truncated: false,
			timestamp: 1,
		};
		session.appendMessage(
			role === "bashExecution"
				? { ...result, role, command: "printf result" }
				: { ...result, role, code: "print('result')", excludeFromContext: true },
		);
		const original = session.getSessionFile();
		if (!original) throw new Error("Missing persistent session path");
		await session.newSession();
		await session.setSessionFile(original);
		expect(session.getEntries()).toContainEqual(
			expect.objectContaining({
				type: "message",
				message: expect.objectContaining({ role, output: "retained local result" }),
			}),
		);
		await session.close();
	},
);

// The JSONL path is allocated up front but materialized only at the persistence gate; resume hints must gate on isSessionOnDisk().
it("reports the session on disk only once materialized, and never for in-memory sessions", async () => {
	const session = SessionManager.create("/tmp/omp-on-disk", "/tmp/omp-on-disk/sessions", new MemorySessionStorage());
	expect(session.getSessionFile()).toBeTruthy();
	expect(session.isSessionOnDisk()).toBe(false);
	await session.ensureOnDisk();
	expect(session.isSessionOnDisk()).toBe(true);
	expect(SessionManager.inMemory().isSessionOnDisk()).toBe(false);
});
