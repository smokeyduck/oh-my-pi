import * as fs from "node:fs/promises";
import { isEnoent, logger } from "@oh-my-pi/pi-utils";
import { type AgentRef, AgentRegistry, MAIN_AGENT_ID } from "../../registry/agent-registry";
import { isSessionTreeRef } from "../../registry/persisted-agents";
import type { AgentSessionHandle } from "../../session/agent-session-handle";
import type { FileEntry, SessionMessageEntry } from "../../session/session-entries";
import { parseSessionEntries } from "../../session/session-loader";
import { jobFrameResult, jobResultOf } from "../../session/transcript/tool-execution";
import { type AgentProgress } from "../../task/task-details";
import {
	type SubagentEventPayload,
	type SubagentLifecyclePayload,
	type SubagentProgressPayload,
	TASK_SUBAGENT_EVENT_CHANNEL,
	TASK_SUBAGENT_LIFECYCLE_CHANNEL,
	TASK_SUBAGENT_PROGRESS_CHANNEL,
} from "../../task";
import { type SubagentRoutingPayload, TASK_SUBAGENT_ROUTING_CHANNEL } from "../../task/session-observer-registry";
import type { EventBus } from "../../utils/event-bus";
import type {
	RpcSubagentEventFrame,
	RpcSubagentFrame,
	RpcSubagentMessagesResult,
	RpcSubagentSnapshot,
	RpcSubagentSubscriptionLevel,
} from "./rpc-types";
import { readPersistedSubagents } from "./rpc-subagent-restore";

export interface RpcSubagentTranscriptSelector {
	subagentId?: string;
	sessionFile?: string;
	fromByte?: number;
}

type RpcSubagentOutput = (frame: RpcSubagentFrame) => void;

const MAX_RETAINED_TRANSCRIPT_REFERENCES = 256;
const MAX_RETAINED_TERMINAL_SUBAGENTS = 256;
export const RPC_ROSTER_ONLY_PREFIX = "roster-only:";

/**
 * Snapshot statuses a bare AgentRegistry ref must never overwrite: finished
 * agents stay registered as `idle` refs (agent-registry.ts retention model),
 * and letting such a ref replace the terminal snapshot resurrects the card as
 * live — blank label (task/assignment lived on the deleted snapshot), elapsed
 * restarting from first-seen, durationMs lost with the progress payload.
 * Resumable ref statuses (parked/aborted — the revive path) still win.
 */
const TERMINAL_SNAPSHOT_STATUSES: Record<string, true> = { completed: true, failed: true };
const RESUMABLE_REF_STATUSES: Record<string, true> = { parked: true, aborted: true };

/** A helper tree owned by a different transcript, not a controllable worker of this RPC session. */
export function isRpcDetachedAgent(ref: AgentRef, rootSessionFile: string | undefined): boolean {
	if (ref.history?.rootSessionId === undefined) return false;
	if (ref.kind === "main") return true;
	if (rootSessionFile && ref.sessionFile && !isSessionTreeRef(ref, rootSessionFile)) return true;
	let parentId = ref.parentId;
	if (!parentId || parentId === MAIN_AGENT_ID) return false;
	const registry = AgentRegistry.global();
	const seen = new Set<string>();
	while (parentId && parentId !== MAIN_AGENT_ID && !seen.has(parentId)) {
		seen.add(parentId);
		const parent = registry.get(parentId);
		// An in-tree transcript can still prove ownership after its parent was released.
		if (!parent) return !rootSessionFile || !ref.sessionFile;
		if (parent.kind === "main") return parent.history?.rootSessionId !== undefined;
		parentId = parent.parentId;
	}
	return false;
}

function isSessionMessageEntry(entry: FileEntry): entry is SessionMessageEntry {
	return entry.type === "message";
}

function statusFromLifecycle(status: SubagentLifecyclePayload["status"]): AgentProgress["status"] {
	return status === "started" ? "running" : status;
}

function isTerminalLifecycleStatus(status: SubagentLifecyclePayload["status"]): boolean {
	return status !== "started";
}

function hasSameOwner(
	payload: Pick<SubagentLifecyclePayload | SubagentProgressPayload, "parentToolCallId" | "sessionFile">,
	snapshot: RpcSubagentSnapshot,
): boolean {
	if (payload.parentToolCallId !== undefined && snapshot.parentToolCallId !== undefined) {
		return payload.parentToolCallId === snapshot.parentToolCallId;
	}
	if (payload.sessionFile !== undefined && snapshot.sessionFile !== undefined) {
		return payload.sessionFile === snapshot.sessionFile;
	}
	return true;
}

function addPruned(set: Set<string>, value: string, maxSize: number): void {
	set.delete(value);
	set.add(value);
	while (set.size > maxSize) {
		const oldest = set.keys().next();
		if (oldest.done) break;
		set.delete(oldest.value);
	}
}

export async function readRpcSubagentTranscript(sessionFile: string, fromByte = 0): Promise<RpcSubagentMessagesResult> {
	let startByte = Number.isFinite(fromByte) ? Math.max(0, Math.trunc(fromByte)) : 0;
	const file = Bun.file(sessionFile);
	let size: number;
	try {
		({ size } = await fs.stat(sessionFile));
	} catch (err) {
		if (!isEnoent(err)) throw err;
		return {
			sessionFile,
			fromByte: startByte,
			nextByte: startByte,
			reset: false,
			entries: [],
			messages: [],
		};
	}
	let reset = false;
	if (startByte > size) {
		startByte = 0;
		reset = true;
	}

	const text = startByte >= size ? "" : await file.slice(startByte).text();
	const lastNewline = text.lastIndexOf("\n");
	const completeText = lastNewline >= 0 ? text.slice(0, lastNewline + 1) : "";
	const entries = completeText.length > 0 ? parseSessionEntries(completeText) : [];
	const nextByte = startByte + Buffer.byteLength(completeText, "utf8");
	const messages = entries.filter(isSessionMessageEntry).map(entry => entry.message);
	for (const entry of entries) {
		const job = jobResultOf(entry);
		if (!job) continue;
		const { result } = jobFrameResult(job.result);
		const index = messages.findIndex(
			message => message.role === "toolResult" && message.toolCallId === job.toolCallId,
		);
		const previous = index < 0 ? undefined : messages[index];
		const message = {
			...previous,
			role: "toolResult" as const,
			toolCallId: job.toolCallId,
			toolName: job.toolName,
			...result,
			content: result.content as Extract<SessionMessageEntry["message"], { role: "toolResult" }>["content"],
			timestamp: Date.parse(entry.timestamp),
		};
		if (index < 0) messages.push(message as SessionMessageEntry["message"]);
		else messages[index] = message as SessionMessageEntry["message"];
	}

	return {
		sessionFile,
		fromByte: startByte,
		nextByte,
		reset,
		entries,
		messages,
	};
}

export class RpcSubagentRegistry {
	#subagents = new Map<string, RpcSubagentSnapshot>();
	#routingAttempts = new Map<string, string>();
	/**
	 * Finished agents, newest-last (LRU). Terminal lifecycle used to DELETE the
	 * row, so the getSubagents AgentRegistry merge re-discovered the id from a
	 * bare ref (idle, no task/assignment/progress) and the GUI showed fresh
	 * blank cards with restarted elapsed timers. Kept until evicted or revived.
	 */
	#terminalSubagents = new Map<string, RpcSubagentSnapshot>();
	#transcriptSessionFilesBySubagentId = new Map<string, string>();
	#staleSubagentIds = new Set<string>();
	#unsubscribers: Array<() => void> = [];
	#eventUnsubscribe: (() => void) | undefined;
	#observabilityBus: EventBus | undefined;
	#output: RpcSubagentOutput;
	#subscriptionLevel: RpcSubagentSubscriptionLevel = "off";
	#sessionFile: () => string | undefined;
	#sessionId: () => string | undefined;
	/** The session file whose saved agents were read back, and that read. */
	#restored: { sessionFile: string; done: Promise<void> } | undefined;

	constructor(
		observabilityBus: EventBus,
		output: RpcSubagentOutput,
		sessionFile: () => string | undefined = () => undefined,
		sessionId: () => string | undefined = () => undefined,
	) {
		this.#observabilityBus = observabilityBus;
		this.#output = output;
		this.#sessionFile = sessionFile;
		this.#sessionId = sessionId;
		this.#unsubscribers.push(
			observabilityBus.on(TASK_SUBAGENT_LIFECYCLE_CHANNEL, data => {
				this.handleLifecycle(data as SubagentLifecyclePayload);
			}),
			observabilityBus.on(TASK_SUBAGENT_PROGRESS_CHANNEL, data => {
				this.handleProgress(data as SubagentProgressPayload);
			}),
			observabilityBus.on(TASK_SUBAGENT_ROUTING_CHANNEL, data => {
				this.#handleRoutingProgress(data as SubagentRoutingPayload);
			}),
		);
	}

	dispose(): void {
		this.#eventUnsubscribe?.();
		this.#eventUnsubscribe = undefined;
		for (const unsubscribe of this.#unsubscribers) unsubscribe();
		this.#unsubscribers = [];
		this.#observabilityBus = undefined;
		this.#subagents.clear();
		this.#routingAttempts.clear();
		this.#terminalSubagents.clear();
		this.#transcriptSessionFilesBySubagentId.clear();
		this.#staleSubagentIds.clear();
		this.#restored = undefined;
	}

	clear(): void {
		for (const subagentId of this.#subagents.keys()) {
			addPruned(this.#staleSubagentIds, subagentId, MAX_RETAINED_TRANSCRIPT_REFERENCES);
		}
		for (const subagentId of this.#terminalSubagents.keys()) {
			addPruned(this.#staleSubagentIds, subagentId, MAX_RETAINED_TRANSCRIPT_REFERENCES);
		}
		for (const subagentId of this.#transcriptSessionFilesBySubagentId.keys()) {
			addPruned(this.#staleSubagentIds, subagentId, MAX_RETAINED_TRANSCRIPT_REFERENCES);
		}
		// Registry-only rows (parked/advisor refs restored independently of task
		// frames) belong to the old session too. Mark them stale before clearing,
		// otherwise getSubagents() immediately merges them back into the new one.
		for (const ref of AgentRegistry.global().list()) {
			if (ref.id !== MAIN_AGENT_ID && ref.kind !== "main") {
				addPruned(this.#staleSubagentIds, ref.id, MAX_RETAINED_TRANSCRIPT_REFERENCES);
			}
		}
		this.#subagents.clear();
		this.#routingAttempts.clear();
		this.#terminalSubagents.clear();
		this.#transcriptSessionFilesBySubagentId.clear();
		this.#restored = undefined;
	}

	/**
	 * Read the current session's finished subagents back from its transcripts,
	 * once per session file, so a session opened in this process lists the
	 * agents an earlier process ran and can read their transcripts. Rows this
	 * process already reports win: they are newer.
	 */
	restorePersisted(): Promise<void> {
		const sessionFile = this.#sessionFile();
		if (!sessionFile) return Promise.resolve();
		if (this.#restored?.sessionFile === sessionFile) return this.#restored.done;
		const restored = {
			sessionFile,
			done: readPersistedSubagents(sessionFile, MAX_RETAINED_TERMINAL_SUBAGENTS).then(
				rows => {
					if (this.#restored !== restored) return;
					for (const row of rows) {
						if (this.#subagents.has(row.id) || this.#terminalSubagents.has(row.id)) continue;
						// Ids this session reuses from the one before are its own again.
						this.#staleSubagentIds.delete(row.id);
						this.#terminalSubagents.set(row.id, row);
						this.#rememberTranscriptSession(row.id, row.sessionFile);
					}
				},
				error => {
					logger.warn("Reading saved subagents failed", { sessionFile, error: String(error) });
				},
			),
		};
		this.#restored = restored;
		return restored.done;
	}

	setSubscriptionLevel(level: RpcSubagentSubscriptionLevel): void {
		const observabilityBus = this.#observabilityBus;
		if (level === "events" && !this.#eventUnsubscribe && observabilityBus) {
			this.#eventUnsubscribe = observabilityBus.on(TASK_SUBAGENT_EVENT_CHANNEL, data => {
				this.handleEvent(data as SubagentEventPayload);
			});
		} else if (level !== "events" && this.#eventUnsubscribe) {
			this.#eventUnsubscribe();
			this.#eventUnsubscribe = undefined;
		}
		this.#subscriptionLevel = level;
	}

	getSubscriptionLevel(): RpcSubagentSubscriptionLevel {
		return this.#subscriptionLevel;
	}

	/**
	 * The unfinished row this session's own task lifecycle reported for `subagentId`.
	 * Unlike {@link getSubagents}, never a registry-merged or retained terminal row,
	 * so it can prove the subagent belongs to this session.
	 */
	getReportedSubagent(subagentId: string): RpcSubagentSnapshot | undefined {
		return this.#routingAttempts.has(subagentId) ? undefined : this.#subagents.get(subagentId);
	}

	getSubagents(): RpcSubagentSnapshot[] {
		// Terminal rows seed the roster so finished agents keep their last-known
		// task/assignment/progress; live rows then win outright (revival race).
		const snapshots = new Map(this.#terminalSubagents);
		for (const [id, snapshot] of this.#subagents) snapshots.set(id, snapshot);
		let fallbackIndex = 1;
		for (const snapshot of snapshots.values()) fallbackIndex = Math.max(fallbackIndex, snapshot.index + 1);

		// The task event bus only retains currently executing task rows. The TUI
		// Hub is registry-backed, so merge idle, parked, aborted, and advisor
		// refs here as well; otherwise revive and read-only advisor transcripts
		// are impossible to discover from a GUI attachment.
		const agentRegistry = AgentRegistry.global();
		const rootSessionId = this.#sessionId();
		const rootSessionFile = this.#sessionFile();
		for (const ref of agentRegistry.list()) {
			if (ref.id === MAIN_AGENT_ID) continue;
			const recordRoot = ref.history?.rootSessionId;
			if (isRpcDetachedAgent(ref, rootSessionFile)) {
				if (rootSessionId === undefined || recordRoot !== rootSessionId) continue;
				// Display only: the synthetic ID and no transcript path keep these
				// entries distinct from workers owned by this RPC session.
				const id = `${RPC_ROSTER_ONLY_PREFIX}${ref.id}`;
				const parent = ref.parentId === undefined ? undefined : agentRegistry.get(ref.parentId);
				snapshots.set(id, {
					id,
					index: fallbackIndex++,
					agent: ref.history?.agent ?? ref.displayName,
					status: ref.status,
					live: ref.status === "running" ? agentRegistry.isRunning(ref) : undefined,
					lastUpdate: ref.lastActivity,
					spawnedAt: ref.createdAt,
					parentSubagentId:
						parent?.history?.rootSessionId === rootSessionId && isRpcDetachedAgent(parent, rootSessionFile)
							? `${RPC_ROSTER_ONLY_PREFIX}${parent.id}`
							: undefined,
					rosterOnly: true,
				});
				continue;
			}
			if (ref.kind === "main" || (!rootSessionFile && recordRoot !== undefined && recordRoot !== rootSessionId)) {
				continue;
			}
			if (this.#routingAttempts.has(ref.id)) continue;
			// Session changes clear the RPC roster but deliberately keep process-
			// global refs alive for lifecycle cleanup/history. Do not merge those
			// old-session refs back into the freshly cleared roster. A genuine new
			// lifecycle start removes the id from this set in handleLifecycle().
			if (this.#staleSubagentIds.has(ref.id)) continue;
			const existing = snapshots.get(ref.id);
			// A bare ref must never resurrect a finished agent as live — see
			// TERMINAL_SNAPSHOT_STATUSES. The terminal snapshot stays authoritative.
			if (existing && TERMINAL_SNAPSHOT_STATUSES[existing.status] && !RESUMABLE_REF_STATUSES[ref.status]) {
				continue;
			}
			snapshots.set(ref.id, {
				id: ref.id,
				index: existing?.index ?? fallbackIndex++,
				agent: ref.history?.agent ?? existing?.agent ?? ref.displayName,
				agentSource: existing?.agentSource,
				description: existing?.description,
				status: ref.status,
				live: ref.status === "running" ? agentRegistry.isRunning(ref) : undefined,
				task: existing?.task ?? ref.activity,
				assignment: existing?.assignment,
				sessionFile: ref.sessionFile ?? existing?.sessionFile,
				lastUpdate: ref.lastActivity,
				spawnedAt: existing?.spawnedAt ?? ref.createdAt,
				progress: existing?.progress,
				parentToolCallId: existing?.parentToolCallId,
				parentSubagentId:
					ref.parentId && ref.parentId !== MAIN_AGENT_ID ? ref.parentId : existing?.parentSubagentId,
				kind: ref.kind,
			});
		}
		// Spawn order: `index` is only an agent's place within its own task call.
		return [...snapshots.values()].sort(
			(a, b) => (a.spawnedAt ?? 0) - (b.spawnedAt ?? 0) || a.index - b.index || a.id.localeCompare(b.id),
		);
	}

	#rememberTranscriptSession(subagentId: string, sessionFile: string | undefined): void {
		if (!sessionFile) return;
		this.#transcriptSessionFilesBySubagentId.delete(subagentId);
		this.#transcriptSessionFilesBySubagentId.set(subagentId, sessionFile);
		while (this.#transcriptSessionFilesBySubagentId.size > MAX_RETAINED_TRANSCRIPT_REFERENCES) {
			const oldest = this.#transcriptSessionFilesBySubagentId.keys().next();
			if (oldest.done) break;
			this.#transcriptSessionFilesBySubagentId.delete(oldest.value);
		}
	}

	#hasTranscriptSessionFile(sessionFile: string): boolean {
		for (const snapshot of this.#subagents.values()) {
			if (snapshot.sessionFile === sessionFile) return true;
		}
		for (const transcriptSessionFile of this.#transcriptSessionFilesBySubagentId.values()) {
			if (transcriptSessionFile === sessionFile) return true;
		}
		return false;
	}

	#rememberTerminal(snapshot: RpcSubagentSnapshot): void {
		this.#subagents.delete(snapshot.id);
		this.#terminalSubagents.delete(snapshot.id);
		this.#terminalSubagents.set(snapshot.id, snapshot);
		while (this.#terminalSubagents.size > MAX_RETAINED_TERMINAL_SUBAGENTS) {
			const oldest = this.#terminalSubagents.keys().next();
			if (oldest.done) break;
			this.#terminalSubagents.delete(oldest.value);
		}
	}

	handleLifecycle(payload: SubagentLifecyclePayload): void {
		const existing = this.#subagents.get(payload.id);
		if (existing && !hasSameOwner(payload, existing)) return;
		if (this.#routingAttempts.has(payload.id)) {
			// Only a real start from the same tool/parent can promote a preflight row.
			if (
				payload.status !== "started" ||
				payload.parentToolCallId !== existing?.parentToolCallId ||
				payload.parentSubagentId !== existing?.parentSubagentId ||
				payload.index !== existing?.index
			) {
				return;
			}
			this.#routingAttempts.delete(payload.id);
		}
		if (!existing && payload.status !== "started") return;
		const spawnedAt = existing?.spawnedAt ?? this.#terminalSubagents.get(payload.id)?.spawnedAt ?? Date.now();
		if (payload.status === "started") {
			this.#staleSubagentIds.delete(payload.id);
			// Revival: the live row (set below) replaces the finished one outright.
			this.#terminalSubagents.delete(payload.id);
		}
		const sessionFile = payload.sessionFile ?? existing?.sessionFile;
		const snapshot: RpcSubagentSnapshot = {
			id: payload.id,
			index: payload.index,
			agent: payload.agent,
			agentSource: payload.agentSource,
			description: payload.description ?? existing?.description,
			status: statusFromLifecycle(payload.status),
			task: existing?.task,
			assignment: existing?.assignment,
			sessionFile,
			parentToolCallId: payload.parentToolCallId ?? existing?.parentToolCallId,
			parentSubagentId: payload.parentSubagentId ?? existing?.parentSubagentId,
			lastUpdate: Date.now(),
			spawnedAt,
			progress: existing?.progress,
		};
		this.#rememberTranscriptSession(payload.id, sessionFile);
		if (isTerminalLifecycleStatus(payload.status)) {
			this.#rememberTerminal(snapshot);
		} else {
			this.#subagents.set(payload.id, snapshot);
		}
		if (this.#subscriptionLevel !== "off") {
			this.#output({ type: "subagent_lifecycle", payload });
		}
	}

	#handleRoutingProgress({ rootSessionId, attemptId, progress: payload }: SubagentRoutingPayload): void {
		const { progress, parentToolCallId } = payload;
		if (rootSessionId !== this.#sessionId() || !parentToolCallId || payload.sessionFile !== undefined) return;
		const existing = this.#subagents.get(progress.id);
		if (progress.status === "pending" && progress.modelRouting?.status === "selecting") {
			if (existing || this.#terminalSubagents.has(progress.id)) return;
			this.#routingAttempts.set(progress.id, attemptId);
		} else {
			if (
				!existing ||
				this.#routingAttempts.get(progress.id) !== attemptId ||
				parentToolCallId !== existing.parentToolCallId ||
				payload.parentSubagentId !== existing.parentSubagentId ||
				payload.index !== existing.index
			) {
				return;
			}
			const route = progress.modelRouting?.status;
			if (!route || route === "selecting" || progress.status === "running") return;
			if (progress.status === "pending" && route !== "kept") return;
		}
		const snapshot = this.#progressSnapshot(payload, existing);
		if (progress.status === "pending") {
			this.#subagents.set(progress.id, snapshot);
		} else {
			this.#routingAttempts.delete(progress.id);
			this.#rememberTerminal(snapshot);
		}
		if (this.#subscriptionLevel !== "off") this.#output({ type: "subagent_progress", payload });
	}

	handleProgress(payload: SubagentProgressPayload): void {
		const progress = payload.progress;
		if (this.#staleSubagentIds.has(progress.id)) return;
		if (this.#routingAttempts.has(progress.id)) return;
		const existing = this.#subagents.get(progress.id);
		if (!existing) return;
		if (!hasSameOwner(payload, existing)) return;
		const snapshot = this.#progressSnapshot(payload, existing);
		this.#rememberTranscriptSession(progress.id, snapshot.sessionFile);
		this.#subagents.set(progress.id, snapshot);
		if (this.#subscriptionLevel !== "off") this.#output({ type: "subagent_progress", payload });
	}

	#progressSnapshot(payload: SubagentProgressPayload, existing: RpcSubagentSnapshot | undefined): RpcSubagentSnapshot {
		const { progress } = payload;
		return {
			id: progress.id,
			index: payload.index,
			agent: payload.agent,
			agentSource: payload.agentSource,
			description: progress.description ?? existing?.description,
			status: progress.status,
			task: payload.task,
			assignment: payload.assignment,
			sessionFile: payload.sessionFile ?? existing?.sessionFile,
			lastUpdate: Date.now(),
			parentToolCallId: payload.parentToolCallId ?? existing?.parentToolCallId,
			parentSubagentId: payload.parentSubagentId ?? existing?.parentSubagentId,
			spawnedAt: existing?.spawnedAt ?? Date.now(),
			progress,
		};
	}

	handleEvent(payload: SubagentEventPayload): void {
		if (this.#staleSubagentIds.has(payload.id)) return;
		if (this.#subscriptionLevel !== "events") return;
		this.#output({ type: "subagent_event", payload } satisfies RpcSubagentEventFrame);
	}

	resolveSessionFile(selector: RpcSubagentTranscriptSelector): string {
		if (selector.subagentId) {
			const snapshot = this.#subagents.get(selector.subagentId);
			const sessionFile = snapshot?.sessionFile ?? this.#transcriptSessionFilesBySubagentId.get(selector.subagentId);
			if (!sessionFile) {
				throw new Error(`Unknown subagent or session file unavailable: ${selector.subagentId}`);
			}
			return sessionFile;
		}

		if (selector.sessionFile) {
			if (this.#hasTranscriptSessionFile(selector.sessionFile)) return selector.sessionFile;
			throw new Error("Unknown subagent session file");
		}

		throw new Error("get_subagent_messages requires subagentId or sessionFile");
	}
}

/** A running subagent from this session's roster, bound to its live registry ref. */
export interface RpcOwnedSubagent {
	ref: AgentRef;
	session: AgentSessionHandle;
}

/**
 * Resolve a `get_subagents` id to its running, live registry ref, or
 * `undefined` when the host must not reach it (unknown, finished, accepted,
 * parked, aborted, or another session's agent).
 *
 * Agent ids are unique only within one parent session's artifacts scope, and
 * the process-global registry keeps the latest ref per id, so the ref must
 * carry the transcript file this session's roster recorded
 * (`<artifactsDir>/<id>.jsonl`). The ref must also still be `running`: it goes
 * `idle` once the parent accepts its result, before the terminal lifecycle
 * frame prunes the roster.
 */
export function resolveOwnedLiveSubagent(
	subagentRegistry: Pick<RpcSubagentRegistry, "getReportedSubagent">,
	subagentId: string,
): RpcOwnedSubagent | undefined {
	const ref = resolveOwnedRunningSubagent(subagentRegistry, subagentId);
	return ref?.session ? { ref, session: ref.session } : undefined;
}

/**
 * {@link resolveOwnedLiveSubagent}, also accepting a running agent an extension runs elsewhere, which has no local
 * session and is reached through its job and bus receiver instead. A local spawn still opening its session is not
 * accepted.
 */
export function resolveOwnedRunningSubagent(
	subagentRegistry: Pick<RpcSubagentRegistry, "getReportedSubagent">,
	subagentId: string,
): AgentRef | undefined {
	// Not getSubagents(): it merges every process-global registry ref, so any
	// running ref would vouch for itself.
	const snapshot = subagentRegistry.getReportedSubagent(subagentId);
	// Progress can briefly report a terminal status before the terminal
	// lifecycle frame prunes the snapshot; treat that as not running.
	if ((snapshot?.status !== "running" && snapshot?.status !== "pending") || !snapshot.sessionFile) return undefined;
	const ref = AgentRegistry.global().get(subagentId);
	if (ref?.kind !== "sub" || ref.status !== "running" || ref.sessionFile !== snapshot.sessionFile) return undefined;
	return ref.session || ref.runsElsewhere ? ref : undefined;
}
