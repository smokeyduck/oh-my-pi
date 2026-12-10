/**
 * `write_local_paste` RPC action: persist a large paste into the session's
 * local:// store, mirroring the TUI's #attachPasteAsFile
 * (input-controller.ts:1751-1776).
 *
 * The paste-N.md name is claimed with an exclusive create. Allocation is
 * therefore safe across separate GUI sidecar processes attached to one
 * session, not merely across sequential calls in one process.
 */

import * as fs from "node:fs/promises";
import * as path from "node:path";
import { isEexist } from "@oh-my-pi/pi-utils";
import type { ExtensionUIContext } from "../../extensibility/extensions";
import { resolveLocalRoot } from "../../internal-urls/local-protocol";
import { detectPastedSecrets, isUnsafeSecretName } from "../../secrets/detect";
import { generateEphemeralSecretId, normalizeSecretId } from "../../secrets/id";
import { cfgSecretsEnabled, isSecretsPasteEnabled } from "../../secrets/settings";
import type { AgentSession } from "../../session/agent-session";

export interface RpcWriteLocalPasteResult {
	/** File name inside the local store, e.g. "paste-3.md". */
	name: string;
	/** URI to hand to the composer / read tool, e.g. "local://paste-3.md". */
	url: string;
}

export async function applyRpcWriteLocalPaste(
	session: AgentSession,
	content: string,
): Promise<RpcWriteLocalPasteResult> {
	const sessionManager = session.sessionManager;
	// Mirror the exact mapping the read tool's local:// resolver uses.
	const localRoot = resolveLocalRoot({
		getArtifactsDir: () => sessionManager.getArtifactsDir(),
		getSessionId: () => sessionManager.getSessionId(),
	});
	await fs.mkdir(localRoot, { recursive: true });
	for (let counter = 1; ; counter++) {
		const name = `paste-${counter}.md`;
		const filePath = path.join(localRoot, name);
		try {
			await fs.writeFile(filePath, content, { encoding: "utf8", flag: "wx", mode: 0o600 });
			return { name, url: `local://${name}` };
		} catch (error) {
			if (!isEexist(error)) throw error;
		}
	}
}

/** Protect clipboard text before the host puts it in a draft or saves a paste file. */
export async function applyRpcProtectPaste(
	session: AgentSession,
	sessionId: string,
	text: string,
	ui: Pick<ExtensionUIContext, "select" | "input" | "confirm" | "notify">,
): Promise<{ text: string }> {
	const assertSession = () => {
		if (session.sessionId !== sessionId) throw new Error("The paste belongs to a different session");
	};
	assertSession();
	if (!isSecretsPasteEnabled(cfgSecretsEnabled.get(session.settings))) return { text };
	const spans = detectPastedSecrets(text);
	if (spans.length === 0) return { text };
	const store = await session.userSecretStore.catch(() => undefined);
	assertSession();
	const activeIds = new Set(session.obfuscator?.getNamedSecrets().map(secret => secret.id));
	const replacements = new Map<string, string>();
	const parts: string[] = [];
	let end = 0;
	for (const span of spans) {
		let placeholder = replacements.get(span.value);
		if (placeholder === undefined) {
			const active = session.obfuscator?.findNamedSecretIdByValue(span.value) ?? store?.findIdByValue(span.value);
			if (active) {
				placeholder = session.obfuscator?.placeholderForNamedSecret(active);
				if (placeholder === undefined) {
					({ placeholder } = await session.registerNamedSecret(active, span.value));
					assertSession();
				}
			} else {
				const choice = await ui.select(`Secret detected (${span.label}, ${span.value.length} chars)`, [
					{
						label: "Protect for this session",
						description: "Hide it from the model until this session ends. Esc also chooses this.",
					},
					{ label: "Save as named secret", description: "Store it as @s:<name> for later sessions too" },
					{ label: "Not a secret", description: "Paste it as ordinary text the model can read" },
				]);
				assertSession();
				if (choice === "Not a secret") {
					placeholder = span.value;
				} else {
					const name =
						choice === "Save as named secret"
							? await ui.input("Name to save for @s:<name>, or Esc / blank for session-only", span.suggestedName)
							: undefined;
					assertSession();
					let id = name?.trim() ? normalizeSecretId(name) : undefined;
					if (name?.trim() && (!id || isUnsafeSecretName(name, span.value))) {
						ui.notify("Invalid or unsafe secret name — using a session-only secret", "warning");
						id = undefined;
					}
					if (id && !store) {
						ui.notify("Saved secret storage is unavailable — using a session-only secret", "warning");
						id = undefined;
					}
					if (id && store?.has(id) && store.get(id) !== span.value) {
						const overwrite = await ui.confirm(
							"Overwrite secret?",
							`Secret "@s:${id}" already exists. Replace its stored value?`,
						);
						assertSession();
						if (!overwrite) id = undefined;
					}
					if (id && store) {
						store.set(id, span.value);
						({ placeholder } = await session.registerNamedSecret(id, span.value));
					} else {
						id = generateEphemeralSecretId(activeIds);
						while (store?.has(id)) {
							activeIds.add(id);
							id = generateEphemeralSecretId(activeIds);
						}
						({ placeholder } = await session.registerNamedSecret(id, span.value, { ephemeral: true }));
					}
					assertSession();
					activeIds.add(id);
				}
			}
			replacements.set(span.value, placeholder);
		}
		parts.push(text.slice(end, span.start), placeholder);
		end = span.end;
	}
	parts.push(text.slice(end));
	return { text: parts.join("") };
}

/** Read just the IDs that can be referenced by the current composer. */
export async function getRpcSecretMentions(session: AgentSession, sessionId: string): Promise<{ ids: string[] }> {
	const assertSession = () => {
		if (session.sessionId !== sessionId) throw new Error("The secret references belong to a different session");
	};
	assertSession();
	if (!isSecretsPasteEnabled(cfgSecretsEnabled.get(session.settings))) return { ids: [] };
	const store = await session.userSecretStore;
	assertSession();
	if (!isSecretsPasteEnabled(cfgSecretsEnabled.get(session.settings))) return { ids: [] };
	const ids = new Set<string>();
	for (const { id, ephemeral } of session.obfuscator?.getNamedSecrets() ?? []) {
		if (ephemeral) ids.add(id);
	}
	for (const { id } of store.listMeta()) ids.add(id);
	return { ids: [...ids] };
}
