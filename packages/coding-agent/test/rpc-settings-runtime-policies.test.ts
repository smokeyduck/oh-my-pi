import { expect, test } from "bun:test";
import * as path from "node:path";
import type { RpcCommand, RpcResponse } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-types";
import { readLines, TempDir } from "@oh-my-pi/pi-utils";

const cli = path.join(import.meta.dir, "../src/cli.ts");
const fixture = path.join(import.meta.dir, "fixtures/readiness-mcp.ts");

test("rpc-ui scopes mounted MCP tools across startup and mutations and reports operator LSP settings", async () => {
	await using temp = await TempDir.create("@rpc-settings-policy-");
	const cwd = temp.join("project");
	const project = path.join(cwd, ".omp");
	const agent = temp.join("agent");
	const server = (name: string, enabled = true) => ({
		command: process.execPath,
		args: [fixture],
		env: { SRV_NAME: name },
		enabled,
	});
	const otherPlatform = process.platform === "win32" ? "linux" : "win32";
	const lsp = { projectConfig: false, localBinaries: false, workspaceDiagnostics: false };
	await Promise.all([
		Bun.write(
			path.join(agent, "config.yml"),
			Bun.YAML.stringify({
				mcp: { allowedServers: ["alpha", "elsewhere"], shared: false, startupTimeoutMs: 0 },
				lsp,
			}),
		),
		Bun.write(
			path.join(project, "config.yml"),
			Bun.YAML.stringify({
				lsp: { projectConfig: true, localBinaries: true, workspaceDiagnostics: true },
			}),
		),
		Bun.write(
			path.join(project, "mcp.json"),
			JSON.stringify({
				mcpServers: {
					alpha: server("alpha"),
					beta: server("beta", false),
					excluded: server("excluded"),
					elsewhere: { ...server("elsewhere"), platforms: [otherPlatform] },
				},
			}),
		),
	]);
	const child = Bun.spawn(
		[
			process.execPath,
			cli,
			"--mode",
			"rpc-ui",
			"--no-session",
			"--no-extensions",
			"--no-skills",
		],
		{
			cwd,
			env: {
				PATH: Bun.env.PATH,
				SystemRoot: Bun.env.SystemRoot,
				// A fresh HOME otherwise makes Bun write the entire SDK transpiler cache before RPC is ready.
				BUN_RUNTIME_TRANSPILER_CACHE_PATH: "0",
				TEMP: temp.path(),
				TMP: temp.path(),
				HOME: temp.path(),
				USERPROFILE: temp.path(),
				PI_CODING_AGENT_DIR: agent,
				PI_PROJECT_CONFIG_DIR: ".omp",
				PI_CONFIG_SOURCES: "native",
				PI_TEST_RUNTIME: "1",
				CI: "true",
				NO_COLOR: "1",
			},
			stdin: "pipe",
			stdout: "pipe",
			stderr: "pipe",
		},
	);
	const stderr = new Response(child.stderr).text();
	const readAbort = new AbortController();
	const lines = readLines(child.stdout, AbortSignal.any([readAbort.signal, AbortSignal.timeout(9_000)]))[
		Symbol.asyncIterator
	]();
	const decoder = new TextDecoder();
	let sequence = 0;
	let mcpChanges = 0;
	async function nextFrame(): Promise<{ type: string; id?: string }> {
		const { done, value } = await lines.next();
		if (done) throw new Error("RPC output closed");
		const frame = JSON.parse(decoder.decode(value)) as { type: string; id?: string };
		if (frame.type === "mcp_servers_changed") mcpChanges++;
		return frame;
	}
	async function rpc<C extends RpcCommand>(
		command: C,
	): Promise<Extract<RpcResponse, { command: C["type"]; success: true }>> {
		const id = String(++sequence);
		child.stdin.write(`${JSON.stringify({ ...command, id })}\n`);
		await child.stdin.flush();
		while (true) {
			const frame = await nextFrame();
			if (frame.type !== "response" || frame.id !== id) continue;
			const response = frame as RpcResponse;
			if (!response.success) throw new Error(`${command.type}: ${response.error}`);
			return response as Extract<RpcResponse, { command: C["type"]; success: true }>;
		}
	}
	async function mountedMarkers(): Promise<string[]> {
		const { data } = await rpc({ type: "get_active_tools" });
		return data.tools
			.filter(tool => tool.source === "mcp")
			.map(tool => tool.name)
			.sort();
	}
	async function expectMounted(name: string): Promise<void> {
		const marker = `mcp__${name}_marker`;
		while (true) {
			const before = mcpChanges;
			const tools = await mountedMarkers();
			if (tools.includes(marker)) {
				expect(tools).toEqual([marker]);
				return;
			}
			const { data } = await rpc({ type: "get_mcp_servers" });
			const server = data.servers.find(server => server.name === name);
			if (!server || server.status === "disconnected")
				throw new Error(`Expected ${name} to mount: ${JSON.stringify(server)}`);
			while (mcpChanges === before) await nextFrame();
		}
	}

	try {
		const paths = Object.keys(lsp).map(key => `lsp.${key}`);
		const values = Object.fromEntries(paths.map(key => [key, false]));
		const settings = (await rpc({ type: "get_settings", paths })).data;
		expect(settings.values).toEqual(values);
		const { data: schema } = await rpc({ type: "get_settings_schema" });
		for (const key of paths) {
			expect(settings.provenance?.[key]).toMatchObject({ layers: ["global"], globalValue: false });
			expect(schema.entries.find(entry => entry.path === key)).toMatchObject({
				value: false,
				provenance: { layers: ["global"], globalValue: false },
			});
		}
		expect((await rpc({ type: "set_setting", path: "lsp.localBinaries", value: false })).data).toMatchObject({
			value: false,
			provenance: { layers: ["global"], globalValue: false },
		});
		await expectMounted("alpha");
		const { data: initialMcp } = await rpc({ type: "get_mcp_servers" });
		expect(initialMcp.servers.find(server => server.name === "excluded")).toMatchObject({
			status: "disconnected",
			toolCount: 0,
		});
		expect(initialMcp.servers.find(server => server.name === "elsewhere")).toMatchObject({
			status: "disconnected",
			toolCount: 0,
			platformSkipReason: `configured for ${otherPlatform}, not ${process.platform}`,
		});
		expect(initialMcp.servers.find(server => server.name === "excluded")).not.toHaveProperty("platformSkipReason");

		const enabled = await rpc({ type: "mcp_action", action: "enable", name: "beta" });
		expect(enabled.data.status).toBe("disconnected");
		expect(await mountedMarkers()).toEqual(["mcp__alpha_marker"]);
		const added = await rpc({
			type: "mcp_add",
			name: "gamma",
			config: { transport: "stdio", command: process.execPath, args: [fixture], env: { SRV_NAME: "gamma" } },
		});
		expect(added.data.server).toMatchObject({ name: "gamma", status: "disconnected" });
		await expectMounted("alpha");
		await rpc({ type: "mcp_action", action: "remove", name: "gamma" });
		await expectMounted("alpha");

		await rpc({ type: "set_setting", path: "mcp.allowedServers", value: ["beta"] });
		await expectMounted("beta");
		await rpc({ type: "reload_plugins" });
		await expectMounted("beta");
	} catch (error) {
		child.kill();
		throw new Error(`${String(error)}\n${await stderr}`, { cause: error });
	} finally {
		readAbort.abort();
		child.stdin.end();
		await child.exited;
	}
}, 12_000);
