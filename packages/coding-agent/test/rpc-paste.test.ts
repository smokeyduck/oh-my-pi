import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { ExtensionUIContext } from "@oh-my-pi/pi-coding-agent/extensibility/extensions";
import {
	applyRpcProtectPaste,
	applyRpcWriteLocalPaste,
	getRpcSecretMentions,
} from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-paste";
import { SessionSecrets } from "@oh-my-pi/pi-coding-agent/secrets/session-secrets";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";

/**
 * Contract tests for write_local_paste: the paste lands in the session's
 * local:// store where the read tool's resolver will find it, and the name
 * counter skips existing files so concurrent GUI windows on one session can
 * never overwrite each other.
 */

let artifactsDir: string;
const secretScopes: SessionSecrets[] = [];

function stubSession(): AgentSession {
	return {
		sessionManager: {
			getArtifactsDir: () => artifactsDir,
			getSessionId: () => "test-session",
		},
	} as unknown as AgentSession;
}

beforeEach(async () => {
	artifactsDir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-paste-test-"));
});

afterEach(async () => {
	for (const secrets of secretScopes.splice(0)) {
		await secrets.store;
		secrets.dispose();
	}
	await Promise.resolve();
	await fs.rm(artifactsDir, { recursive: true, force: true });
});

describe("applyRpcWriteLocalPaste", () => {
	it("writes the content into the session local store and returns its URI", async () => {
		const content = Array.from({ length: 120 }, (_, i) => `line ${i + 1}`).join("\n");
		const result = await applyRpcWriteLocalPaste(stubSession(), content);
		expect(result).toEqual({ name: "paste-1.md", url: "local://paste-1.md" });
		const written = await fs.readFile(path.join(artifactsDir, "local", "paste-1.md"), "utf8");
		expect(written).toBe(content);
	});

	it("allocates the next free name when files already exist", async () => {
		await fs.mkdir(path.join(artifactsDir, "local"), { recursive: true });
		await fs.writeFile(path.join(artifactsDir, "local", "paste-1.md"), "first");
		await fs.writeFile(path.join(artifactsDir, "local", "paste-2.md"), "second");
		const result = await applyRpcWriteLocalPaste(stubSession(), "third");
		expect(result).toEqual({ name: "paste-3.md", url: "local://paste-3.md" });
		expect(await fs.readFile(path.join(artifactsDir, "local", "paste-1.md"), "utf8")).toBe("first");
		expect(await fs.readFile(path.join(artifactsDir, "local", "paste-2.md"), "utf8")).toBe("second");
	});

	it("keeps allocating across sequential writes in one session", async () => {
		const first = await applyRpcWriteLocalPaste(stubSession(), "one");
		const second = await applyRpcWriteLocalPaste(stubSession(), "two");
		expect(first.name).toBe("paste-1.md");
		expect(second.name).toBe("paste-2.md");
	});

	it("claims distinct files across concurrent writers", async () => {
		const [first, second] = await Promise.all([
			applyRpcWriteLocalPaste(stubSession(), "alpha"),
			applyRpcWriteLocalPaste(stubSession(), "beta"),
		]);
		expect(new Set([first.name, second.name])).toEqual(new Set(["paste-1.md", "paste-2.md"]));
		const contents = await Promise.all(
			[first, second].map(result => fs.readFile(path.join(artifactsDir, "local", result.name), "utf8")),
		);
		expect(new Set(contents)).toEqual(new Set(["alpha", "beta"]));
	});
});

describe("applyRpcProtectPaste", () => {
	function sessionWithSecrets(mode: "auto" | "off") {
		const settings = Settings.isolated({ "secrets.enabled": mode });
		const secrets = new SessionSecrets(settings, artifactsDir, () => artifactsDir, artifactsDir);
		secretScopes.push(secrets);
		const session = {
			settings,
			sessionId: "test-session",
			get obfuscator() {
				return secrets.obfuscator;
			},
			get userSecretStore() {
				return secrets.store;
			},
			registerNamedSecret: secrets.register.bind(secrets),
		} as unknown as AgentSession;
		return { session, secrets };
	}

	const value = "Qxz7vp31Ct0Ur1gdHzFj24";
	const clipboard = `TEST_API_TOKEN=${value}\nTEST_SECRET=${value}\nclient=studio`;

	function pasteUi(choice?: string, name?: string) {
		return {
			select: vi.fn(async () => choice),
			input: vi.fn(async () => name),
			confirm: vi.fn(async () => false),
			notify: vi.fn(),
		} satisfies Pick<ExtensionUIContext, "select" | "input" | "confirm" | "notify">;
	}

	it("protects on Esc and asks only once for duplicate values without exposing the value in the dialog", async () => {
		const { session, secrets } = sessionWithSecrets("auto");
		const ui = pasteUi();
		const { text } = await applyRpcProtectPaste(session, session.sessionId, clipboard, ui);
		expect(text).not.toContain(value);
		expect(secrets.obfuscator?.deobfuscate(text)).toBe(clipboard);
		expect(ui.select).toHaveBeenCalledTimes(1);
		expect(JSON.stringify(ui.select.mock.calls)).not.toContain(value);
		expect((await secrets.store).listMeta()).toEqual([]);
	});

	it("pastes a declined detection literally without registering it or disabling later protection", async () => {
		const { session, secrets } = sessionWithSecrets("auto");
		const ui = pasteUi("Not a secret");
		expect(await applyRpcProtectPaste(session, session.sessionId, clipboard, ui)).toEqual({ text: clipboard });
		expect(ui.select).toHaveBeenCalledTimes(1);
		expect(secrets.obfuscator?.getNamedSecrets() ?? []).toEqual([]);
		const protectedPaste = await applyRpcProtectPaste(session, session.sessionId, clipboard, pasteUi());
		expect(protectedPaste.text).not.toContain(value);
	});

	it("saves a named secret and reuses it on the next paste without prompting", async () => {
		const { session, secrets } = sessionWithSecrets("auto");
		const saved = await applyRpcProtectPaste(
			session,
			session.sessionId,
			clipboard,
			pasteUi("Save as named secret", "test-key"),
		);
		expect((await secrets.store).get("test-key")).toBe(value);
		expect(secrets.obfuscator?.deobfuscate(saved.text)).toBe(clipboard);
		const ui = pasteUi("Not a secret");
		expect(await applyRpcProtectPaste(session, session.sessionId, clipboard, ui)).toEqual(saved);
		expect(ui.select).not.toHaveBeenCalled();
	});

	it("protects only for the session when naming is cancelled or overwrite is refused", async () => {
		const { session, secrets } = sessionWithSecrets("auto");
		const store = await secrets.store;
		store.set("occupied", "original-value");
		const ui = pasteUi("Save as named secret", "occupied");
		const result = await applyRpcProtectPaste(session, session.sessionId, clipboard, ui);
		expect(ui.confirm).toHaveBeenCalledTimes(1);
		expect(store.get("occupied")).toBe("original-value");
		expect(result.text).not.toContain(value);
		const other = sessionWithSecrets("auto");
		const cancelled = await applyRpcProtectPaste(
			other.session,
			other.session.sessionId,
			clipboard,
			pasteUi("Save as named secret"),
		);
		expect(cancelled.text).not.toContain(value);
	});

	it("rejects a session switch while the choice is pending without registering the clipboard", async () => {
		const { session, secrets } = sessionWithSecrets("auto");
		const ui = pasteUi();
		ui.select.mockImplementation(async () => {
			session.sessionId = "replacement-session";
			return undefined;
		});
		await expect(applyRpcProtectPaste(session, "test-session", clipboard, ui)).rejects.toThrow("different session");
		expect(secrets.obfuscator?.getNamedSecrets() ?? []).toEqual([]);
	});

	it("replaces duplicate values with the same session-only reference without changing surrounding text", async () => {
		const { session, secrets } = sessionWithSecrets("auto");
		const { text } = await applyRpcProtectPaste(session, session.sessionId, clipboard, pasteUi());
		const match = /^TEST_API_TOKEN=(\$\$SECRET1_\w+(?::[ULCM])?\$\$)\nTEST_SECRET=\1\nclient=studio$/.exec(text);
		expect(match).not.toBeNull();
		expect(text).not.toContain(value);
		expect(secrets.obfuscator?.deobfuscate(text)).toBe(clipboard);
		const other = sessionWithSecrets("auto");
		expect(other.secrets.obfuscator?.deobfuscate(text) ?? text).not.toContain(value);
	});

	it("keeps ordinary file names verbatim and respects explicit opt-out", async () => {
		const { session } = sessionWithSecrets("auto");
		const ordinary = "project-model-catalog.test.ts";
		expect(await applyRpcProtectPaste(session, session.sessionId, ordinary, pasteUi())).toEqual({ text: ordinary });
		const disabled = sessionWithSecrets("off").session;
		expect(await applyRpcProtectPaste(disabled, disabled.sessionId, clipboard, pasteUi())).toEqual({
			text: clipboard,
		});
	});

	it("refuses a paste captured for a replaced session", async () => {
		const { session, secrets } = sessionWithSecrets("auto");
		await expect(applyRpcProtectPaste(session, "previous-session", clipboard, pasteUi())).rejects.toThrow(
			"different session",
		);
		expect(secrets.obfuscator).toBeUndefined();
	});

	it("returns only saved IDs and this session's temporary IDs for secret completion", async () => {
		const { session, secrets } = sessionWithSecrets("auto");
		const other = sessionWithSecrets("auto");
		const store = await secrets.store;
		store.set("saved-key", "not-present-in-the-rpc-result");
		await secrets.register("local-key", value, { ephemeral: true });
		await other.secrets.register("other-session-key", "temporary-other-value", { ephemeral: true });
		expect(await getRpcSecretMentions(session, session.sessionId)).toEqual({ ids: ["local-key", "saved-key"] });
		store.delete("saved-key");
		expect(await getRpcSecretMentions(session, session.sessionId)).toEqual({ ids: ["local-key"] });
		await expect(getRpcSecretMentions(session, "replaced-session")).rejects.toThrow("different session");
		const disabled = sessionWithSecrets("off");
		expect(await getRpcSecretMentions(disabled.session, disabled.session.sessionId)).toEqual({ ids: [] });
	});
});
