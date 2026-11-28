import { isRecord } from "@oh-my-pi/pi-utils";
import type { SessionMessageEntry } from "./session-entries";
import { SessionManager } from "./session-manager";

type RecordValue = Record<string, unknown>;

export interface OfficialConversation {
	id: string;
	title: string;
	created: string;
	modified: string;
	firstMessage: string;
	currentNode?: string;
	nodes: Array<{ id: string; parent: string | null; message: RecordValue | null }>;
}

function timestamp(value: unknown, fallback: number, warnings: string[]): number {
	const result = typeof value === "number" ? value * 1000 : typeof value === "string" ? Date.parse(value) : NaN;
	if (Number.isFinite(result) && Math.abs(result) <= 8.64e15) return result;
	warnings.push("Missing or invalid timestamps use the conversation date (epoch when absent).");
	return fallback;
}

// Keep unfamiliar blocks verbatim as inert text, including code, artifacts, attachment metadata and extracted text.
function historyText(message: RecordValue, source: "claude" | "chatgpt"): string {
	const sections: string[] = [];
	if (typeof message.text === "string") sections.push(message.text);
	const content = message.content;
	if (source === "chatgpt" && isRecord(content) && Array.isArray(content.parts)) {
		for (const part of content.parts) sections.push(typeof part === "string" ? part : JSON.stringify(part));
		const { parts: _parts, ...other } = content;
		if (Object.keys(other).some(key => key !== "content_type") || content.content_type !== "text") {
			sections.push(JSON.stringify(other));
		}
	} else if (Array.isArray(content)) {
		for (const block of content) {
			if (
				isRecord(block) &&
				block.type === "text" &&
				typeof block.text === "string" &&
				Object.keys(block).every(key => key === "type" || key === "text")
			) {
				if (block.text !== message.text) sections.push(block.text);
			} else {
				sections.push(JSON.stringify(block));
			}
		}
	} else if (content !== undefined) {
		sections.push(typeof content === "string" ? content : JSON.stringify(content));
	}
	for (const key of ["attachments", "files"]) {
		if (message[key] !== undefined) sections.push(`[${key}]\n${JSON.stringify(message[key])}`);
	}
	return sections.join("\n\n");
}

export function parseOfficialConversations(data: unknown): {
	source: "claude" | "chatgpt";
	conversations: OfficialConversation[];
	warnings: string[];
} {
	if (!Array.isArray(data) || !data.length) throw new Error("Expected a non-empty official conversations array");
	const source = data.every(item => isRecord(item) && Array.isArray(item.chat_messages))
		? "claude"
		: data.every(item => isRecord(item) && isRecord(item.mapping))
			? "chatgpt"
			: undefined;
	if (!source) throw new Error("Unrecognized or mixed official conversation schema");
	const warnings: string[] = [];
	const ids = new Set<string>();
	const conversations = data.map((item: RecordValue) => {
		const id = source === "claude" ? item.uuid : item.id;
		if (typeof id !== "string" || !id || ids.has(id)) throw new Error("Missing or duplicate conversation ID");
		ids.add(id);
		const createdMs = timestamp(source === "claude" ? item.created_at : item.create_time, 0, warnings);
		const modifiedMs = timestamp(source === "claude" ? item.updated_at : item.update_time, createdMs, warnings);
		let nodes: OfficialConversation["nodes"];
		if (source === "claude") {
			const messages = item.chat_messages as unknown[];
			const hasParents = messages.some(message => isRecord(message) && Object.hasOwn(message, "parent_message_uuid"));
			if (!hasParents && messages.length) {
				warnings.push(`${id}: Parent links absent; original array order is retained as a linear history.`);
			}
			nodes = messages.map((message, index) => {
				if (!isRecord(message) || typeof message.uuid !== "string") throw new Error("Claude message is missing its UUID");
				const previous = messages[index - 1];
				return {
					id: message.uuid,
					parent:
						typeof message.parent_message_uuid === "string"
							? message.parent_message_uuid
							: hasParents
								? null
								: isRecord(previous) && typeof previous.uuid === "string"
									? previous.uuid
									: null,
					message,
				};
			});
		} else {
			nodes = Object.entries(item.mapping as RecordValue).map(([key, value]) => {
				if (!isRecord(value) || (value.message !== null && value.message !== undefined && !isRecord(value.message))) {
					throw new Error("Invalid ChatGPT mapping node");
				}
				if (value.id !== undefined && value.id !== key) {
					warnings.push(`${id}: Mapping key retained where node ID differs; raw IDs remain in preserved source.`);
				}
				return {
					id: key,
					parent: typeof value.parent === "string" ? value.parent : null,
					message: isRecord(value.message) ? value.message : null,
				};
			});
		}
		const first = nodes.find(
			node =>
				node.message &&
				(node.message.sender === "human" || (isRecord(node.message.author) && node.message.author.role === "user")),
		);
		return {
			id,
			title: typeof item.name === "string" ? item.name : typeof item.title === "string" ? item.title : id,
			created: new Date(createdMs).toISOString(),
			modified: new Date(modifiedMs).toISOString(),
			nodes,
			currentNode: typeof item.current_node === "string" ? item.current_node : undefined,
			firstMessage: first?.message ? historyText(first.message, source).replace(/\s+/g, " ").slice(0, 200) : "",
		};
	});
	return { source, conversations, warnings: [...new Set(warnings)] };
}

export async function convertOfficialConversation(
	conversation: OfficialConversation,
	source: "claude" | "chatgpt",
	cwd: string,
): Promise<{ manager: SessionManager; warnings: string[] }> {
	const manager = SessionManager.inMemory(cwd);
	const warnings: string[] = [];
	const byId = new Map<string, OfficialConversation["nodes"][number]>();
	for (const node of conversation.nodes) {
		if (!node.id || byId.has(node.id)) throw new Error("Missing or duplicate message/node ID");
		byId.set(node.id, node);
	}
	// Iterative topological traversal handles out-of-order nodes without recursion or quadratic parent scans.
	const children = new Map<string | null, string[]>();
	for (const node of conversation.nodes) {
		if (node.parent !== null && !byId.has(node.parent)) throw new Error(`Missing parent node: ${node.parent}`);
		const group = children.get(node.parent) ?? [];
		group.push(node.id);
		children.set(node.parent, group);
	}
	const queue = [...(children.get(null) ?? [])];
	const entryIds = new Map<string, string>();
	const nodeTimes = new Map<string, number>();
	for (let index = 0; index < queue.length; index++) {
		const node = byId.get(queue[index])!;
		const message = node.message;
		const time = message
			? timestamp(
					source === "claude" ? message.created_at : message.create_time,
					Date.parse(conversation.created),
					warnings,
				)
			: Date.parse(conversation.created);
		nodeTimes.set(node.id, time);
		const role = message
			? source === "claude"
				? message.sender
				: isRecord(message.author)
					? message.author.role
					: "unknown"
			: "structural";
		const text = message ? historyText(message, source) : "[Preserved conversation tree node]";
		const entryId = `official-${new Bun.CryptoHasher("sha256").update(node.id).digest("hex")}`;
		const parentId = node.parent === null ? null : entryIds.get(node.parent)!;
		const entry: SessionMessageEntry = {
			type: "message",
			id: entryId,
			parentId,
			timestamp: new Date(time).toISOString(),
			message:
				role === "human" || role === "user"
					? { role: "user", content: text, timestamp: time }
					: role === "assistant"
						? {
								role: "assistant",
								content: [{ type: "text", text }],
								api: source === "claude" ? "anthropic-messages" : "openai-responses",
								provider: source === "claude" ? "anthropic" : "openai",
								model: "unknown",
								usage: {
									input: 0,
									output: 0,
									cacheRead: 0,
									cacheWrite: 0,
									totalTokens: 0,
									cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
								},
								stopReason: "stop",
								timestamp: time,
							}
						: {
								role: "custom",
								customType: "official_history",
								content: `[Original role: ${String(role)}]\n${text}`,
								display: message !== null,
								excludeFromContext: true,
								details: { originalRole: role, sourceNodeId: node.id },
								timestamp: time,
							},
		};
		manager.ingestReplicatedEntry(entry);
		entryIds.set(node.id, entryId);
		for (const child of children.get(node.id) ?? []) queue.push(child);
	}
	if (queue.length !== conversation.nodes.length) throw new Error("Conversation parent graph contains a cycle");
	let active = conversation.currentNode;
	if (!active || !entryIds.has(active)) {
		active = conversation.nodes
			.filter(node => !children.has(node.id))
			.sort((a, b) => nodeTimes.get(b.id)! - nodeTimes.get(a.id)! || a.id.localeCompare(b.id))[0]?.id;
		warnings.push("Active branch absent or invalid; selected deterministic latest leaf while retaining all branches.");
	}
	if (active) manager.branch(entryIds.get(active)!);
	await manager.setSessionName(conversation.title, "user");
	// Entry navigation itself is in-memory; a persisted custom breadcrumb anchors the selected leaf on reload.
	manager.appendCustomEntry("official_conversation_metadata", {
		source,
		sourceId: conversation.id,
		currentNode: conversation.currentNode,
		selectedNode: active,
		created: conversation.created,
		modified: conversation.modified,
		warnings,
	});
	return { manager, warnings: [...new Set(warnings)] };
}
