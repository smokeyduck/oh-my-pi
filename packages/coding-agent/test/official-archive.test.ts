import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { __resetDirsFromEnvForTests } from "@oh-my-pi/pi-utils";
import { encodeArchive } from "@oh-my-pi/pi-utils/ar";
import { importOfficialArchive, previewOfficialArchive } from "../src/session/official-archive";
import { convertOfficialConversation, parseOfficialConversations } from "../src/session/official-conversation";
import { loadSessionFile } from "../src/session/session-loader";
import { SessionManager } from "../src/session/session-manager";

let root: string;
let saved: Record<string, string | undefined>;
beforeEach(async () => {
	root = await fs.mkdtemp(path.join(os.tmpdir(), "omp-official-"));
	saved = Object.fromEntries(["OMP_PROFILE", "PI_PROFILE", "PI_CODING_AGENT_DIR"].map(key => [key, process.env[key]]));
	delete process.env.OMP_PROFILE;
	delete process.env.PI_PROFILE;
	process.env.PI_CODING_AGENT_DIR = path.join(root, "profile");
	__resetDirsFromEnvForTests();
});
afterEach(async () => {
	for (const [key, value] of Object.entries(saved)) {
		if (value === undefined) {
			delete process.env[key];
		} else {
			process.env[key] = value;
		}
	}
	__resetDirsFromEnvForTests();
	await fs.rm(root, { recursive: true, force: true });
});

function chat(id = "chat") {
	return {
		id,
		title: "Branched export",
		create_time: 1700000000,
		update_time: 1700000010,
		current_node: "right",
		mapping: {
			right: {
				parent: "user",
				message: {
					author: { role: "assistant" },
					create_time: 1700000003,
					content: { content_type: "text", parts: ["Right branch", { artifact: "code()" }] },
				},
			},
			left: {
				parent: "user",
				message: {
					author: { role: "assistant" },
					create_time: 1700000002,
					content: { content_type: "text", parts: ["Left branch"] },
				},
			},
			user: {
				parent: "root",
				message: {
					author: { role: "user" },
					create_time: 1700000001,
					content: { content_type: "text", parts: ["Question"] },
				},
			},
			root: { parent: null, message: null },
		},
	};
}

async function fixture(data: unknown, zip = false): Promise<string> {
	const file = path.join(root, zip ? "export.zip" : "export.json");
	if (zip) {
		const bytes = await encodeArchive(
			"zip",
			new Map<string, string | Uint8Array>([
				["ChatGPT/conversations.json", JSON.stringify(data)],
				[
					"projects.json",
					JSON.stringify([
						{
							uuid: "p",
							name: "Project",
							prompt_template: "inert instructions",
							docs: [{ filename: "../../AGENTS.md", content: "reference document" }],
						},
					]),
				],
				["AGENTS.md", "never activated"],
				["assets/file.bin", new Uint8Array([0, 1, 2, 255])],
			]),
		);
		await fs.writeFile(file, bytes);
	} else {
		await fs.writeFile(file, JSON.stringify(data));
	}
	return file;
}

describe("official export conversion", () => {
	it("preserves all out-of-order branches, dates, roles, unknown blocks and active node through persistence", async () => {
		const file = await fixture([chat()]);
		const preview = await previewOfficialArchive(file);
		expect(preview.sessions[0].messageCount).toBe(3);
		expect(preview.sessions[0].created).toBe("2023-11-14T22:13:20.000Z");
		const imported = await importOfficialArchive(file, preview.archiveId, ["chat"]);
		expect(imported.failed).toEqual([]);
		const loaded = await loadSessionFile(imported.imported[0].sessionPath);
		const messages = loaded.entries.filter(entry => entry.type === "message");
		expect(messages).toHaveLength(4);
		const user = messages.find(entry => entry.message.role === "user")!;
		const assistants = messages.filter(entry => entry.message.role === "assistant");
		expect(assistants.map(entry => entry.parentId)).toEqual([user.id, user.id]);
		expect(assistants.some(entry => JSON.stringify(entry.message).includes("code()"))).toBe(true);
		expect(user.timestamp).toBe("2023-11-14T22:13:21.000Z");
		const reopened = await SessionManager.open(imported.imported[0].sessionPath, undefined, undefined, {
			suppressBreadcrumb: true,
		});
		try {
			const activeReplies = reopened
				.getBranch()
				.filter(entry => entry.type === "message" && entry.message.role === "assistant");
			expect(activeReplies).toHaveLength(1);
			expect(JSON.stringify(activeReplies[0])).toContain("Right branch");
		} finally {
			await reopened.close();
		}
	});

	it("preserves Claude attachments/thinking and makes system/tool roles inert", async () => {
		const parsed = parseOfficialConversations([
			{
				uuid: "c",
				name: "Claude",
				created_at: "2024-01-01T00:00:00Z",
				updated_at: "2024-01-02T00:00:00Z",
				chat_messages: [
					{
						uuid: "u",
						sender: "human",
						text: "hello",
						created_at: "2024-01-01T00:00:01Z",
						attachments: [{ file_name: "missing.pdf", extracted_content: "document text" }],
					},
					{
						uuid: "a",
						sender: "assistant",
						text: "reply",
						content: [{ type: "thinking", thinking: "retained thinking" }],
					},
					{
						uuid: "t",
						sender: "tool",
						content: [{ type: "tool_use", name: "bash", input: { command: "never execute" } }],
					},
				],
			},
		]);
		const { manager, warnings } = await convertOfficialConversation(parsed.conversations[0], parsed.source, root);
		const session = await manager.persistCopy({ sessionDir: path.join(root, "sessions"), suppressBreadcrumb: true });
		const loaded = await loadSessionFile(session.getSessionFile()!);
		const text = JSON.stringify(loaded.entries);
		expect(text).toContain("document text");
		expect(text).toContain("retained thinking");
		expect(text).toContain('"originalRole":"tool"');
		expect(loaded.entries.filter(entry => entry.type === "message" && entry.message.role === "toolResult")).toHaveLength(0);
		expect(warnings.some(warning => warning.includes("latest leaf"))).toBe(true);
	});

	it("retains exact source, projects, docs, assets and inert filenames without mutating input", async () => {
		const file = await fixture([chat()], true);
		const before = await fs.readFile(file);
		const preview = await previewOfficialArchive(file);
		expect(preview.projectCount).toBe(1);
		expect(preview.fileCount).toBe(4);
		const result = await importOfficialArchive(file, preview.archiveId, ["chat"]);
		expect(await fs.readFile(file)).toEqual(before);
		expect(await fs.readFile(result.archivePath)).toEqual(before);
		const manifest = JSON.parse(await fs.readFile(path.join(result.workspacePath, "manifest.json"), "utf8"));
		for (const member of manifest.members) expect(member.preservedPath).toMatch(/^data\/[a-f0-9]+\.data$/);
		const binary = manifest.members.find((member: { sourcePath: string }) => member.sourcePath === "assets/file.bin");
		expect(new Uint8Array(await fs.readFile(path.join(result.workspacePath, binary.preservedPath)))).toEqual(
			new Uint8Array([0, 1, 2, 255]),
		);
		expect(await fs.readFile(path.join(result.workspacePath, "projects/0/docs/0.txt"), "utf8")).toBe("reference document");
		expect(await Bun.file(path.join(result.workspacePath, "AGENTS.md")).exists()).toBe(false);
	});

	it("rejects TOCTOU changes and unknown selections before preservation", async () => {
		const file = await fixture([chat()]);
		const preview = await previewOfficialArchive(file);
		await expect(importOfficialArchive(file, preview.archiveId, ["missing"])).rejects.toThrow("not present");
		await fs.appendFile(file, " ");
		await expect(importOfficialArchive(file, preview.archiveId, ["chat"])).rejects.toThrow("changed after preview");
		expect(
			await Bun.file(path.join(root, "profile/imports/official", preview.archiveId, "workspace/manifest.json")).exists(),
		).toBe(false);
	});

	it("imports valid selections despite a cyclic graph and reuses durable successes on concurrent retries", async () => {
		const invalid = chat("cycle");
		invalid.mapping.root.parent = "right" as never;
		const file = await fixture([chat(), invalid]);
		const preview = await previewOfficialArchive(file);
		const first = await importOfficialArchive(file, preview.archiveId, ["chat", "cycle"]);
		expect(first.imported).toHaveLength(1);
		expect(first.failed[0].error).toContain("cycle");
		const content = await fs.readFile(first.imported[0].sessionPath);
		const retries = await Promise.all([
			importOfficialArchive(file, preview.archiveId, ["chat", "cycle"]),
			importOfficialArchive(file, preview.archiveId, ["chat"]),
		]);
		for (const retry of retries) {
			expect(retry.imported[0].reused).toBe(true);
			expect(retry.imported[0].sessionId).toBe(first.imported[0].sessionId);
		}
		expect(await fs.readFile(first.imported[0].sessionPath)).toEqual(content);
	});

	it("rejects missing/duplicate parents rather than silently dropping history", async () => {
		const parsed = parseOfficialConversations([chat()]);
		const conversation = parsed.conversations[0];
		conversation.nodes[0].parent = "missing";
		await expect(convertOfficialConversation(conversation, "chatgpt", root)).rejects.toThrow("Missing parent");
		conversation.nodes[0].parent = "user";
		conversation.nodes.push(conversation.nodes[0]);
		await expect(convertOfficialConversation(conversation, "chatgpt", root)).rejects.toThrow("duplicate");
	});

	it("rejects malformed archives and unsupported/mixed JSON", async () => {
		const file = path.join(root, "bad.zip");
		await fs.writeFile(file, "not a zip");
		await expect(previewOfficialArchive(file)).rejects.toThrow();
		await expect(previewOfficialArchive(await fixture([chat(), { uuid: "claude", chat_messages: [] }]))).rejects.toThrow(
			"mixed",
		);
	});
});
