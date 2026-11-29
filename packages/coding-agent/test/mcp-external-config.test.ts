import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { AuthStorage, SqliteAuthCredentialStore } from "@oh-my-pi/pi-ai";
import { clearCache, readFile } from "@oh-my-pi/pi-coding-agent/capability/fs";
import { disposeLocalMcpHost } from "@oh-my-pi/pi-coding-agent/mcp/host/local";
import { MCPManager, type MCPConfigLoader } from "@oh-my-pi/pi-coding-agent/mcp/manager";
import type { McpConnectionStatusEvent } from "@oh-my-pi/pi-coding-agent/mcp/startup-events";
import type { MCPServerConfig } from "@oh-my-pi/pi-coding-agent/mcp/types";
import { removeWithRetries } from "@oh-my-pi/pi-utils";

describe("MCP external configuration and credentials", () => {
	let dir: string;
	let manager: MCPManager;
	let authA: AuthStorage;
	let authB: AuthStorage;
	let requiredToken: string;
	let failure: string | undefined;
	let handshakes: number;
	let server: Bun.Server<undefined>;
	const events: McpConnectionStatusEvent[] = [];

	beforeEach(async () => {
		dir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-mcp-external-"));
		requiredToken = "saved-elsewhere";
		failure = undefined;
		handshakes = 0;
		events.length = 0;
		server = Bun.serve({
			port: 0,
			async fetch(request) {
				if (request.method !== "POST") return new Response(null, { status: 405 });
				if (request.headers.get("authorization") !== `Bearer ${requiredToken}`) {
					return new Response("Saved OAuth credential required", { status: 401 });
				}
				const frame = await request.json() as { id?: number; method: string };
				if (frame.id === undefined) return new Response(null, { status: 202 });
				if (frame.method === "initialize") handshakes++;
				if (failure) return Response.json({ jsonrpc: "2.0", id: frame.id, error: { code: -32603, message: failure } });
				const result = frame.method === "initialize"
					? { protocolVersion: "2024-11-05", capabilities: { tools: {} }, serverInfo: { name: "external", version: "1" } }
					: frame.method === "tools/list"
						? { tools: [{ name: "lookup", inputSchema: { type: "object", properties: {} } }] }
						: { content: [{ type: "text", text: "authorized lookup" }] };
				return Response.json({ jsonrpc: "2.0", id: frame.id, result });
			},
		});
		const dbPath = path.join(dir, "agent.db");
		authA = new AuthStorage(await SqliteAuthCredentialStore.open(dbPath));
		authB = new AuthStorage(await SqliteAuthCredentialStore.open(dbPath));
		await authA.credentials.reload();
		await authB.credentials.reload();
		await Bun.write(path.join(dir, "mcp.json"), JSON.stringify({ configs: {} }));
		const loader: MCPConfigLoader = async (_cwd, options) => {
			const data = JSON.parse((await readFile(path.join(dir, "mcp.json")))!) as { configs: Record<string, MCPServerConfig> };
			return {
				configs: options?.enableProjectConfig === false ? {} : data.configs,
				exaApiKeys: [],
				sources: Object.fromEntries(Object.keys(data.configs).map(name => [name, {
					provider: "native", providerName: "OMP", path: path.join(dir, "mcp.json"), level: "project" as const,
				}])),
			};
		};
		manager = new MCPManager(dir, loader);
		manager.setAuthStorage(authA);
		manager.addConnectionStatusListener(event => events.push(event));
		await manager.discoverAndConnect({ filterExa: true, filterBrowser: true, startupTimeoutMs: 0 });
	});

	afterEach(async () => {
		await manager.disconnectAll();
		await disposeLocalMcpHost();
		server.stop(true);
		authA.close();
		authB.close();
		clearCache();
		await removeWithRetries(dir);
	});

	async function install() {
		await authB.credentials.set("mcp_oauth_external", {
			type: "oauth", access: requiredToken, refresh: "refresh", expires: Date.now() + 3_600_000,
		});
		await Bun.write(path.join(dir, "mcp.json"), JSON.stringify({ configs: {
			external: { type: "http", url: `http://127.0.0.1:${server.port}/mcp`, auth: { type: "oauth", credentialId: "mcp_oauth_external" } },
		} }));
	}

	test("manual reconnect discovers an unknown server and adopts another process's OAuth row", async () => {
		await install();
		expect(authA.credentials.get("mcp_oauth_external")).toBeUndefined();
		const connection = await manager.reconnectServer("external", { manual: true });
		expect(connection).not.toBeNull();
		expect(manager.getConnectionStatus("external")).toBe("connected");
		expect(manager.getTools().map(tool => tool.name)).toContain("mcp__external_lookup");
		expect(manager.getSource("external")?.path).toBe(path.join(dir, "mcp.json"));
		const response = await connection!.transport.request("tools/call", { name: "lookup", arguments: {} });
		expect(response).toEqual({ content: [{ type: "text", text: "authorized lookup" }], resultType: "complete" });
		expect(events).toContainEqual({ type: "connected", serverName: "external" });
	});

	test("incremental reconciliation rebinds tools, leaves unchanged links alone, and removes deleted tools", async () => {
		const views: string[][] = [];
		manager.setOnToolsChanged(async tools => { views.push(tools.map(tool => tool.name)); });
		await install();
		await manager.reconcileConfiguration();
		expect(views.at(-1)).toEqual(["mcp__external_lookup"]);
		const connected = handshakes;
		await manager.reconcileConfiguration();
		expect(handshakes).toBe(connected);
		await Bun.write(path.join(dir, "mcp.json"), JSON.stringify({ configs: {} }));
		await manager.reconcileConfiguration();
		expect(manager.getConnectionStatus("external")).toBe("disconnected");
		expect(manager.getTools()).toEqual([]);
		expect(views.at(-1)).toEqual([]);
	});

	test("external OAuth replacement retargets an existing connection without config edits", async () => {
		await install();
		await manager.reconcileConfiguration();
		requiredToken = "rotated-elsewhere";
		await authB.credentials.set("mcp_oauth_external", {
			type: "oauth", access: requiredToken, refresh: "next-refresh", expires: Date.now() + 3_600_000,
		});
		await manager.reconcileConfiguration();
		expect(manager.getConnectionStatus("external")).toBe("connected");
		expect(authA.credentials.get("mcp_oauth_external")).toMatchObject({ access: requiredToken });
		expect(manager.getTools()).toHaveLength(1);
	});

	test("manual reconnect respects the effective project policy and removes previously owned tools", async () => {
		await install();
		await manager.reconcileConfiguration();
		await manager.reconcileProjectConfig(false);
		expect(await manager.reconnectServer("external", { manual: true })).toBeNull();
		expect(manager.getTools()).toEqual([]);
		expect(manager.getLastConnectError("external")).toContain("excluded by the current MCP configuration");
	});

	test("reconnect reports the upstream diagnostic instead of a generic failure", async () => {
		await install();
		failure = "Maintenance window proof";
		expect(await manager.reconnectServer("external", { manual: true })).toBeNull();
		expect(manager.getLastConnectError("external")).toContain("Maintenance window proof");
		expect(events.some(event => event.type === "failed" && event.error.includes("Maintenance window proof"))).toBe(true);
	});
});
