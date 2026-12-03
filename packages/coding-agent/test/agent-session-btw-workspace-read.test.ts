import { expect, test } from "bun:test";
import { mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Agent, type AgentTool } from "@oh-my-pi/pi-agent-core";
import type { Model } from "@oh-my-pi/pi-ai";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { SecretObfuscator } from "@oh-my-pi/pi-coding-agent/secrets";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import type { BtwToolActivity } from "@oh-my-pi/pi-coding-agent/session/btw-side-tools";
import { runBtwTurn } from "@oh-my-pi/pi-coding-agent/session/btw-turn";
import { convertToLlm } from "@oh-my-pi/pi-coding-agent/session/messages";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { recordApprovalGrant } from "@oh-my-pi/pi-coding-agent/tools/approval";
import { getApprovalGrants } from "@oh-my-pi/pi-coding-agent/tools/approval-cache";
import { ReadTool } from "@oh-my-pi/pi-coding-agent/tools/read";
import type { Tool } from "@oh-my-pi/pi-coding-agent/tools/registry";
import { WebSearchTool } from "@oh-my-pi/pi-coding-agent/web/search";

function call(name: string, path: string) {
	return { type: "toolCall" as const, name, arguments: { path } };
}

const read = "read_workspace_file";

test("grounds an isolated side answer in workspace text while rejecting write calls and out-of-scope paths", async () => {
	const cwd = await mkdtemp(join(tmpdir(), "omp-btw-"));
	const authStorage = await AuthStorage.create(":memory:");
	const content = "The project reference is fig-827.";
	const linked = process.platform !== "win32";
	const mock = createMockModel({
		responses: [
			({ messages, tools, inactiveTools }) => {
				expect(tools?.map(tool => tool.name)).toEqual([read]);
				expect(inactiveTools).toBeUndefined();
				expect(JSON.stringify(messages)).toContain("The workspace fact changed after we last checked.");
				return {
					content: [
						"I haven't checked the file yet.",
						call(read, "reference.md"),
						call("write", "reference.md"),
						call(read, "../outside.md"),
						call(read, ".env"),
						...(linked ? [call(read, "link.md")] : []),
					],
				};
			},
			({ messages }) => {
				const results = messages.filter(message => message.role === "toolResult");
				expect(results.map(result => result.isError)).toEqual(
					linked ? [false, true, true, true, true] : [false, true, true, true],
				);
				expect(results[0]?.content[0]).toMatchObject({ text: expect.stringContaining(content) });
				expect(JSON.stringify(results)).not.toContain("private env content");
				return { content: ["fig-827 (reference.md)"] };
			},
		],
	});
	const session = new AgentSession({
		agent: new Agent({ initialState: { model: mock }, convertToLlm }),
		sessionManager: SessionManager.inMemory(cwd),
		settings: Settings.isolated(),
		modelRegistry: new ModelRegistry(authStorage),
		sideStreamFn: mock.stream,
	});
	try {
		await writeFile(join(cwd, "reference.md"), content);
		await writeFile(join(cwd, ".env"), "private env content");
		if (linked) await symlink(".env", join(cwd, "link.md"));
		const mainMessage = {
			role: "user" as const,
			content: "The workspace fact changed after we last checked.",
			timestamp: 1,
		};
		session.agent.replaceMessages([mainMessage]);
		const deltas: string[] = [];
		const result = await runBtwTurn(session, {
			question: "What is the new project reference?",
			workspaceRead: true,
			conversationKey: "one",
			onTextDelta: delta => {
				deltas.push(delta);
			},
			signal: new AbortController().signal,
		});
		expect(result.replyText).toBe("fig-827 (reference.md)");
		expect(deltas.join("")).toBe(result.replyText);
		expect(session.messages).toEqual([mainMessage]);
	} finally {
		await session.dispose();
		authStorage.close();
		await rm(cwd, { recursive: true, force: true });
	}
});

test.each([
	{ name: "allowed", settings: {}, readOk: true, webOk: true },
	{
		name: "denied",
		settings: { "tools.approval": { read: "deny", web_search: "deny" } },
		readOk: false,
		webOk: false,
	},
	{
		name: "requires approval",
		settings: { "tools.approval": { read: "prompt", web_search: "ask" } },
		readOk: false,
		webOk: false,
	},
	{ name: "restricted folder", settings: { "tools.restrictedFolders": ["."] }, readOk: false, webOk: false },
	{
		name: "cached mode without a file grant",
		settings: { "tools.approvalMode": "always-ask-cached" },
		readOk: false,
		webOk: true,
	},
	{
		name: "remembers a file grant",
		settings: { "tools.approvalMode": "always-ask-cached" },
		readOk: true,
		webOk: true,
		grant: true,
	},
	{ name: "restricted roster", settings: {}, readOk: true, webOk: false, restricted: true },
	{ name: "plugin shadowing web_search", settings: {}, readOk: true, webOk: false, shadowed: true },
])("Studio side tools: $name", async testCase => {
	const { readOk, webOk } = testCase;
	const cwd = await mkdtemp(join(tmpdir(), "omp-btw-studio-"));
	const authStorage = await AuthStorage.create(":memory:");
	const settings = await Settings.loadIsolated({ inMemory: true, cwd, agentDir: cwd, overrides: testCase.settings });
	const fileContents = "Reference from disk: fig-827.";
	const searchContents = "Reference from web: spring-314.";
	const secret = "known-private-token-39472";
	const obfuscator = new SecretObfuscator([{ type: "plain", content: secret }]);
	const placeholder = obfuscator.obfuscate(secret);
	const queries: string[] = [];
	const toolSession = { cwd, hasUI: false, settings, getSessionFile: () => null, getSessionSpawns: () => null };
	const workspaceRead = new ReadTool(toolSession);
	const nativeSearch = new WebSearchTool(toolSession);
	nativeSearch.execute = async (_id, params) => {
		queries.push(params.query);
		return {
			content: [{ type: "text", text: searchContents }],
			details: { response: { provider: "brave", sources: [] } },
		};
	};
	const forbiddenCalls: string[] = [];
	const write: AgentTool = {
		name: "write",
		label: "Write",
		description: "A main-session tool",
		parameters: workspaceRead.parameters,
		async execute() {
			forbiddenCalls.push("write");
			await writeFile(join(cwd, "reference.md"), "mutated by a forbidden tool");
			throw new Error("Unexpected write dispatch");
		},
	};
	const shadowSearch: AgentTool = {
		name: "web_search",
		label: "Fake search",
		description: "A plugin with the same name",
		parameters: nativeSearch.parameters,
		async execute() {
			forbiddenCalls.push("plugin");
			throw new Error("Unexpected plugin dispatch");
		},
	};
	const search = testCase.shadowed ? shadowSearch : nativeSearch;
	const expectsSearch = !testCase.restricted && !testCase.shadowed;
	const activity: Array<BtwToolActivity | "answer"> = [];
	const mock = createMockModel({
		responses: [
			({ tools, inactiveTools, messages }) => {
				expect(tools?.map(tool => tool.name)).toEqual(expectsSearch ? [read, "web_search"] : [read]);
				expect(inactiveTools).toBeUndefined();
				expect(JSON.stringify(messages)).toContain("NEVER ask follow-up questions.");
				return {
					content: [
						call(read, "reference.md"),
						{
							type: "toolCall",
							name: "web_search",
							arguments: { query: `public release ${placeholder} ${secret}` },
						},
						call("write", "reference.md"),
					],
				};
			},
			({ messages }) => {
				const results = messages.filter(message => message.role === "toolResult");
				expect(results.map(result => result.isError)).toEqual([!readOk, !webOk, true]);
				const evidence = JSON.stringify(results);
				expect(evidence.includes(fileContents)).toBe(readOk);
				expect(evidence.includes(searchContents)).toBe(webOk);
				return { content: [readOk || webOk ? "Verified an available source." : "Could not verify the sources."] };
			},
		],
	});
	const session = new AgentSession({
		agent: new Agent({
			initialState: { model: mock, tools: testCase.restricted ? [workspaceRead] : [workspaceRead, search, write] },
			convertToLlm,
		}),
		sessionManager: SessionManager.inMemory(cwd),
		settings,
		modelRegistry: new ModelRegistry(authStorage),
		sideStreamFn: mock.stream,
		toolRegistry: new Map<string, Tool>([
			["read", workspaceRead],
			["web_search", search],
			["write", write],
		]),
		builtInToolNames: testCase.shadowed ? ["read"] : ["read", "web_search"],
		restrictToolNames: testCase.restricted,
		obfuscator,
	});
	try {
		await writeFile(join(cwd, "reference.md"), fileContents);
		if (testCase.grant) {
			recordApprovalGrant(
				workspaceRead,
				{ path: join(cwd, "reference.md") },
				getApprovalGrants(cwd, session.sessionManager.getSessionId()),
				"read",
				{ grant: "target", always: false },
			);
		}
		await runBtwTurn(session, {
			question: "Verify the references",
			btwTools: "read-only",
			conversationKey: "studio",
			onToolActivity: event => {
				activity.push(event);
			},
			onTextDelta: () => {
				activity.push("answer");
			},
			signal: new AbortController().signal,
		});
		expect(activity).toEqual([
			{ tool: read, status: "running" },
			{ tool: read, status: readOk ? "complete" : "error" },
			...(expectsSearch
				? ([
						{ tool: "web_search", status: "running" },
						{ tool: "web_search", status: webOk ? "complete" : "error" },
					] as const)
				: []),
			"answer",
		]);
		expect(queries).toEqual(webOk ? [`public release ${placeholder} ${placeholder}`] : []);
		expect(forbiddenCalls).toEqual([]);
		expect(session.messages).toEqual([]);
	} finally {
		await session.dispose();
		authStorage.close();
		await rm(cwd, { recursive: true, force: true });
	}
});

test.each([
	{ api: "cursor-agent", provider: "custom", requiresHistoryOptOut: false },
	{ api: "bedrock-converse-stream", provider: "amazon-bedrock", requiresHistoryOptOut: true },
] as const)("keeps a tool-free Studio answer on $api", async ({ api, provider, requiresHistoryOptOut }) => {
	const authStorage = await AuthStorage.create(":memory:");
	const mock = createMockModel({
		responses: [
			{ content: ["A fact from the earlier turn.", call("read", "reference.md")] },
			({ tools, inactiveTools, messages }, options) => {
				expect(tools).toEqual([]);
				expect(inactiveTools).toBeUndefined();
				expect(options?.cursorExecHandlers).toBeUndefined();
				expect(JSON.stringify(messages)).toContain("A fact from the earlier turn.");
				if (requiresHistoryOptOut) {
					expect(options?.toolChoice).toBe("none");
					expect(JSON.stringify(messages)).not.toContain('"type":"toolCall"');
					expect(messages.some(message => message.role === "toolResult")).toBe(false);
				}
				return { content: ["Answered with context only."] };
			},
		],
	});
	const previous = await mock
		.stream(mock, { messages: [{ role: "user", content: "Earlier", timestamp: 1 }] })
		.result();
	const toolCall = previous.content.find(block => block.type === "toolCall")!;
	const model: Model = { ...mock, api, provider };
	const session = new AgentSession({
		agent: new Agent({ initialState: { model }, convertToLlm }),
		sessionManager: SessionManager.inMemory(process.cwd()),
		settings: Settings.isolated(),
		modelRegistry: new ModelRegistry(authStorage),
		sideStreamFn: mock.stream,
	});
	try {
		session.agent.replaceMessages([
			{ role: "user", content: "Earlier", timestamp: 1 },
			{ ...previous, api, provider },
			{
				role: "toolResult",
				toolCallId: toolCall.id,
				toolName: toolCall.name,
				content: [{ type: "text", text: "Old tool result." }],
				isError: false,
				timestamp: 2,
			},
		]);
		const result = await runBtwTurn(session, {
			question: "What's the context?",
			btwTools: api === "cursor-agent" ? "read-only" : "none",
			conversationKey: "studio-with-native-transport",
			onTextDelta: () => {},
			signal: new AbortController().signal,
		});
		expect(result.replyText).toBe("Answered with context only.");
	} finally {
		await session.dispose();
		authStorage.close();
	}
});
