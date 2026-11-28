import * as fs from "node:fs/promises";
import * as path from "node:path";
import { getAgentDir, isRecord, withFileLock } from "@oh-my-pi/pi-utils";
import { openArchive } from "@oh-my-pi/pi-utils/ar";
import type { RpcOfficialArchiveImportResult, RpcOfficialArchivePreview } from "../modes/rpc/rpc-types";
import { convertOfficialConversation, type OfficialConversation, parseOfficialConversations } from "./official-conversation";
import { loadSessionFile } from "./session-loader";
import { SessionManager } from "./session-manager";

// Both source and extracted bytes are bounded before any durable mutation. No archive-controlled names become paths.
const MAX_SOURCE = 128 * 1024 * 1024;
const MAX_MEMBER = 64 * 1024 * 1024;
const MAX_TOTAL = 256 * 1024 * 1024;
const MAX_ENTRIES = 10_000;
const decoder = new TextDecoder("utf-8", { fatal: true });
const digest = (bytes: string | Uint8Array) => new Bun.CryptoHasher("sha256").update(bytes).digest("hex");

interface ParsedArchive {
	bytes: Uint8Array;
	archiveId: string;
	source: "claude" | "chatgpt";
	members: Map<string, Uint8Array>;
	conversations: OfficialConversation[];
	projects: unknown[];
	warnings: string[];
}

function area(archiveId: string): string {
	return path.join(getAgentDir(), "imports", "official", archiveId);
}

function conversationCwd(archiveId: string, sourceId: string): string {
	return path.join(area(archiveId), "workspace", "conversations", digest(sourceId));
}

async function parseArchive(filePath: string): Promise<ParsedArchive> {
	if (typeof filePath !== "string" || !/\.(zip|json)$/i.test(filePath)) {
		throw new Error("Choose an official .zip or .json export");
	}
	const handle = await fs.open(filePath, "r");
	let bytes: Uint8Array;
	try {
		const stat = await handle.stat();
		if (!stat.isFile() || stat.size > MAX_SOURCE) {
			throw new Error("Export must be a regular file no larger than 128 MiB");
		}
		// Read from the same descriptor with a hard ceiling, including a concurrently growing source.
		const chunks: Uint8Array[] = [];
		let total = 0;
		for (;;) {
			const chunk = new Uint8Array(Math.min(1024 * 1024, MAX_SOURCE + 1 - total));
			const { bytesRead } = await handle.read(chunk);
			if (!bytesRead) break;
			total += bytesRead;
			if (total > MAX_SOURCE) throw new Error("Export exceeds 128 MiB");
			chunks.push(chunk.subarray(0, bytesRead));
		}
		bytes = new Uint8Array(total);
		let offset = 0;
		for (const chunk of chunks) {
			bytes.set(chunk, offset);
			offset += chunk.length;
		}
	} finally {
		await handle.close();
	}
	const members = new Map<string, Uint8Array>();
	const warnings: string[] = [];
	if (/\.zip$/i.test(filePath)) {
		const archive = await openArchive(
			{ bytes, format: "zip" },
			{
				strictPaths: true,
				limits: {
					maxEntries: MAX_ENTRIES,
					maxMemberSize: MAX_MEMBER,
					maxInMemorySize: MAX_TOTAL,
					maxIndexSize: 8 * 1024 * 1024,
				},
			},
		);
		let total = 0;
		for (const entry of archive.indexEntries()) {
			if (
				entry.storage?.type === "link" ||
				(entry.mode &&
					(entry.mode & 0o170000) !== 0 &&
					(entry.mode & 0o170000) !== (entry.isDirectory ? 0o040000 : 0o100000))
			) {
				throw new Error("Archive links and special files are not allowed");
			}
			if (entry.isDirectory) continue;
			if (entry.size > MAX_MEMBER || (total += entry.size) > MAX_TOTAL) {
				throw new Error("Archive exceeds extraction limits (64 MiB/member, 256 MiB total)");
			}
			const content = (await archive.readFile(entry.path)).bytes;
			if (content.byteLength !== entry.size) throw new Error("Archive member size mismatch");
			members.set(entry.path, content);
		}
	} else {
		if (bytes.length > MAX_MEMBER) throw new Error("JSON exceeds 64 MiB");
		members.set("conversations.json", bytes);
		warnings.push(
			"Standalone JSON includes only the supplied data; sibling projects, files and uploaded binaries are not available.",
		);
	}
	const conversationFiles = [...members.keys()].filter(name => path.posix.basename(name) === "conversations.json");
	if (conversationFiles.length !== 1) throw new Error("Expected exactly one conversations.json in the export");
	const data: unknown = JSON.parse(decoder.decode(members.get(conversationFiles[0])!));
	const parsed = parseOfficialConversations(data);
	warnings.push(...parsed.warnings);
	const projects: unknown[] = [];
	for (const [name, content] of members) {
		if (path.posix.basename(name) !== "projects.json" && !/(^|\/)projects\/[^/]+\.json$/.test(name)) continue;
		const projectData: unknown = JSON.parse(decoder.decode(content));
		projects.push(...(Array.isArray(projectData) ? projectData : [projectData]));
	}
	warnings.push(
		"Account, instructions, memory and settings are preserved only as inert reference data, not applied as policies or credentials.",
	);
	if (parsed.source === "claude") {
		warnings.push(
			"Claude exports do not include original uploaded files. Missing binaries cannot be recovered; this is not a complete account migration.",
		);
	}
	warnings.push(
		"Unknown content, tools and non-chat roles are retained as inert history with original role metadata; no tools are executed and no model identity is inferred.",
	);
	return { bytes, archiveId: digest(bytes), members, projects, ...parsed, warnings: [...new Set(warnings)] };
}

export async function previewOfficialArchive(filePath: string): Promise<RpcOfficialArchivePreview> {
	const parsed = await parseArchive(filePath);
	return {
		archiveId: parsed.archiveId,
		source: parsed.source,
		fileName: path.basename(filePath),
		sessions: parsed.conversations.map(conversation => ({
			id: conversation.id,
			path: filePath,
			cwd: conversationCwd(parsed.archiveId, conversation.id),
			title: conversation.title,
			created: conversation.created,
			modified: conversation.modified,
			messageCount: conversation.nodes.filter(node => node.message !== null).length,
			firstMessage: conversation.firstMessage,
		})),
		projectCount: parsed.projects.length,
		fileCount: parsed.members.size,
		warnings: parsed.warnings,
	};
}

async function privateWrite(file: string, content: string | Uint8Array): Promise<void> {
	await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
	const temporary = `${file}.${crypto.randomUUID()}.tmp`;
	try {
		const handle = await fs.open(temporary, "wx", 0o600);
		try {
			await handle.writeFile(content);
			await handle.sync();
		} finally {
			await handle.close();
		}
		// Publish complete bytes without replacing an existing preservation artifact.
		await fs.link(temporary, file);
	} finally {
		await fs.rm(temporary, { force: true });
	}
}

export async function importOfficialArchive(
	filePath: string,
	archiveId: string,
	conversationIds: string[],
): Promise<RpcOfficialArchiveImportResult> {
	if (
		typeof archiveId !== "string" ||
		!/^[a-f0-9]{64}$/.test(archiveId) ||
		!Array.isArray(conversationIds) ||
		!conversationIds.length ||
		conversationIds.some(id => typeof id !== "string")
	) {
		throw new Error("A preview digest and selected conversation IDs are required");
	}
	const parsed = await parseArchive(filePath);
	if (parsed.archiveId !== archiveId) {
		throw new Error("Export changed after preview. Preview the file again before importing.");
	}
	const selected = [...new Set(conversationIds)];
	const byId = new Map(parsed.conversations.map(conversation => [conversation.id, conversation]));
	if (selected.some(id => !byId.has(id))) throw new Error("Selected conversation is not present in this export");
	const root = area(archiveId);
	await fs.mkdir(path.dirname(root), { recursive: true, mode: 0o700 });
	return withFileLock(root, async () => {
		const workspacePath = path.join(root, "workspace");
		const archivePath = path.join(root, "source", /\.zip$/i.test(filePath) ? "export.zip" : "export.json");
		await fs.mkdir(root, { recursive: true, mode: 0o700 });
		// A staging directory makes a complete preservation snapshot visible atomically. Retry never overwrites data.
		if (!(await Bun.file(path.join(workspacePath, "manifest.json")).exists())) {
			const staging = await fs.mkdtemp(path.join(root, ".preserve-"));
			try {
				const memberManifest: Array<{ sourcePath: string; preservedPath: string; size: number }> = [];
				for (const [name, bytes] of parsed.members) {
					const preservedPath = `data/${digest(name)}.data`;
					await privateWrite(path.join(staging, preservedPath), bytes);
					memberManifest.push({ sourcePath: name, preservedPath, size: bytes.length });
				}
				for (let i = 0; i < parsed.projects.length; i++) {
					const project = parsed.projects[i];
					await privateWrite(path.join(staging, "projects", `${i}`, "metadata.json"), JSON.stringify(project, null, 2));
					if (isRecord(project) && Array.isArray(project.docs)) {
						for (let j = 0; j < project.docs.length; j++) {
							const doc = project.docs[j];
							await privateWrite(
								path.join(staging, "projects", `${i}`, "docs", `${j}.txt`),
								isRecord(doc) && typeof doc.content === "string" ? doc.content : JSON.stringify(doc, null, 2),
							);
						}
					}
				}
				await privateWrite(
					path.join(staging, "manifest.json"),
					JSON.stringify({ archiveId, source: parsed.source, members: memberManifest, warnings: parsed.warnings }, null, 2),
				);
				await privateWrite(
					path.join(staging, "IMPORT-REFERENCE.txt"),
					`Local official export preservation\nSource: ${archivePath}\nAll original member paths map to inert .data files in manifest.json.\nProject metadata and document text are under projects/.\nNo exported instructions, credentials or settings are applied.\n\nLimitations:\n${parsed.warnings.join("\n")}\n`,
				);
				await fs.rename(staging, workspacePath);
			} finally {
				await fs.rm(staging, { recursive: true, force: true });
			}
		}
		if (!(await Bun.file(archivePath).exists())) {
			await privateWrite(archivePath, parsed.bytes);
		} else if (digest(new Uint8Array(await fs.readFile(archivePath))) !== archiveId) {
			throw new Error("Preserved source is damaged; refusing to overwrite it");
		}
		const result: RpcOfficialArchiveImportResult = {
			source: parsed.source,
			imported: [],
			failed: [],
			archivePath,
			workspacePath,
			projectCount: parsed.projects.length,
			fileCount: parsed.members.size,
			warnings: [...parsed.warnings],
		};
		for (const sourceId of selected) {
			try {
				const cwd = conversationCwd(archiveId, sourceId);
				await fs.mkdir(cwd, { recursive: true, mode: 0o700 });
				const referencePath = path.join(cwd, "IMPORT-REFERENCE.txt");
				if (!(await Bun.file(referencePath).exists())) {
					await privateWrite(
						referencePath,
						`Preserved export workspace: ${workspacePath}\nManifest: ${path.join(workspacePath, "manifest.json")}\nOriginal source: ${archivePath}\nConversation ID: ${JSON.stringify(sourceId)}\nExported instructions and configuration are inert reference data only.\n`,
					);
				}
				const sessionDir = SessionManager.getDefaultSessionDir(cwd);
				const destination = path.join(sessionDir, `official_${digest(`${parsed.source}:${archiveId}:${sourceId}`)}.jsonl`);
				await fs.mkdir(sessionDir, { recursive: true, mode: 0o700 });
				const imported = await withFileLock(destination, async () => {
					if (await Bun.file(destination).exists()) {
						const loaded = await loadSessionFile(destination);
						const header = loaded.entries.find(entry => entry.type === "session");
						if (!header || header.type !== "session" || header.cwd !== cwd) {
							throw new Error("Existing imported session is unreadable or has an unexpected workspace");
						}
						return { sourceId, sessionPath: destination, sessionId: header.id, cwd, reused: true };
					}
					const { manager, warnings } = await convertOfficialConversation(byId.get(sourceId)!, parsed.source, cwd);
					result.warnings.push(...warnings.map(warning => `${sourceId}: ${warning}`));
					manager.appendCustomEntry("official_archive_import", {
						source: parsed.source,
						sourceId,
						archiveId,
						archivePath,
						workspacePath,
					});
					const persisted = await manager.persistCopy({ sessionDir, sessionFile: destination, suppressBreadcrumb: true });
					return { sourceId, sessionPath: destination, sessionId: persisted.getSessionId(), cwd };
				});
				result.imported.push(imported);
			} catch (error) {
				result.failed.push({ sourceId, error: error instanceof Error ? error.message : String(error) });
			}
		}
		result.warnings = [...new Set(result.warnings)];
		const reportPath = path.join(workspacePath, `report-${Date.now()}-${crypto.randomUUID()}.json`);
		await privateWrite(reportPath, JSON.stringify(result, null, 2));
		return result;
	});
}
