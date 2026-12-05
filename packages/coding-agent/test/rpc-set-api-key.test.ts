import { describe, expect, it } from "bun:test";
import * as path from "node:path";
import { isRecord, readJsonl, TempDir } from "@oh-my-pi/pi-utils";

const PROVIDER_FIXTURE = `
export default function(pi) {
  globalThis.fetch = async () => { throw new Error("Offline fixture refuses network"); };
  process.on("message", timestamp => {
    Date.now = () => timestamp;
    process.send(timestamp);
  });
  // rpc-secret's login asks for a secret, which RPC login refuses; rpc-alias stores under rpc-ordinary.
  for (const [id, secret, storeCredentialsAs] of [["rpc-secret", true], ["rpc-ordinary", false], ["rpc-alias", false, "rpc-ordinary"]]) {
    pi.registerProvider(id, {
      baseUrl: "http://127.0.0.1:9/v1",
      api: "openai-completions",
      models: [{
        id: "fixture",
        name: "Offline fixture",
        reasoning: false,
        input: ["text"],
        contextWindow: 4096,
        maxTokens: 512,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }
      }],
      oauth: {
        name: id,
        storeCredentialsAs,
        login: async callbacks => callbacks.onPrompt({ message: id, ...(secret ? { secret: true } : {}) })
      }
    });
  }
}
`;

describe("RPC provider credentials", () => {
	it("pastes keys, respects scheduled pauses, and removes only the selected provider's stored credentials", async () => {
		await using temp = await TempDir.create("@rpc-set-api-key-");
		const extensionPath = temp.join("providers.mjs");
		await Bun.write(extensionPath, PROVIDER_FIXTURE);
		let clockSet = Promise.withResolvers<number>();
		const child = Bun.spawn(
			[
				process.execPath,
				path.join(import.meta.dir, "..", "src", "cli.ts"),
				"--trusted-extension",
				extensionPath,
				"--mode",
				"rpc",
				"--provider",
				"anthropic",
				"--model",
				"claude-sonnet-4-5",
				"--no-session",
			],
			{
				cwd: temp.path(),
				env: {
					PATH: Bun.env.PATH,
					HOME: temp.join("home"),
					PI_CODING_AGENT_DIR: temp.join("agent"),
					XDG_CONFIG_HOME: temp.join("config"),
					XDG_DATA_HOME: temp.join("data"),
					XDG_CACHE_HOME: temp.join("cache"),
					CI: "true",
					PI_NO_TITLE: "1",
				},
				stdin: "pipe",
				stdout: "pipe",
				stderr: "pipe",
				ipc: timestamp => clockSet.resolve(timestamp),
				timeout: 20_000,
			},
		);
		const stdout = new Response(child.stdout).body;
		if (!stdout) throw new Error("RPC fixture did not expose stdout");
		const stderr = new Response(child.stderr).text();

		// Responses by id; each call resolves when its frame arrives.
		const waiting = new Map<string, PromiseWithResolvers<Record<string, unknown>>>();
		const arrived = new Map<string, Record<string, unknown>>();
		const pump = (async () => {
			for await (const frame of readJsonl<unknown>(stdout)) {
				if (!isRecord(frame) || frame.type !== "response" || typeof frame.id !== "string") continue;
				const resolver = waiting.get(frame.id);
				if (resolver) resolver.resolve(frame);
				else arrived.set(frame.id, frame);
			}
		})();
		const call = async (id: string, frame: object): Promise<Record<string, unknown>> => {
			child.stdin.write(`${JSON.stringify({ ...frame, id })}\n`);
			await child.stdin.flush();
			const early = arrived.get(id);
			if (early) return early;
			const resolver = Promise.withResolvers<Record<string, unknown>>();
			waiting.set(id, resolver);
			return resolver.promise;
		};
		const setClock = async (timestamp: number) => {
			clockSet = Promise.withResolvers<number>();
			child.send(timestamp);
			await clockSet.promise;
		};

		const secretKey = "sk-live-secret-value-123";
		try {
			const secretLogin = await call("login", { type: "login", providerId: "rpc-secret" });
			const stored = await call("stored", {
				type: "set_api_key",
				providerId: "rpc-secret",
				apiKey: `  ${secretKey}  `,
			});
			const viaAlias = await call("alias", { type: "set_api_key", providerId: "rpc-alias", apiKey: "sk-alias-key" });
			const providers = await call("providers", { type: "get_login_providers" });
			const accounts = await call("accounts", { type: "get_logout_accounts", providerId: "rpc-secret" });
			const empty = await call("empty", { type: "set_api_key", providerId: "rpc-secret", apiKey: "   " });
			const unknown = await call("unknown", {
				type: "set_api_key",
				providerId: "no-such-provider",
				apiKey: secretKey,
			});
			const badType = await call("badType", { type: "set_api_key", providerId: "rpc-secret", apiKey: 42 });

			// The login this command exists to replace.
			expect(secretLogin).toMatchObject({ success: false, error: expect.stringContaining("requires secret input") });
			expect(stored).toMatchObject({ command: "set_api_key", success: true, data: { providerId: "rpc-secret" } });
			expect(viaAlias).toMatchObject({ success: true, data: { providerId: "rpc-alias" } });
			expect(providers).toMatchObject({
				data: {
					providers: expect.arrayContaining([
						expect.objectContaining({ id: "rpc-secret", authenticated: true }),
						// The alias stores under rpc-ordinary, so both read as signed in by the same credential.
						expect.objectContaining({ id: "rpc-ordinary", authenticated: true }),
						expect.objectContaining({ id: "rpc-alias", authenticated: true }),
					]),
				},
			});
			// The stored row is a login credential logout can remove.
			expect(accounts).toMatchObject({
				success: true,
				data: { accounts: [expect.objectContaining({ provider: "rpc-secret" })] },
			});
			expect(empty).toMatchObject({ success: false, error: expect.stringContaining("must not be empty") });
			expect(unknown).toMatchObject({ success: false, error: expect.stringContaining("Unknown login provider") });
			expect(badType).toMatchObject({ success: false });
			// A failure must never carry the secret back to the host.
			expect(JSON.stringify([empty, unknown, badType])).not.toContain(secretKey);

			// Don't rely on the runner's actual date or change the machine clock.
			const yoloShutdown = Date.parse("2026-12-18T00:00:00Z");
			const inceptionShutdown = Date.parse("2026-12-29T00:00:00Z");
			await setClock(yoloShutdown - 1);
			const before = await call("before-shutdown", { type: "get_providers" });
			expect(before).toMatchObject({
				success: true,
				data: {
					providers: expect.arrayContaining([
						expect.objectContaining({ id: "minimax-cn", loginAvailable: true, apiKeyLogin: true, authenticated: false }),
						expect.objectContaining({ id: "yolo-auto", loginAvailable: true, apiKeyLogin: true, authenticated: false, scheduledPauseAt: yoloShutdown }),
						expect.objectContaining({ id: "inception", loginAvailable: true, apiKeyLogin: true, authenticated: false, scheduledPauseAt: inceptionShutdown }),
					]),
				},
			});
			for (const providerId of ["minimax-cn", "yolo-auto", "inception"]) {
				const saved = await call(`save-${providerId}`, { type: "set_api_key", providerId, apiKey: secretKey });
				expect(saved).toMatchObject({ success: true, data: { providerId } });
			}
			const connected = await call("connected", { type: "get_providers" });
			expect(connected).toMatchObject({
				data: {
					providers: expect.arrayContaining([
						expect.objectContaining({ id: "minimax-cn", name: "MiniMax (China)", authenticated: true }),
						expect.objectContaining({ id: "yolo-auto", authenticated: true }),
						expect.objectContaining({ id: "inception", authenticated: true }),
					]),
					models: expect.arrayContaining([expect.objectContaining({ provider: "minimax-cn", id: "MiniMax-M4" })]),
				},
			});

			for (const [providerId, timestamp, otherId] of [
				["yolo-auto", yoloShutdown, "inception"],
				["inception", inceptionShutdown, "minimax-cn"],
			] as const) {
				await setClock(timestamp);
				const catalog = await call(`catalog-${providerId}`, { type: "get_providers" });
				if (!isRecord(catalog.data) || !Array.isArray(catalog.data.providers) || !Array.isArray(catalog.data.models)) {
					throw new Error(`Missing catalog: ${JSON.stringify(catalog)}`);
				}
				const paused = catalog.data.providers.find(row => row.id === providerId);
				expect(paused).toMatchObject({
					authenticated: false,
					loginAvailable: false,
					apiKeyLogin: false,
					disabled: false,
					pausedReason: expect.stringContaining("shut down"),
					hasStoredCredentials: true,
				});
				expect(paused).not.toHaveProperty("scheduledPauseAt");
				expect(catalog.data.providers.find(row => row.id === otherId)).toMatchObject({ authenticated: true });
				expect(catalog.data.models.some(model => model.provider === providerId)).toBe(false);
				const rejected = await call(`reject-${providerId}`, { type: "set_api_key", providerId, apiKey: secretKey });
				const rejectedLogin = await call(`login-${providerId}`, { type: "login", providerId });
				for (const reply of [rejected, rejectedLogin]) {
					expect(reply).toMatchObject({ success: false, error: paused.pausedReason });
				}
				const accounts = await call(`accounts-${providerId}`, { type: "get_logout_accounts", providerId });
				if (!isRecord(accounts.data) || !Array.isArray(accounts.data.accounts)) {
					throw new Error(`Missing account list: ${JSON.stringify(accounts)}`);
				}
				expect(accounts.data.accounts).toEqual([expect.objectContaining({ provider: providerId, active: false })]);
				expect(JSON.stringify([catalog, rejected, rejectedLogin, accounts])).not.toContain(secretKey);
				const credentialId = accounts.data.accounts[0].credentialId;
				const wrongAccount = await call(`wrong-${providerId}`, { type: "logout", providerId: otherId, credentialId });
				expect(wrongAccount).toMatchObject({ success: false });
				const removed = await call(`logout-${providerId}`, { type: "logout", providerId, credentialId });
				expect(removed).toMatchObject({ success: true });
				const remaining = await call(`remaining-${providerId}`, { type: "get_logout_accounts", providerId });
				expect(remaining).toMatchObject({ success: true, data: { accounts: [] } });
				const signedOut = await call(`signed-out-${providerId}`, { type: "get_providers" });
				expect(signedOut).toMatchObject({
					data: {
						providers: expect.arrayContaining([
							expect.objectContaining({ id: providerId, pausedReason: paused.pausedReason, loginAvailable: false }),
						]),
					},
				});
			}
		} finally {
			child.stdin.end();
			child.kill();
			await child.exited;
			await pump.catch(() => {});
		}
		await stderr;
	}, 30_000);
});
