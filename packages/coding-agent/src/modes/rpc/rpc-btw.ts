/**
 * `/btw` side questions for RPC hosts: the `btw`, `btw_cancel`, `btw_inject` and
 * `get_btw_history` commands plus the `btw_delta` / `btw_record` frames.
 *
 * Mirrors the TUI `BtwController` without its panels: one side question runs
 * at a time against the main session, answers stream as frames, and every
 * turn is checkpointed into the session's BTW history sidecar, so the TUI and
 * RPC hosts read and continue the same topics.
 */
import type { AssistantMessage } from "@oh-my-pi/pi-ai";
import { logger, toError } from "@oh-my-pi/pi-utils";
import type { AgentSession } from "../../session/agent-session";
import { assistantMessageWithReplyText } from "../controllers/btw-controller";
import {
	BtwHistoryConflictError,
	type BtwHistoryRecord,
	BtwHistoryStore,
	type BtwHistoryTurn,
	getBtwLatestTurn,
	getBtwRecordInject,
	getBtwTurnKey,
} from "../../session/btw-history";
import type { BtwToolActivity } from "../../session/btw-side-tools";
import { beginBtwTurn, patchLatestBtwTurn, runBtwTurn } from "../../session/btw-turn";
import { isChatSession } from "../../session/chat-session";
import { cfgBtwInject } from "../settings";
import type { RpcBtwDeltaFrame, RpcBtwHistoryRecord, RpcBtwInjectState, RpcBtwRecordFrame } from "./rpc-types";

type RpcBtwOutputFrame =
	| RpcBtwDeltaFrame
	| RpcBtwRecordFrame
	| { type: "notice"; level: "error"; message: string; source: "btw-history" };

/** Last successfully completed turn, kept so `btw_branch` can promote it. */
interface CompletedBtw {
	question: string;
	assistantMessage: AssistantMessage;
	leafId: string;
	sessionId: string;
}

interface RunningBtw {
	record: BtwHistoryRecord;
	store: BtwHistoryStore;
	abort: AbortController;
	/** The turn asked for a steering prompt in an `<inject>` block. */
	inject: boolean;
	activity?: BtwToolActivity[];
}

type BtwSession = Pick<
	AgentSession,
	"model" | "runEphemeralTurn" | "sessionManager" | "branchFromBtw" | "settings" | "prompt"
>;

const CANCELLED_WHILE_STARTING = "The /btw question was cancelled before it started";

/** Keep RPC snapshots of a turn ordered even within one clock tick or after clock adjustments. */
function nextBtwUpdate(record: BtwHistoryRecord): number {
	return Math.max(Date.now(), getBtwLatestTurn(record).updatedAt + 1);
}

export class RpcBtwController {
	readonly #session: BtwSession;
	readonly #output: (frame: RpcBtwOutputFrame) => void;
	#store: BtwHistoryStore | undefined;
	/** `sessionId \0 artifactsDir` the store was opened for. */
	#storeKey: string | undefined;
	#running: RunningBtw | undefined;
	/** Completed turn eligible for `btw_branch` until the next question starts. */
	#completed: CompletedBtw | undefined;
	/** Topic of the `btw` command between validation and its first checkpoint (`null`: a new topic). */
	#startingTopic: string | null | undefined;
	/** Bumped by every cancel and session change; a `btw` still starting from before gives up. */
	#epoch = 0;
	/** Terminal checkpoint writes still in flight. */
	readonly #writes = new Set<Promise<void>>();
	/** Terminal checkpoints that failed, keyed by record id (latest wins); retried before any move. */
	readonly #unsaved = new Map<string, RunningBtw>();
	/**
	 * Steering drafts or original questions by turn key. History from another process or an
	 * earlier run never sends.
	 */
	readonly #injects = new Map<string, { text: string; state: RpcBtwInjectState }>();

	constructor(session: BtwSession, output: (frame: RpcBtwOutputFrame) => void) {
		this.#session = session;
		this.#output = output;
	}

	/**
	 * Promote the last completed answer into a session branch (fork-only
	 * `btw_branch` command; the TUI branches from its own controller).
	 */
	async branch(): Promise<{
		cancelled: boolean;
		sessionFile: string | undefined;
	}> {
		const completed = this.#completed;
		if (!completed) throw new Error("No completed /btw answer is available to branch.");
		const result = await this.#session.branchFromBtw(
			completed.question,
			completed.assistantMessage,
			completed.leafId,
			completed.sessionId,
		);
		if (!result.cancelled) this.#completed = undefined;
		return result;
	}

	/**
	 * Start a side question (or a follow-up in topic `recordId`); resolves once it is
	 * checkpointed as running. The turn itself starts after the caller has answered.
	 * `inject` overrides `btw.inject` for this turn. When enabled, the completed turn's
	 * `btw_record` frame carries the parsed steering prompt if the answer includes one.
	 */
	async ask(question: string, recordId?: string, inject?: boolean): Promise<RpcBtwHistoryRecord> {
		const trimmed = typeof question === "string" ? question.trim() : "";
		if (!trimmed) throw new Error("btw requires a non-empty question");
		if (this.#startingTopic !== undefined || this.#running) {
			throw new Error("A /btw question is still running; cancel it first");
		}
		this.#startingTopic = recordId ?? null;
		this.#completed = undefined;
		const epoch = this.#epoch;
		try {
			await this.#settleWrites();
			const store = await this.#openStore(true);
			if (epoch !== this.#epoch) throw new Error(CANCELLED_WHILE_STARTING);
			const previous = recordId === undefined ? undefined : store.getRecords().find(r => r.id === recordId);
			if (recordId !== undefined && !previous) throw new Error(`Unknown /btw topic: ${recordId}`);
			if (!this.#session.model) throw new Error("No active model available for /btw.");
			const manager = this.#session.sessionManager;
			await manager.ensureOnDisk();
			if (epoch !== this.#epoch) throw new Error(CANCELLED_WHILE_STARTING);
			const { record: started, history, conversationKey } = beginBtwTurn(trimmed, manager.getLeafId(), previous);
			const record = previous ? patchLatestBtwTurn(started, { updatedAt: nextBtwUpdate(previous) }) : started;
			try {
				await store.upsert(record);
			} catch (error) {
				throw new Error(`Could not save /btw history: ${toError(error).message}`, { cause: error });
			}
			const running: RunningBtw = {
				record,
				store,
				abort: new AbortController(),
				inject: inject ?? cfgBtwInject.get(this.#session.settings),
			};
			this.#running = running;
			this.#output({ type: "btw_record", record: this.#toRpc(record) });
			if (epoch !== this.#epoch) {
				// Cancelled or the session changed while the first checkpoint was written.
				this.#finish(running, { status: "cancelled" });
				throw new Error(CANCELLED_WHILE_STARTING);
			}
			// Start the model on a macrotask so the response precedes its deltas and tool activity.
			setTimeout(() => void this.#run(running, trimmed, history, conversationKey), 0);
			return this.#toRpc(record);
		} finally {
			this.#startingTopic = undefined;
		}
	}

	/** Cancel the running or starting question (only if it is topic `recordId`, when given). */
	cancel(recordId?: string): boolean {
		const running = this.#running;
		if (running) {
			if (recordId !== undefined && running.record.id !== recordId) return false;
			this.#epoch++;
			this.#finish(running, { status: "cancelled" });
			running.abort.abort();
			return true;
		}
		const starting = this.#startingTopic;
		if (starting === undefined || (recordId !== undefined && starting !== recordId)) return false;
		this.#epoch++;
		return true;
	}

	/** Newest first, re-read from disk when idle; a running topic carries its live partial answer. */
	async history(): Promise<readonly RpcBtwHistoryRecord[]> {
		const store = await this.#openStore(this.#running === undefined && this.#startingTopic === undefined);
		const running = this.#running;
		const records = new Map(store.getRecords().map(record => [record.id, record]));
		for (const unsaved of this.#unsaved.values()) {
			if (unsaved.store === store) records.set(unsaved.record.id, unsaved.record);
		}
		if (running?.store === store) records.set(running.record.id, running.record);
		return [...records.values()]
			.sort((a, b) => b.createdAt - a.createdAt || a.id.localeCompare(b.id))
			.map(record => this.#toRpc(record));
	}

	/**
	 * Send topic `recordId`'s steering draft or original question to the main session as a user message: a steer
	 * while the agent runs, else a new turn, with templates and slash commands left unexpanded
	 * (TUI parity). Resolves once the prompt is admitted or refused; a refused send turns back
	 * to `ready` so it can be retried, and a sent one is never sent again.
	 */
	async inject(recordId: string): Promise<{ sent: boolean; reason?: string }> {
		await this.#openStore(false);
		const storeKey = this.#storeKey;
		const record = this.#currentRecord(recordId);
		const entry = record && this.#injects.get(getBtwTurnKey(record));
		if (!record || !entry || this.#startingTopic === recordId) {
			throw new Error("This /btw answer has no steering prompt to send");
		}
		if (entry.state !== "ready") return { sent: entry.state === "sent" };
		const outcome = Promise.withResolvers<{ sent: boolean; reason?: string }>();
		let settled = false;
		let queued = false;
		// The first outcome wins: the prompt's own promise also settles when the turn ends.
		const settle = (sent: boolean, reason?: string): void => {
			if (settled) return;
			settled = true;
			entry.state = sent ? "sent" : "ready";
			const current = this.#storeKey === storeKey ? this.#currentRecord(recordId) : undefined;
			if (current && getBtwTurnKey(current) === getBtwTurnKey(record)) {
				this.#output({ type: "btw_record", record: this.#toRpc(current) });
			}
			outcome.resolve(reason ? { sent, reason } : { sent });
		};
		entry.state = "sending";
		this.#output({ type: "btw_record", record: this.#toRpc(record) });
		this.#session
			.prompt(entry.text, {
				expandPromptTemplates: false,
				streamingBehavior: "steer",
				throwOnDrop: true,
				onPromptQueued: () => {
					queued = true;
				},
				onPromptAdmitted: () => settle(true),
			})
			.then(
				// A drop while queueing resolves without admission: nothing was sent.
				() => settle(false),
				// Already in the steer queue: it was sent, so keep the mark.
				(error: unknown) => (queued ? settle(true) : settle(false, toError(error).message)),
			);
		return outcome.promise;
	}

	#currentRecord(id: string): BtwHistoryRecord | undefined {
		const running = this.#running;
		if (running && running.store === this.#store && running.record.id === id) return running.record;
		return this.#unsaved.get(id)?.record ?? this.#store?.getRecords().find(record => record.id === id);
	}

	#toRpc(record: BtwHistoryRecord): RpcBtwHistoryRecord {
		const { title: _title, ...wire } = record;
		const activity = this.#running?.record === record ? this.#running.activity : undefined;
		const inject = this.#injects.get(getBtwTurnKey(record))?.state;
		return { ...wire, ...(activity && { activity: activity.slice() }), ...(inject && { inject }) };
	}

	/**
	 * Before the session is replaced or the process exits: cancel the running or starting
	 * question and land every terminal checkpoint. Throws, after one retry, when a checkpoint
	 * still cannot be saved, so the caller keeps the session instead of losing that answer.
	 */
	async close(): Promise<void> {
		this.#epoch++;
		this.cancel();
		await this.#settleWrites();
	}

	/**
	 * Await terminal checkpoints, retrying failed ones once against their original revision.
	 * A retry that conflicts (the topic was deleted or rewritten on disk) can never succeed:
	 * the record is reported lost and dropped instead of blocking every later session change.
	 */
	async #settleWrites(): Promise<void> {
		while (this.#writes.size > 0) await Promise.all(this.#writes);
		for (const [id, failed] of this.#unsaved) {
			try {
				await failed.store.retry(failed.record);
				this.#unsaved.delete(id);
			} catch (error) {
				if (error instanceof BtwHistoryConflictError) {
					this.#unsaved.delete(id);
					const message = `/btw answer ${id} was not saved: ${error.message}; it changed or was removed on disk`;
					logger.error(message);
					this.#output({
						type: "notice",
						level: "error",
						message,
						source: "btw-history",
					});
					continue;
				}
				throw new Error(
					`/btw history could not be saved: ${toError(error).message}. Fix the storage and retry; unsaved answers remain in this session.`,
					{ cause: error },
				);
			}
		}
	}

	/**
	 * The current session's store with every queued checkpoint landed, so a just-finished
	 * turn reads as finished. `fresh` re-reads a persisted store from disk, picking up topics
	 * another process (the TUI) wrote; callers pass it only while nothing runs here. A store
	 * whose write failed (already reported) is replaced by a fresh read instead of failing
	 * every later call.
	 */
	async #openStore(fresh: boolean): Promise<BtwHistoryStore> {
		const manager = this.#session.sessionManager;
		const artifactsDir = manager.getArtifactsDir() ?? undefined;
		const key = `${manager.getSessionId()}\0${artifactsDir ?? ""}`;
		const cached = this.#storeKey === key ? this.#store : undefined;
		if (cached) {
			try {
				await cached.flush();
				// Without an artifacts dir the store is the only copy: never drop it.
				if (!fresh || artifactsDir === undefined) return cached;
			} catch {
				// A failed checkpoint was already reported as a `notice`; re-read from disk below.
				if ([...this.#unsaved.values()].some(unsaved => unsaved.store === cached)) return cached;
			}
		} else if (this.#running) {
			// Replaced outside a host command (an extension switched sessions): the old
			// session's question must not keep streaming into this one's view.
			this.cancel();
		}
		const store = await BtwHistoryStore.open(artifactsDir);
		// A concurrent open for the same session already replaced the cache: keep one store.
		if (this.#storeKey === key && this.#store !== cached) return this.#store!;
		this.#store = store;
		this.#storeKey = key;
		return store;
	}

	async #run(
		running: RunningBtw,
		question: string,
		history: readonly BtwHistoryTurn[] | undefined,
		conversationKey: string,
	): Promise<void> {
		if (this.#running !== running) return;
		try {
			const toolGate = process.env.WISA_BTW_WORKSPACE_READ;
			const chat = isChatSession(this.#session.sessionManager);
			const btwTools =
				!chat && toolGate === "1"
					? "read-only"
					: chat || toolGate !== undefined || process.env.WISA_STUDIO_DEFAULTS === "1"
						? "none"
						: undefined;
			const { replyText, assistantMessage } = await runBtwTurn(this.#session, {
				question,
				history,
				inject: running.inject,
				btwTools,
				conversationKey,
				signal: running.abort.signal,
				onToolActivity: activity => {
					if (this.#running !== running) return;
					const items = (running.activity ??= []);
					if (activity.status === "running") items.push(activity);
					else items[items.length - 1] = activity;
					running.record = patchLatestBtwTurn(running.record, { updatedAt: nextBtwUpdate(running.record) });
					this.#output({ type: "btw_record", record: this.#toRpc(running.record) });
				},
				onTextDelta: delta => {
					if (this.#running !== running) return;
					const latest = getBtwLatestTurn(running.record);
					running.record = patchLatestBtwTurn(running.record, {
						answer: latest.answer + delta,
						updatedAt: nextBtwUpdate(running.record),
					});
					this.#output({
						type: "btw_delta",
						recordId: running.record.id,
						delta,
					});
				},
			});
			// Cancelled (or superseded) while the reply resolved: the turn is not
			// complete, so it must not become branchable.
			if (this.#running !== running) return;
			this.#finish(running, {
				answer: replyText,
				status: "complete",
			});
			const leafId = running.record.leafId;
			const sessionId = this.#session.sessionManager?.getSessionId() ?? null;
			// A null leaf (ephemeral start) can't be branched — branchFromBtw requires it.
			// Branch the visible answer (TUI parity), not raw provider parts.
			this.#completed =
				leafId && sessionId
					? {
							question,
							assistantMessage: assistantMessageWithReplyText(assistantMessage, replyText),
							leafId,
							sessionId,
						}
					: undefined;
		} catch (error) {
			this.#finish(running, {
				status: "error",
				error: toError(error).message,
			});
		}
	}

	/** Record the turn's terminal state once; later outcomes of the same turn are ignored. */
	#finish(running: RunningBtw, patch: Partial<BtwHistoryTurn>): void {
		if (this.#running !== running) return;
		this.#running = undefined;
		running.record = patchLatestBtwTurn(running.record, { ...patch, updatedAt: nextBtwUpdate(running.record) });
		running.activity = undefined;
		const inject = running.inject ? getBtwRecordInject(running.record) : undefined;
		const latest = getBtwLatestTurn(running.record);
		// Standalone requires a draft; Studio can explicitly send the original question instead.
		if (running.inject && latest.status === "complete") {
			const text = inject ?? (process.env.WISA_STUDIO_DEFAULTS === "1" ? latest.question : undefined);
			if (text !== undefined) this.#injects.set(getBtwTurnKey(running.record), { text, state: "ready" });
		}
		this.#output({
			type: "btw_record",
			record: this.#toRpc(running.record),
			...(inject === undefined ? {} : { inject }),
		});
		const write = running.store.upsert(running.record).then(
			() => {
				this.#unsaved.delete(running.record.id);
			},
			error => {
				this.#unsaved.set(running.record.id, running);
				const message = `Could not save /btw history: ${toError(error).message}`;
				logger.error(message);
				this.#output({
					type: "notice",
					level: "error",
					message,
					source: "btw-history",
				});
			},
		);
		this.#writes.add(write);
		void write.finally(() => this.#writes.delete(write));
	}
}
