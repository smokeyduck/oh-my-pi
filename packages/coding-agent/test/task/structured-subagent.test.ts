import { afterEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { type JudgmentResult, tokenUsage } from "@oh-my-pi/pi-ai";
import { unregisterCustomApis } from "@oh-my-pi/pi-ai/api-registry";
import { createMockModel, registerMockApi } from "@oh-my-pi/pi-ai/providers/mock";
import { Effort } from "@oh-my-pi/pi-catalog/effort";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import {
	disableProvider,
	enableProvider,
	getDisabledProviders,
	isProviderEnabled,
	setDisabledProviders,
} from "@oh-my-pi/pi-coding-agent/capability";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { parseModelPattern } from "@oh-my-pi/pi-coding-agent/config/model-resolver";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { cfgEvalToolsEnabled } from "@oh-my-pi/pi-coding-agent/eval/settings";
import type { BeforeSubagentSpawnEvent } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/types";
import {
	artifactsDirsFromRegistry,
	resetRegisteredArtifactDirsForTests,
} from "@oh-my-pi/pi-coding-agent/internal-urls/registry-helpers";
import * as judgment from "@oh-my-pi/pi-coding-agent/judgment";
import * as planHandoff from "@oh-my-pi/pi-coding-agent/plan-mode/plan-handoff";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { AgentStorage } from "@oh-my-pi/pi-coding-agent/session/agent-storage";
import * as sdkModule from "@oh-my-pi/pi-coding-agent/sdk";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { cfgRetryModelFallback } from "@oh-my-pi/pi-coding-agent/session/settings";
import * as discoveryModule from "@oh-my-pi/pi-coding-agent/task/discovery";
import { createEvalCustomTools } from "@oh-my-pi/pi-coding-agent/task/eval-tools";
import * as executorModule from "@oh-my-pi/pi-coding-agent/task/executor";
import * as isolationRunner from "@oh-my-pi/pi-coding-agent/task/isolation-runner";
import { resolveJudgedModelRoute } from "@oh-my-pi/pi-coding-agent/task/judge-routing";
import {
	type SubagentRoutingPayload,
	TASK_SUBAGENT_ROUTING_CHANNEL,
} from "@oh-my-pi/pi-coding-agent/task/session-observer-registry";
import { cfgTaskEnableEffort, cfgTaskPerCallModelAllow } from "@oh-my-pi/pi-coding-agent/task/settings";
import {
	buildStructuredSubagentRecoveryHint,
	resolveEffectiveSubagentPolicy,
	runStructuredSubagent,
	StructuredSubagentError,
	type StructuredSubagentRequest,
} from "@oh-my-pi/pi-coding-agent/task/structured-subagent";
import type { AgentDefinition } from "@oh-my-pi/pi-coding-agent/task/types";
import type { AgentProgress, SingleResult } from "@oh-my-pi/pi-coding-agent/task/task-details";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { EventBus } from "@oh-my-pi/pi-coding-agent/utils/event-bus";
import { TempDir } from "@oh-my-pi/pi-utils";
import { liveAfterGc } from "../helpers/gc";

type Request = Partial<StructuredSubagentRequest>;
type Config = Record<string, unknown>;

const AGENT: AgentDefinition = {
	name: "worker",
	description: "Test worker",
	systemPrompt: "Do the assigned work.",
	source: "bundled",
	tools: ["read", "write", "ast_grep"],
	output: { type: "object", properties: { agent: { type: "boolean" } } },
};
const GPT = "openai/gpt-4o";

interface SessionOptions {
	cwd?: string;
	/** Loaded settings; otherwise isolated settings built from `config`. */
	settings?: Settings;
	config?: Config;
	planMode?: boolean;
	outputSchema?: unknown;
	outputSchemaMode?: "strict";
	sessionAgents?: readonly AgentDefinition[];
}

function session(options: SessionOptions = {}): ToolSession {
	return {
		cwd: options.cwd ?? "/tmp",
		hasUI: false,
		outputSchema: options.outputSchema,
		outputSchemaMode: options.outputSchemaMode,
		settings:
			options.settings ??
			Settings.isolated({
				"task.maxRecursionDepth": 2,
				"task.isolation.enabled": false,
				"isolation.backend": "rcopy",
				"task.enableLsp": true,
				...options.config,
			}),
		getSessionFile: () => null,
		getSessionSpawns: () => "*",
		getSessionAgents: () => options.sessionAgents ?? [],
		getPlanModeState: () => (options.planMode ? { enabled: true } : undefined),
	} as unknown as ToolSession;
}

function request(overrides: Request = {}): StructuredSubagentRequest {
	return {
		session: session(),
		invocationKind: "task",
		assignment: "Inspect the target.",
		agent: "worker",
		...overrides,
	};
}

function result(): SingleResult {
	return {
		index: 0,
		id: "Worker",
		agent: "worker",
		agentSource: "bundled",
		task: "Inspect the target.",
		exitCode: 0,
		output: '{"ok":true}',
		stderr: "",
		truncated: false,
		durationMs: 1,
		tokens: 0,
		requests: 1,
	};
}

function mockDiscovery(agent: AgentDefinition = AGENT): void {
	vi.spyOn(discoveryModule, "discoverAgents").mockResolvedValue({ agents: [agent], projectAgentsDir: null });
}

/** Records every executor dispatch and settles it with `result()` plus `patch`. */
function captureDispatch(patch: Partial<SingleResult> = {}): executorModule.ExecutorOptions[] {
	const dispatched: executorModule.ExecutorOptions[] = [];
	vi.spyOn(executorModule, "runSubprocess").mockImplementation(async options => {
		dispatched.push(options);
		return { ...result(), ...patch };
	});
	return dispatched;
}

const leased: string[] = [];
/** Runs a retained invocation; its artifacts are removed after the test. */
async function settle(overrides: Request = {}) {
	const settled = await runStructuredSubagent(request({ retainArtifacts: true, ...overrides }));
	leased.push(settled.artifactsDir);
	return settled;
}

const isolated = (config: Config = {}): Request => ({
	session: session({ config: { "task.isolation.enabled": true, ...config } }),
	isolation: { requested: true },
});

/** Stubs isolated execution; returns a getter for the artifacts dir the run was given. */
function mockIsolatedRun(patch: Partial<SingleResult>): () => string | undefined {
	let artifactsDir: string | undefined;
	vi.spyOn(isolationRunner, "prepareIsolationContext").mockResolvedValue({ repoRoot: "/tmp" } as never);
	vi.spyOn(isolationRunner, "runIsolatedSubprocess").mockImplementation(async ({ baseOptions }) => {
		artifactsDir = baseOptions.artifactsDir;
		return { ...result(), ...patch };
	});
	return () => artifactsDir;
}

/** Settings loaded from a temp agent dir (initial `config.yml` = `agentConfig`) for a temp project. */
async function liveSettings(agentConfig = "{}\n") {
	const root = await fs.mkdtemp(path.join(os.tmpdir(), "omp-structured-live-"));
	const projectDir = path.join(root, "project");
	const agentDir = path.join(root, "agent");
	const configPath = path.join(agentDir, "config.yml");
	await fs.mkdir(projectDir, { recursive: true });
	await Bun.write(configPath, agentConfig);
	const settings = await Settings.loadIsolated({ cwd: projectDir, agentDir });
	return {
		settings,
		projectDir,
		configPath,
		async [Symbol.asyncDispose]() {
			settings.cancelPendingSaves();
			// `Settings.loadIsolated` opened `<agentDir>/agent.db`; Windows cannot delete it while open.
			AgentStorage.close();
			await fs.rm(root, { recursive: true, force: true });
		},
	};
}

afterEach(async () => {
	vi.restoreAllMocks();
	resetRegisteredArtifactDirsForTests();
	await Promise.all(leased.splice(0).map(dir => fs.rm(dir, { recursive: true, force: true })));
});

describe("structured subagent policy", () => {
	interface PolicyCase {
		agent?: Partial<AgentDefinition>;
		session?: SessionOptions;
		call?: Request;
	}
	const resolvePolicy = ({ agent, session: options, call }: PolicyCase) => {
		mockDiscovery({ ...AGENT, ...agent });
		return resolveEffectiveSubagentPolicy(request({ session: session(options), ...call }));
	};
	const tagged = { sessionAgents: [{ ...AGENT, name: "m1", model: ["a/x"] }] };
	const AX = { agent: { name: "m1" }, modelOverride: ["a/x"] };
	const BY = { name: "m1", model: ["b/y"] };
	const config = (settings: Config): PolicyCase => ({ session: { config: settings } });
	const tier = (overrides: Config) => config({ "task.agentServiceTierOverrides": overrides });
	const threshold = (overrides: Config) => config({ "task.agentCompactionThresholdOverrides": overrides });
	const retention = (overrides: Config) => config({ "task.agentCacheRetentionOverrides": overrides });
	const ROLES = { request: GPT, override: GPT, definition: GPT };
	/** The agent selects `model` (default `@definition`); every role alias resolves to GPT. */
	const roles = (call: Request, settings: Config = {}, model = "@definition"): PolicyCase => ({
		agent: { model: [model] },
		session: { config: { modelRoles: ROLES, ...settings } },
		call,
	});
	const override = (worker: string) => ({ "task.agentModelOverrides": { worker } });
	const EMPTY_ALIAS = { ...override("@empty"), modelRoles: { ...ROLES, empty: "" } };
	const DEFINITION = { modelRole: "definition", modelOverride: [GPT] };
	const NO_APPLY = { "task.isolation.apply": false };
	const effortAgents = [
		{ ...AGENT, name: "m1", model: ["mock/x:high"], thinkingLevel: Effort.High },
		{ ...AGENT, name: "m2", model: ["mock/x"], thinkingLevel: Effort.Medium },
	];
	const effort = (agent: string): PolicyCase => ({
		session: { sessionAgents: effortAgents },
		call: { agent, effort: "hi" },
	});
	const inherited = { outputSchema: { session: true } };
	const callerSchema = { type: "object", properties: { caller: { type: "string" } } };
	const strictCaller = { outputSchema: callerSchema, schemaMode: "strict" } as const;
	const PERCENT_80 = { thresholdPercent: 80, thresholdTokens: -1 };
	const PERMISSIVE_AGENT = { source: "agent", mode: "permissive" };

	it.each<[string, PolicyCase, object]>([
		["a tagged agent (task)", { session: tagged, call: { agent: "m1" } }, AX],
		["a tagged agent (eval)", { session: tagged, call: { agent: "m1", invocationKind: "eval" } }, AX],
		["discovered over tagged", { agent: BY, session: tagged, call: { agent: "m1" } }, { modelOverride: ["b/y"] }],
		["an exact service tier", tier({ worker: "priority" }), { serviceTierOverride: "priority" }],
		["no tier for another case", tier({ Worker: "priority" }), { serviceTierOverride: undefined }],
		["an exact threshold", threshold({ worker: "80%", task: 90000 }), { compactionThresholdOverride: PERCENT_80 }],
		["no threshold for another case", threshold({ Worker: "80%" }), { compactionThresholdOverride: undefined }],
		["no threshold from the task key", threshold({ task: 90000 }), { compactionThresholdOverride: undefined }],
		["an exact cache retention", retention({ worker: "short", task: "none" }), { cacheRetentionOverride: "short" }],
		["no cache retention for another case", retention({ Worker: "short" }), { cacheRetentionOverride: undefined }],
		["role: request alias first", roles({ model: "@request" }, override("@override")), { modelRole: "request" }],
		["role: override alias next", roles({}, override("@override")), { modelRole: "override" }],
		["no role: concrete override", roles({}, override(GPT)), { modelRole: undefined }],
		["no role: explicit selector", roles({ model: GPT }), { modelRole: undefined }],
		["role: definition alias", roles({}), DEFINITION],
		["role: definition past an empty selector", roles({ model: "" }), DEFINITION],
		["role: definition past an empty override", roles({}, override("")), DEFINITION],
		["role: definition past an empty alias", roles({}, EMPTY_ALIAS), DEFINITION],
		["role: suffixed alias", roles({}, {}, "@definition:high"), { modelRole: "definition" }],
		["auto-apply (task)", { call: isolated() }, { applyChanges: true }],
		["capture when apply is off", { call: isolated(NO_APPLY) }, { applyChanges: false }],
		["auto-apply (eval)", { call: { ...isolated(NO_APPLY), invocationKind: "eval" } }, { applyChanges: true }],
		["no effort hint for a level-tagged agent", effort("m1"), { effort: undefined }],
		["the effort hint for others", effort("m2"), { effort: "hi" }],
		[
			"read-only tools without LSP or IRC in plan mode",
			{ session: { planMode: true }, call: { enableLsp: true, enableIrc: true } },
			{
				effectiveAgent: { tools: ["read", "grep", "glob", "web_search", "ast_grep"], spawns: undefined },
				enableLsp: false,
				enableIrc: false,
			},
		],
		[
			"the caller schema first",
			{ session: inherited, call: strictCaller },
			{ schema: { schema: callerSchema, source: "caller", mode: "strict", outputSchemaOverridesAgent: true } },
		],
		["the agent schema next", { session: inherited }, { schema: { source: "agent", schema: AGENT.output } }],
		[
			"the inherited session schema and mode last",
			{ agent: { output: undefined }, session: { ...inherited, outputSchemaMode: "strict" } },
			{ schema: { source: "session", mode: "strict", outputSchemaOverridesAgent: false } },
		],
		["an invalid agent schema permissively", { agent: { output: false } }, { schema: PERMISSIVE_AGENT }],
		["no result contract when the caller opts out", { call: { structured: false } }, { structured: false }],
		[
			"the agent's own contract when it opts in past the caller",
			{ agent: { structured: true }, call: { structured: false } },
			{ structured: true, schema: { source: "agent", schema: AGENT.output } },
		],
	])("resolves %s", async (_name, policyCase, expected) => {
		expect(await resolvePolicy(policyCase)).toMatchObject(expected);
	});

	it.each<[string, PolicyCase, string]>([
		[
			"an untagged pseudonym",
			{ session: tagged, call: { agent: "m9" } },
			'Unknown agent "m9". Available: worker, m1',
		],
		[
			"an invalid schema under inherited strict mode",
			{ agent: { output: undefined }, session: { outputSchema: false, outputSchemaMode: "strict" } },
			"Invalid strict effective output schema: boolean false schema rejects all outputs",
		],
	])("rejects %s", async (_name, policyCase, message) => {
		await expect(resolvePolicy(policyCase)).rejects.toThrow(message);
	});

	it("rescans agents when a plugin provider is disabled while an earlier discovery is in flight", async () => {
		const previouslyDisabled = getDisabledProviders();
		enableProvider("omp-plugins");
		const firstEntered = Promise.withResolvers<void>();
		const releaseFirst = Promise.withResolvers<void>();
		let scans = 0;
		vi.spyOn(discoveryModule, "discoverAgents").mockImplementation(async () => {
			const pluginsEnabled = isProviderEnabled("omp-plugins");
			if (++scans === 1) {
				firstEntered.resolve();
				await releaseFirst.promise;
			}
			const agents = pluginsEnabled ? [AGENT, { ...AGENT, name: "plugin-worker" }] : [AGENT];
			return { agents, projectAgentsDir: null };
		});
		try {
			const first = resolveEffectiveSubagentPolicy(request({ agent: "plugin-worker" }));
			await firstEntered.promise;
			disableProvider("omp-plugins");
			const second = resolveEffectiveSubagentPolicy(request({ agent: "plugin-worker" }));
			releaseFirst.resolve();

			expect((await first).agent.name).toBe("plugin-worker");
			await expect(second).rejects.toThrow('Unknown agent "plugin-worker"');
		} finally {
			setDisabledProviders(previouslyDisabled);
		}
	});

	it("rejects recursion, plan-mode isolation controls, and plan-mode eval tools before discovery", async () => {
		const discover = vi.spyOn(discoveryModule, "discoverAgents");
		const previous = Bun.env.PI_BLOCKED_AGENT;
		Bun.env.PI_BLOCKED_AGENT = "worker";
		try {
			for (const invocationKind of ["task", "eval"] as const) {
				const error = await resolveEffectiveSubagentPolicy(request({ invocationKind })).catch((e: unknown) => e);
				expect(error).toBeInstanceOf(StructuredSubagentError);
				expect((error as Error).message).toBe(
					"Cannot spawn worker agent from within itself (recursion prevention). Use a different agent type.",
				);
			}
		} finally {
			if (previous === undefined) delete Bun.env.PI_BLOCKED_AGENT;
			else Bun.env.PI_BLOCKED_AGENT = previous;
		}

		const planSession = session({ planMode: true });
		await expect(
			resolveEffectiveSubagentPolicy(request({ session: planSession, isolation: { requested: false } })),
		).rejects.toThrow("isolation, apply, and merge controls are unavailable in plan mode");
		cfgEvalToolsEnabled.set(planSession.settings, true);
		const parameters = { type: "object", properties: {} };
		const descriptor = { name: "word_count", description: "Count words", parameters, language: "python" as const };
		const customTools = createEvalCustomTools(planSession, [descriptor]);
		await expect(resolveEffectiveSubagentPolicy(request({ session: planSession, customTools }))).rejects.toThrow(
			"Eval-defined tools are unavailable in plan mode.",
		);
		expect(discover).not.toHaveBeenCalled();
	});

	it("reloads project task, retry, and service-tier policy before each launch", async () => {
		await using live = await liveSettings("task:\n  enableEffort: true\nretry:\n  modelFallback: true\n");
		await Bun.write(
			path.join(live.projectDir, ".omp", "config.yml"),
			"task:\n  agentModelOverrides:\n    hot-worker: xai-oauth/grok-4.6:medium\n  enableEffort: false\nretry:\n  modelFallback: false\n",
		);
		await Bun.write(
			path.join(live.projectDir, ".omp", "agents", "hot-worker.md"),
			"---\nname: hot-worker\ndescription: Newly added worker.\nmodel: openai/gpt-4o\n---\n\nInspect the assignment.\n",
		);
		const liveSession = session({ cwd: live.projectDir, settings: live.settings });

		const policy = await resolveEffectiveSubagentPolicy(request({ session: liveSession, agent: "hot-worker" }));

		expect(policy.modelOverride).toEqual(["xai-oauth/grok-4.6:medium"]);
		expect(cfgTaskEnableEffort.get(live.settings)).toBe(false);
		expect(cfgRetryModelFallback.get(live.settings)).toBe(false);
		mockDiscovery();
		for (const tier of ["priority", "none"] as const) {
			await Bun.write(live.configPath, `task:\n  agentServiceTierOverrides:\n    worker: ${tier}\n`);
			const reloaded = await resolveEffectiveSubagentPolicy(request({ session: liveSession }));
			expect(reloaded.serviceTierOverride).toBe(tier);
		}
	});
});

describe("structured subagent dispatch", () => {
	it("forwards parent-authorized model agents and drops the effort hint of a level-tagged one", async () => {
		mockDiscovery();
		const inheritedAgent: AgentDefinition = { ...AGENT, name: "m1", model: ["b/y:high"], thinkingLevel: Effort.High };
		const dispatched = captureDispatch();
		await settle({ session: session({ sessionAgents: [inheritedAgent] }), agent: "m1", effort: "hi" });

		expect(dispatched[0]).toMatchObject({ inheritedSessionAgents: [inheritedAgent], thinkingLevel: Effort.High });
		expect(dispatched[0]?.effort).toBeUndefined();
	});

	it("holds the parent on an inline child until it settles, but not on a detached one", async () => {
		mockDiscovery();
		const awaits = AgentRegistry.global().awaits;
		const heldDuringRun: boolean[] = [];
		const childIds: string[] = [];
		vi.spyOn(executorModule, "runSubprocess").mockImplementation(async options => {
			childIds.push(options.id);
			heldDuringRun.push(awaits.blocksOn("Main", options.id, Date.now()));
			return result();
		});

		await settle({ detached: false });
		await settle({ detached: true });

		expect(heldDuringRun).toEqual([true, false]);
		expect(awaits.blocksOn("Main", childIds[0]!, 0)).toBe(false);
	});

	it("normalizes a lone step without stepping, steps several, and keeps spawn handles out of the HUD", async () => {
		mockDiscovery();
		const dispatched = captureDispatch();
		await settle({ steps: ["# Target\r\nsrc/a.ts\n"], identity: { id: "AuthLoader", label: "AuthLoader" } });
		await settle({ steps: ["Add the parser.", "Wire it in."] });
		await settle({ invocationKind: "eval", identity: { label: "Refactor the auth flow" } });

		expect(dispatched[0]).toMatchObject({ task: "# Target\nsrc/a.ts", id: "AuthLoader" });
		expect(dispatched[0]?.steps).toBeUndefined();
		expect(dispatched[0]?.description).toBeUndefined();
		expect(dispatched[1]?.steps).toHaveLength(2);
		expect(dispatched[2]?.description).toBe("Refactor the auth flow");
	});

	describe("native Judge routing at before_subagent_spawn", () => {
		const fast = createMockModel({ id: "fast" });
		const strong = createMockModel({ id: "strong" });
		const outside = createMockModel({ provider: "outside", id: "strong" });
		const notApproved = createMockModel({ id: "catalog-only" });
		const image = { ...createMockModel({ id: "image" }), kind: "image" as const };
		const chat = [fast, strong, outside, notApproved];
		const catalog = [...chat, image];

		function routingSession(overrides: Record<string, unknown> = {}): ToolSession {
			return Object.assign(
				session({
					settings: Settings.isolated({
						"task.judgeRouting": true,
						modelRoles: {
							routefast: "mock/fast",
							routestrong: "mock/strong",
							outside: "outside/strong",
							other: "mock/image",
						},
						...overrides,
					}),
				}),
				{
					getActiveModel: () => fast,
					getActiveModelString: () => "mock/fast",
					modelRegistry: {
						getAll: () => catalog,
						getAvailable: (kind?: string) => (kind === "all" ? catalog : chat),
						isSelectorSuppressed: () => false,
					},
				},
			);
		}

		function choice(label: string, api = "typesafe"): JudgmentResult {
			return {
				api,
				provider: "typesafe",
				model: "jev-fixture",
				answers: { route: { type: "choice", choice: label, probabilities: { [label]: 1 }, confidence: 1 } },
				usage: tokenUsage(0, 0),
			};
		}

		it("keeps scout @smol and reviewer @slow as the baseline, but judges each child independently", async () => {
			vi.spyOn(discoveryModule, "discoverAgents").mockResolvedValue({
				agents: [
					{ ...AGENT, name: "scout", model: ["@smol"] },
					{ ...AGENT, name: "reviewer", model: ["@slow"] },
				],
				projectAgentsDir: null,
			});
			const assignments = ["Trace an intermittent cross-module race.", "Check the presence of the license header."];
			const childSession = routingSession();
			const spawn = vi.fn(async (_event: BeforeSubagentSpawnEvent) => undefined);
			childSession.emitBeforeSubagentSpawn = spawn;
			vi.spyOn(judgment, "hasNativeJudge").mockReturnValue(true);
			const judge = vi.spyOn(judgment, "judgeNatively").mockImplementation(async (_purpose, input) => {
				const state = input.state;
				const target =
					state && typeof state === "object" && "assignment" in state && state.assignment === assignments[0]
						? "mock/strong"
						: "mock/fast";
				const route = input.questions.route;
				const label =
					route?.type === "choice"
						? Object.keys(route.criteria).find(key => route.criteria[key]?.includes(`(${target})`))
						: undefined;
				return choice(label ?? "keep") as never;
			});
			const run = vi.spyOn(executorModule, "runSubprocess").mockImplementation(async () => result());
			const requests = ["scout", "reviewer"].map((agent, index) =>
				request({
					session: childSession,
					agent,
					assignment: assignments[index],
					index,
					context: "private shared context",
				}),
			);
			const baseline = await Promise.all(requests.map(resolveEffectiveSubagentPolicy));
			expect(baseline.map(policy => policy.modelRole)).toEqual(["smol", "slow"]);
			expect(baseline[0].modelOverride).not.toEqual(baseline[1].modelOverride);
			expect(judge).not.toHaveBeenCalled();
			const settled = await Promise.all(requests.map(runStructuredSubagent));
			const routes = settled.map(({ policy }) => policy.judgedModelRoute!);
			expect(routes.map(route => route.selector)).toEqual(["mock/strong", "mock/fast"]);
			expect(routes.map(route => resolveJudgedModelRoute(route, childSession.modelRegistry!)?.id)).toEqual([
				"strong",
				"fast",
			]);
			expect(spawn).toHaveBeenCalledTimes(2);
			expect(run).toHaveBeenCalledTimes(2);
			expect(judge).toHaveBeenCalledTimes(2);
			for (const [, input] of judge.mock.calls) {
				expect(Object.keys(input.state ?? {})).toEqual(["assignment", "agent", "normalRole"]);
				expect(JSON.stringify(input)).not.toMatch(/private shared context|mock\/catalog-only|mock\/image/);
			}
			// Revoking a route after judgment cannot redirect that selection to a fuzzy match.
			cfgTaskPerCallModelAllow.override(childSession.settings, ["mock/fast"]);
			expect(resolveJudgedModelRoute(routes[0], childSession.modelRegistry!)).toBeUndefined();
		});

		it("reports the backend and exact selected model only when the executor can apply it", async () => {
			const root = await fs.mkdtemp(path.join(os.tmpdir(), "omp-judged-route-"));
			const authStorage = await AuthStorage.create(":memory:");
			authStorage.keys.setRuntime("mock", "test-key");
			const sourceId = "structured-subagent-judged-route";
			registerMockApi(sourceId);
			const modelRegistry = new ModelRegistry(authStorage, path.join(root, "models.yml"));
			const models = ["fast", "strong"].map(id => createMockModel({ id, handler: () => ({ content: ["Review complete."] }) }));
			const find = modelRegistry.find.bind(modelRegistry);
			modelRegistry.find = (provider, id) =>
				models.find(model => model.provider === provider && model.id === id) ?? find(provider, id);
			modelRegistry.getAvailable = () => models;
			mockDiscovery({ ...AGENT, tools: ["read"] });
			vi.spyOn(judgment, "hasNativeJudge").mockReturnValue(true);
			const judge = vi.spyOn(judgment, "judgeNatively");
			try {
				for (const { api, id, detached, revoke, expected } of [
					{
						api: "typesafe",
						id: "JevInline",
						detached: false,
						revoke: false,
						expected: { status: "selected", source: "jev", model: "mock/strong" },
					},
					{
						api: "anthropic-messages",
						id: "JudgeDetached",
						detached: true,
						revoke: false,
						expected: { status: "selected", source: "judge", model: "mock/strong" },
					},
					{ api: "typesafe", id: "JevRevoked", detached: false, revoke: true, expected: { status: "kept" } },
				] as const) {
					const parent = Object.assign(routingSession({ "task.workerThreads": 0 }), {
						cwd: root,
						authStorage,
						modelRegistry,
						restrictToolNames: true,
						enableMCP: false,
						enableLsp: false,
						enableIrc: false,
					});
					const observed: AgentProgress["modelRouting"][] = [];
					let releaseArtifacts: (() => Promise<void>) | undefined;
					let routingWhenCalled: AgentProgress["modelRouting"];
					judge.mockImplementationOnce(async (_purpose, input) => {
						routingWhenCalled = observed.at(-1);
						const route = input.questions.route;
						const label =
							route?.type === "choice"
								? Object.keys(route.criteria).find(key => route.criteria[key]?.includes("(mock/strong)"))
								: undefined;
						if (revoke) cfgTaskPerCallModelAllow.override(parent.settings, ["mock/fast"]);
						return choice(label ?? "keep", api) as never;
					});
					try {
						const settled = await runStructuredSubagent(
							request({
								session: parent,
								identity: { id },
								detached,
								structured: false,
								keepAlive: false,
								onProgress: progress => observed.push(progress.modelRouting),
								onArtifactsRetained: cleanup => {
									releaseArtifacts = cleanup;
								},
							}),
						);
						expect(routingWhenCalled).toEqual({ status: "selecting" });
						expect(observed.at(-1)).toEqual(expected);
						expect(settled.result.modelRouting).toEqual(expected);
						expect(settled.result.exitCode, settled.result.error ?? settled.result.stderr).toBe(0);
						expect(settled.result.resolvedModelIdentity).toBe(revoke ? "mock/fast" : "mock/strong");
					} finally {
						await AgentRegistry.global().get(id)?.session?.dispose();
						AgentRegistry.global().unregister(id);
						await releaseArtifacts?.();
					}
				}
			} finally {
				unregisterCustomApis(sourceId);
				authStorage.close();
				await fs.rm(root, { recursive: true, force: true });
			}
		});

		it("settles the routing snapshot on cancellation before lifecycle start", async () => {
			mockDiscovery();
			const controller = new AbortController();
			const bus = new EventBus();
			const snapshots: AgentProgress[] = [];
			bus.on(TASK_SUBAGENT_ROUTING_CHANNEL, payload =>
				snapshots.push((payload as SubagentRoutingPayload).progress.progress),
			);
			vi.spyOn(judgment, "hasNativeJudge").mockReturnValue(true);
			vi.spyOn(judgment, "judgeNatively").mockImplementationOnce(async () => {
				controller.abort();
				return choice("route_2") as never;
			});
			const childSession = Object.assign(routingSession({ "task.workerThreads": 0 }), {
				getSessionId: () => "routing-root",
				subagentEventBus: bus,
			});
			const { result } = await runStructuredSubagent(
				request({ session: childSession, parentToolCallId: "routing-call", signal: controller.signal }),
			);
			expect(snapshots[0]).toMatchObject({ status: "pending", modelRouting: { status: "selecting" } });
			expect(snapshots.at(-1)).toMatchObject({ status: "aborted", modelRouting: { status: "kept" } });
			expect(result.aborted).toBe(true);
		});

		it("cannot route to another provider under offline policy or to a disabled provider", async () => {
			mockDiscovery();
			vi.spyOn(judgment, "hasNativeJudge").mockReturnValue(true);
			const judge = vi.spyOn(judgment, "judgeNatively").mockResolvedValue(choice("route_3") as never);
			vi.spyOn(executorModule, "runSubprocess").mockResolvedValue(result());
			for (const restriction of [{ "models.offline": true }, { disabledProviders: ["outside"] }]) {
				const childSession = routingSession(restriction);
				const { policy } = await runStructuredSubagent(request({ session: childSession }));
				expect(policy.judgedModelRoute).toBeUndefined();
			}
			expect(judge).toHaveBeenCalledTimes(2);
			for (const [, input] of judge.mock.calls) expect(JSON.stringify(input)).not.toContain("outside/strong");
		});

		it("does not consult Judge for explicit selectors, operator roles, or extension replacements", async () => {
			mockDiscovery({ ...AGENT, model: ["@smol"] });
			const native = vi.spyOn(judgment, "hasNativeJudge").mockReturnValue(true);
			vi.spyOn(executorModule, "runSubprocess").mockResolvedValue(result());
			const base = routingSession({ "task.perCallModel": "on" });
			const named = routingSession({ "task.agentModelOverrides": { worker: "mock/strong" } });
			const role = routingSession({ modelRoles: { smol: "mock/strong" } });
			const extension = routingSession();
			extension.emitBeforeSubagentSpawn = async () => ({ model: "mock/strong" });
			for (const overrides of [
				{ session: base, model: "mock/strong" },
				{ session: base, perCallModel: "mock/strong" },
				{ session: named },
				{ session: role },
				{ session: extension },
			]) {
				const onProgress = vi.fn();
				const { policy, result } = await runStructuredSubagent(request({ ...overrides, onProgress }));
				expect(onProgress).not.toHaveBeenCalled();
				expect(result.modelRouting).toBeUndefined();
				expect(policy.judgedModelRoute).toBeUndefined();
				expect(policy.modelOverride).toEqual(["mock/strong"]);
			}
			expect(native).not.toHaveBeenCalled();
		});

		it("leaves normal routing on no consent, native unavailability, timeout, abstention or an invented answer", async () => {
			mockDiscovery();
			const native = vi.spyOn(judgment, "hasNativeJudge").mockReturnValue(false);
			const judge = vi.spyOn(judgment, "judgeNatively");
			vi.spyOn(executorModule, "runSubprocess").mockResolvedValue(result());
			const childSession = routingSession();
			const unapprovedOptIn = Settings.isolated().overlay({ "task.judgeRouting": true }, { derived: true });
			await runStructuredSubagent(request({ session: Object.assign(routingSession(), { settings: unapprovedOptIn }) }));
			expect(native).not.toHaveBeenCalled();
			const call = request({ session: childSession });
			expect((await runStructuredSubagent(call)).policy.judgedModelRoute).toBeUndefined();
			expect(judge).not.toHaveBeenCalled();
			native.mockReturnValue(true);
			judge.mockRejectedValueOnce(new DOMException("deadline", "TimeoutError"));
			judge.mockResolvedValueOnce(choice("keep") as never);
			judge.mockResolvedValueOnce(choice("mock/catalog-only") as never);
			for (let i = 0; i < 3; i++) {
				const { policy, result } = await runStructuredSubagent(call);
				expect(result.modelRouting).toEqual({ status: "kept" });
				expect(policy.modelOverride).toEqual(["mock/fast"]);
				expect(policy.judgedModelRoute).toBeUndefined();
			}
		});
	});

	it("uses identical non-plan LSP and IRC policy for task and eval invocations", async () => {
		mockDiscovery();
		const taskPolicy = await resolveEffectiveSubagentPolicy(request());
		const evalPolicy = await resolveEffectiveSubagentPolicy(request({ invocationKind: "eval" }));

		expect(evalPolicy.enableLsp).toBe(taskPolicy.enableLsp);
		expect(evalPolicy.enableIrc).toBe(taskPolicy.enableIrc);
	});

	it("returns a prose answer in one turn when structured task results are disabled", async () => {
		const root = await fs.mkdtemp(path.join(os.tmpdir(), "omp-unstructured-forwarding-"));
		const cwd = path.join(root, "project");
		await fs.mkdir(cwd, { recursive: true });
		const authStorage = await AuthStorage.create(":memory:");
		authStorage.keys.setRuntime("mock", "test-key");
		const sourceId = "structured-subagent-unstructured-regression";
		registerMockApi(sourceId);
		const report = "The direct answer is complete without a yield call.";
		const model = createMockModel({
			id: "structured-subagent-unstructured",
			handler: () => ({ content: [report] }),
		});
		const modelRegistry = new ModelRegistry(authStorage, path.join(root, "models.yml"));
		const find = modelRegistry.find.bind(modelRegistry);
		modelRegistry.find = (provider, id) => (provider === "mock" && id === model.id ? model : find(provider, id));
		modelRegistry.getAvailable = () => [model];
		mockDiscovery({
			...AGENT,
			tools: ["read", "yield"],
			model: [`mock/${model.id}`],
		});
		const parentSession = Object.assign(session({ cwd }), {
			authStorage,
			modelRegistry,
			restrictToolNames: true,
			enableMCP: false,
			enableLsp: false,
			enableIrc: false,
		});
		const agentId = "UnstructuredForwarding";
		let artifactsDir: string | undefined;

		try {
			const settled = await runStructuredSubagent(
				request({
					session: parentSession,
					structured: false,
					identity: { id: agentId },
					keepAlive: false,
				}),
			);
			artifactsDir = settled.artifactsDir;

			expect(model.calls).toHaveLength(1);
			expect(model.calls[0]?.context.tools?.some(tool => tool.name === "yield") ?? false).toBe(false);
			expect(settled.result.exitCode).toBe(0);
			expect(settled.result.output).toBe(report);
			expect(settled.result.structuredOutput).toBeUndefined();
		} finally {
			const ref = AgentRegistry.global().get(agentId);
			try {
				await ref?.session?.dispose();
			} finally {
				try {
					AgentRegistry.global().unregister(agentId);
					if (artifactsDir) await fs.rm(artifactsDir, { recursive: true, force: true });
				} finally {
					unregisterCustomApis(sourceId);
					authStorage.close();
					await fs.rm(root, { recursive: true, force: true });
				}
			}
		}
	});

	it("reuses a cached output manager across concurrent allocations and sanitizes artifact ids", async () => {
		mockDiscovery();
		const sharedSession = session();
		const dispatched = captureDispatch();
		const run = () => settle({ session: sharedSession, identity: { label: "../../Worker" } });
		await Promise.all([run(), run()]);
		expect(dispatched.map(options => options.id).sort()).toEqual(["Worker", "Worker-2"]);
	});

	it("rejects an invalid caller schema before executor dispatch in both modes", async () => {
		mockDiscovery();
		const dispatch = vi.spyOn(executorModule, "runSubprocess");
		await expect(runStructuredSubagent(request({ outputSchema: false, schemaMode: "permissive" }))).rejects.toThrow(
			"Invalid caller output schema: boolean false schema rejects all outputs",
		);
		await expect(runStructuredSubagent(request({ outputSchema: false, schemaMode: "strict" }))).rejects.toThrow(
			"Invalid strict caller output schema: boolean false schema rejects all outputs",
		);
		expect(dispatch).not.toHaveBeenCalled();
	});

	it("lets before_subagent_spawn reroute a dispatch keeping its role, or block it before leasing", async () => {
		mockDiscovery({ ...AGENT, model: ["@definition"] });
		const OPUS = "anthropic/claude-opus-4-5";
		const childSession = session({ config: { modelRoles: { definition: OPUS } } });
		const events: BeforeSubagentSpawnEvent[] = [];
		childSession.emitBeforeSubagentSpawn = async event => {
			events.push(event);
			return events.length === 1 ? { model: GPT, note: "pool test" } : { block: true, reason: "pool exhausted" };
		};
		const dispatched = captureDispatch();

		// Frontend preflight is side-effect free: stateful routers must not advance.
		await resolveEffectiveSubagentPolicy(request({ session: childSession }));
		expect(events).toEqual([]);

		await runStructuredSubagent(request({ session: childSession }));
		expect(dispatched[0]).toMatchObject({ modelOverride: [GPT], modelRole: "definition", modelRoute: "pool test" });
		expect(events[0]).toEqual({
			type: "before_subagent_spawn",
			agent: "worker",
			invocationKind: "task",
			modelRole: "definition",
			patterns: [OPUS],
		});

		for (const index of [undefined, 2]) {
			const blocked = request({
				session: childSession,
				parentToolCallId: "call_task",
				index,
				identity: { label: "Cheap" },
			});
			const error = await runStructuredSubagent(blocked).catch((cause: unknown) => cause);
			expect(error).toBeInstanceOf(StructuredSubagentError);
			expect(error).toMatchObject({ kind: "preflight", message: "pool exhausted" });
		}
		expect(
			events
				.slice(1)
				.map(({ spawnKey, parentToolCallId, itemIndex }) => ({ spawnKey, parentToolCallId, itemIndex })),
		).toEqual([
			{ spawnKey: "Cheap", parentToolCallId: "call_task", itemIndex: 0 },
			{ spawnKey: "Cheap", parentToolCallId: "call_task", itemIndex: 2 },
		]);
		expect(dispatched).toHaveLength(1);
		expect(artifactsDirsFromRegistry()).toEqual([]);
	});

	it("suppresses plan capability sources while preserving non-plan propagation", async () => {
		mockDiscovery();
		const mcpManager = {};
		const extensionPaths = ["/plugins/example.ts"];
		const preparedExtensions = [
			{ path: extensionPaths[0], resolvedPath: extensionPaths[0], factory: () => {}, error: null },
		];
		const customToolPaths = [{ path: "/tools/example.ts", source: "project" }];
		const sources = { mcpManager, extensionPaths, customToolPaths };
		let explicitRoot = "/plugins/explicit";
		const extensionRoots = () => ({
			explicit: [explicitRoot],
			mode: "explicit-only" as const,
			configured: ["/plugins/configured"],
			configuredLevel: "project" as const,
		});
		const getApiKey = async () => "exact-account-key";
		const options = captureDispatch();
		for (const runSession of [
			Object.assign(session({ planMode: true }), sources),
			Object.assign(session(), sources, { preparedExtensions, effectiveExtensionRoots: extensionRoots }),
			Object.assign(session(), { enableMCP: false }),
			Object.assign(session(), sources, { restrictToolNames: true, getApiKey }),
		]) {
			await settle({ session: runSession });
		}

		const suppressed = {
			enableMCP: false,
			restrictToolNames: true,
			preloadedExtensionPaths: [],
			preloadedCustomToolPaths: [],
		};
		expect(options[0]).toMatchObject(suppressed);
		expect(options[1]).toMatchObject({
			enableMCP: true,
			restrictToolNames: false,
			mcpManager,
			preloadedExtensionPaths: extensionPaths,
			preloadedPreparedExtensions: preparedExtensions,
			preloadedCustomToolPaths: customToolPaths,
		});
		expect(options[1]?.extensionRoots?.()).toEqual(extensionRoots());
		explicitRoot = "/plugins/explicit-after-spawn";
		expect(options[1]?.extensionRoots?.().explicit).toEqual([explicitRoot]);
		expect(options[2]).toMatchObject({ enableMCP: false });
		expect(options[3]).toMatchObject({ ...suppressed, getApiKey });
		for (const index of [0, 2, 3]) expect(options[index]?.mcpManager).toBeUndefined();
	});

	it("forwards a restricted parent's extension-tool opt-in to its children (#20291)", async () => {
		mockDiscovery();
		const preparedExtensions = [{ path: "<inline-0>", resolvedPath: "<inline-0>", factory: () => {}, error: null }];
		const options = captureDispatch();
		for (const runSession of [
			Object.assign(session(), { preparedExtensions, restrictToolNames: true, allowRestrictedExtensionTools: true }),
			Object.assign(session(), { preparedExtensions, restrictToolNames: true }),
		]) {
			await settle({ session: runSession });
		}

		expect(options[0]).toMatchObject({
			restrictToolNames: true,
			allowRestrictedExtensionTools: true,
			preloadedPreparedExtensions: preparedExtensions,
		});
		expect(options[1]?.allowRestrictedExtensionTools).toBeFalsy();
	});

	it("keeps nothing of the spawning session alive in what a parked child retains", async () => {
		// A parked child keeps its spawn options (its revive capture) while revivable. Nothing in them may
		// hold the spawning session: a lead whose lanes spawn reviewers would keep every finished lane alive.
		mockDiscovery();
		const roots = { explicit: [], mode: "merge" as const, configured: [], configuredLevel: "user" as const };
		const extensionRoots = () => roots;
		// createAgentSession gives every tool session its own protocol options; the fallback built from a
		// bare test session would close over that session.
		const localProtocolOptions = { getArtifactsDir: () => null, getSessionId: () => null };
		const parameters = { type: "object", properties: {} };
		const descriptor = {
			name: "review_echo",
			description: "Echo a review note.",
			parameters,
			language: "python" as const,
		};
		// What the executor carries past the run; these four end with it.
		const runScoped = new Set(["onProgress", "onToolResult", "onCleanupDeferred", "signal"]);
		const kept: Array<Partial<executorModule.ExecutorOptions>> = [];
		vi.spyOn(executorModule, "runSubprocess").mockImplementation(async executorOptions => {
			kept.push(Object.fromEntries(Object.entries(executorOptions).filter(([key]) => !runScoped.has(key))));
			return result();
		});
		const spawners: WeakRef<ToolSession>[] = [];
		for (let i = 0; i < 3; i++) {
			const parent = session();
			cfgEvalToolsEnabled.set(parent.settings, true);
			Object.assign(parent, { effectiveExtensionRoots: extensionRoots, localProtocolOptions });
			spawners.push(new WeakRef(parent));
			await settle({ session: parent, customTools: createEvalCustomTools(parent, [descriptor]) });
		}
		// The spy's call log holds each run's whole options; keep only `kept`.
		vi.restoreAllMocks();

		expect(await liveAfterGc(spawners)).toBe(0);
		expect(kept).toHaveLength(3);
		for (const options of kept) {
			expect(options.extensionRoots?.()).toBe(roots);
			expect(options.customTools?.map(tool => tool.name)).toEqual(["review_echo"]);
		}
		// With its spawner gone, the child's kernel-defined tool reports itself unavailable.
		const outcome = await kept[0]!.customTools![0]!.execute("call-1", {}, undefined, undefined as never, undefined);
		expect(outcome.content).toEqual([
			{
				type: "text",
				text: expect.stringContaining('The session whose python kernel defined "review_echo" has ended.'),
			},
		]);
	});
});

describe("structured subagent artifacts and results", () => {
	// PR #10625 review: a failed run stays interrogable via agent://<id> when it yielded schema-valid
	// data (even past its runtime limit) or ran detached; other failed handles are cleaned.
	it.each<[string, Partial<SingleResult>, Request, boolean]>([
		["retains a successful run", {}, {}, true],
		[
			"retains a failed run that yielded schema-valid output",
			{
				exitCode: 1,
				structuredOutput: { source: "agent", mode: "permissive", status: "valid", data: { ok: true } },
			},
			{},
			true,
		],
		["retains a failed detached run without valid output", { exitCode: 1 }, { detached: true }, true],
		["cleans a failed nonisolated eval handle", { exitCode: 1 }, { invocationKind: "eval" }, false],
	])("leases temporary artifacts for agent URLs and %s", async (_name, patch, overrides, retained) => {
		mockDiscovery();
		let existedDuringRun = false;
		let artifactsDir = "";
		vi.spyOn(executorModule, "runSubprocess").mockImplementation(async options => {
			artifactsDir = options.artifactsDir ?? "";
			existedDuringRun = (await fs.stat(artifactsDir)).isDirectory();
			return { ...result(), error: patch.exitCode ? "agent failed" : undefined, ...patch };
		});

		const settled = await settle(overrides);

		expect(existedDuringRun).toBe(true);
		expect(settled).toMatchObject({ artifactsDir, temporaryArtifacts: true });
		expect(path.basename(artifactsDir)).toMatch(/^omp-(task|eval-agent)-/);
		expect(settled.result.structuredOutput).toMatchObject({ source: "agent", mode: "permissive" });
		if (retained) {
			expect(artifactsDirsFromRegistry()).toContain(artifactsDir);
			await expect(fs.stat(artifactsDir)).resolves.toBeDefined();
		} else {
			expect(artifactsDirsFromRegistry()).toEqual([]);
			await expect(fs.stat(artifactsDir)).rejects.toThrow();
		}
		if (!patch.exitCode) expect(settled.result.structuredOutput?.data).toEqual({ ok: true });
	});

	it("reports a run that failed before yielding as unavailable, not schema-invalid", async () => {
		// Production 2026-09-21: a stream that died mid-prose was delivered as "schema invalid" with its
		// half-streamed text as payload. Nothing was validated: status is "unavailable", the error is the
		// provider's, and the partial prose is not presented as data.
		mockDiscovery();
		const error = "Anthropic stream envelope error: stream ended before message_stop";
		captureDispatch({ exitCode: 1, output: "I'll systematically investigate the codebase", stderr: error, error });

		const settled = await settle({ retainArtifacts: false });

		expect(settled.result.structuredOutput).toEqual({
			source: "agent",
			mode: "permissive",
			status: "unavailable",
			error,
		});
	});

	it("does not return unavailable structured metadata without an effective schema", async () => {
		mockDiscovery({ ...AGENT, output: undefined });
		captureDispatch({ structuredOutput: { source: "none", mode: "permissive", status: "unavailable" } });
		expect((await settle()).result).not.toHaveProperty("structuredOutput");
	});

	it("unregisters and removes a temporary lease when output ID allocation or plan loading fails", async () => {
		mockDiscovery();
		const remove = vi.spyOn(fs, "rm");
		const expectLeaseRemoved = async (run: Promise<unknown>, message: string) => {
			remove.mockClear();
			await expect(run).rejects.toThrow(`Subagent execution failed: ${message}`);
			const artifactsDir = remove.mock.calls[0]?.[0];
			expect(typeof artifactsDir).toBe("string");
			expect(artifactsDirsFromRegistry()).toEqual([]);
			await expect(fs.stat(artifactsDir as string)).rejects.toThrow();
		};

		const failingSession = session();
		failingSession.agentOutputManager = {
			allocate: async () => {
				throw new Error("allocate failed");
			},
		} as unknown as ToolSession["agentOutputManager"];
		await expectLeaseRemoved(runStructuredSubagent(request({ session: failingSession })), "allocate failed");

		vi.spyOn(planHandoff, "loadOverallPlanReference").mockRejectedValue(new Error("plan unavailable"));
		await expectLeaseRemoved(runStructuredSubagent(request()), "plan unavailable");
	});

	it("persists nested patch text in the recovery hint, or names why it could not", async () => {
		using dir = TempDir.createSync("omp-structured-subagent-");
		const nestedPatches = [{ relativePath: "sub/nested", patch: "diff --git a/file b/file\n" }];
		const completed = {
			...result(),
			patchPath: "/recovery/Worker.patch",
			branchName: "omp/task/Worker",
			nestedPatches,
		};

		const hint = await buildStructuredSubagentRecoveryHint(completed, dir.join("ok"));
		const nestedPath = dir.join("ok", "Worker.nested-0-sub_nested.patch");

		expect(hint).toContain("Captured patch preserved at /recovery/Worker.patch.");
		expect(hint).toContain(`Captured nested patch preserved at ${nestedPath}.`);
		expect(hint).toContain("Captured branch preserved as omp/task/Worker.");
		expect(await Bun.file(nestedPath).text()).toBe("diff --git a/file b/file\n");

		// `Bun.write` creates missing parents; a regular file in place of the directory makes it fail.
		await Bun.write(dir.join("file"), "");
		const failed = await buildStructuredSubagentRecoveryHint({ ...result(), nestedPatches }, dir.join("file"));
		expect(failed).toMatch(/Nested patches could not be written: .*(ENOTDIR|EEXIST)/);
		expect(failed).not.toContain("Captured nested patch preserved");
	});

	it("cleans ephemeral artifacts when isolation setup fails without recovery", async () => {
		mockDiscovery();
		vi.spyOn(isolationRunner, "prepareIsolationContext").mockRejectedValue(new Error("not a repository"));
		await expect(runStructuredSubagent(request(isolated()))).rejects.toThrow(
			"Isolated subagent execution could not be prepared: not a repository",
		);
		expect(artifactsDirsFromRegistry()).toEqual([]);
	});

	it("names the preserved branch when nested persistence fails after a branch commit", async () => {
		mockDiscovery();
		mockIsolatedRun({
			branchName: "omp/task/Worker",
			branchBaseSha: "base",
			nestedPatches: [{ relativePath: "inner", patch: "diff --git a/b.txt b/b.txt\n" }],
			error: "Nested patch capture failed: ENOSPC. Isolation workspace retained at /wt/abc.",
		});
		expect((await settle(isolated())).mergeSummary).toContain("omp/task/Worker");
	});

	it.each<[string, Partial<SingleResult>, Config, RegExp]>([
		["a failed run for recovery", { exitCode: 1, error: "agent failed" }, {}, /^$/],
		[
			"a successful task run when auto-apply is disabled",
			{},
			{ "task.isolation.apply": false },
			/\/recovery\/Worker\.patch/,
		],
	])("retains isolated artifacts of %s", async (_name, patch, config, summary) => {
		mockDiscovery();
		const artifactsDir = mockIsolatedRun({ patchPath: "/recovery/Worker.patch", ...patch });
		const merge = vi.spyOn(isolationRunner, "mergeIsolatedChanges");

		const settled = await settle(isolated(config));

		expect(merge).not.toHaveBeenCalled();
		expect(settled.changesApplied).toBeNull();
		expect(settled.mergeSummary).toMatch(summary);
		expect(artifactsDirsFromRegistry()).toContain(settled.artifactsDir);
		await expect(fs.stat(artifactsDir() ?? "")).resolves.toBeDefined();
	});
});

describe("per-call model preflight", () => {
	const target = createMockModel({ id: "target" });
	const painter = { ...createMockModel({ id: "painter" }), kind: "image" as const };
	interface PerCallCase {
		config?: Config;
		agent?: AgentDefinition;
		sessionAgents?: AgentDefinition[];
		/** Registry has no available models yet. */
		cold?: boolean;
		/** Background model discovery is still running. */
		refreshing?: boolean;
		call: Request;
	}
	function perCallSession({ config, sessionAgents = [], cold, refreshing }: Omit<PerCallCase, "call">): ToolSession {
		return Object.assign(session({ config: { "task.perCallModel": "on", ...config }, sessionAgents }), {
			getActiveModelString: () => "mock/parent",
			modelRegistry: {
				getAll: () => [target, painter],
				getAvailable: (kind?: string) => (cold ? [] : kind === "chat" ? [target] : [target, painter]),
				isBackgroundRefreshPending: () => refreshing === true,
			},
		});
	}
	const resolvePerCall = ({ agent, call, ...rest }: PerCallCase) => {
		mockDiscovery(agent);
		return resolveEffectiveSubagentPolicy(request({ session: perCallSession(rest), ...call }));
	};
	const OWN = { ...AGENT, model: ["mock/agent-own"] };
	const REVIEW = { modelRoles: { review: "mock/target" } };
	const TAGGED: AgentDefinition = { ...AGENT, name: "m1", model: ["mock/target:high"], thinkingLevel: Effort.High };
	/** A call requesting `perCallModel`; `mock/target` is an approved review role unless `extra.config` replaces it. */
	const pick = (perCallModel: string, extra: Partial<PerCallCase> = {}): PerCallCase => ({
		config: REVIEW,
		...extra,
		call: { perCallModel, ...extra.call },
	});
	const mode = (perCallModel: string) => ({ ...REVIEW, "task.perCallModel": perCallModel });
	const ROUTED = { modelOverride: ["mock/target:high"], parentActiveModelPattern: undefined };
	const deferred = (model: string) => ({ modelOverride: [model], perCallModelGrants: expect.anything() });
	const LOW = { modelOverride: ["mock/target:low"] };
	const discoveredM1 = { ...AGENT, name: "m1", source: "project" as const, thinkingLevel: Effort.High };
	const untaggedM1 = { ...AGENT, name: "m1", model: ["mock/target"], thinkingLevel: "auto" as const };

	it.each<[string, PerCallCase, object]>([
		["routes an approved model above the agent's own (on, task)", pick("mock/target:high", { agent: OWN }), ROUTED],
		[
			"routes an approved model above the agent's own (eval, eval)",
			pick("mock/target:high", { agent: OWN, config: mode("eval"), call: { invocationKind: "eval" } }),
			ROUTED,
		],
		[
			"defers an unloaded model while discovery runs",
			pick("mock/missing", { refreshing: true }),
			deferred("mock/missing"),
		],
		[
			"defers approval while the registry is cold",
			pick("mock/target", { cold: true, config: {} }),
			deferred("mock/target"),
		],
		[
			"leaves calls without model on their configured routing",
			{ agent: OWN, call: {} },
			{ modelOverride: ["mock/agent-own"], perCallModelGrants: undefined, parentActiveModelPattern: "mock/parent" },
		],
		[
			"routes an untagged mention through its own grant",
			pick("mock/target:low", { sessionAgents: [untaggedM1], config: {}, call: { agent: "m1" } }),
			LOW,
		],
		[
			"treats a discovered agent's frontmatter level as its own, not a user tag",
			pick("mock/target:low", { agent: discoveredM1, sessionAgents: [TAGGED], call: { agent: "m1" } }),
			LOW,
		],
	])("%s", async (_name, perCallCase, expected) => {
		expect(await resolvePerCall(perCallCase)).toMatchObject(expected);
	});

	// `off` refuses every kind and `eval` refuses task calls; `@smol` is invalid on purpose: the disabled
	// gate is reported first, so a caller is never told to fix a selector it may not send.
	it.each<[string, PerCallCase, RegExp]>([
		[
			"eval calls under off",
			pick("@smol", { config: mode("off"), call: { invocationKind: "eval" } }),
			/task\.perCallModel: off/,
		],
		["task calls under eval", pick("@smol", { config: mode("eval") }), /task\.perCallModel: eval/],
		["a selector that is not provider/model-id", pick("@smol"), /invalid `model`/],
		// Shaped like provider/model-id, but names the configured custom role `review`.
		["a legacy alias of a custom role", pick("pi/review"), /invalid `model`/],
		["an unavailable model", pick("mock/missing"), /No available model matches/],
		["a non-chat model", pick("mock/painter"), /image model; a subagent needs a chat model/],
		["a non-chat model while discovery is running", pick("mock/painter", { refreshing: true }), /image model/],
		["an unapproved model", pick("mock/target", { config: { modelRoles: {} } }), /not approved/],
		[
			"a model for an agent with an override",
			pick("mock/target", { config: { ...REVIEW, "task.agentModelOverrides": { worker: "mock/target" } } }),
			/conflicts with task\.agentModelOverrides/,
		],
		[
			"a model for a level-tagged agent, even its own selector",
			pick("mock/target:high", {
				config: { "task.maxEffort": "low" },
				sessionAgents: [TAGGED],
				call: { agent: "m1" },
			}),
			/agent "m1"[\s\S]*Omit model/,
		],
	])("rejects %s", async (_name, perCallCase, message) => {
		const error = await resolvePerCall(perCallCase).catch((cause: unknown) => cause);
		expect(error).toBeInstanceOf(StructuredSubagentError);
		expect(error).toMatchObject({ kind: "preflight", message: expect.stringMatching(message) });
	});

	it.each(["SDK overlay", "nested subagent"])("reloads removed on-disk role grants through an %s", async kind => {
		const taskConfig = 'task:\n  perCallModel: "on"\n  isolation:\n    enabled: false\n';
		await using live = await liveSettings(`${taskConfig}modelRoles:\n  review: mock/target\n`);
		const child = executorModule.createSubagentSettings(live.settings, {
			modelRoles: { ...live.settings.getModelRoles(), advisor: "mock/other" },
		});
		const settings =
			kind === "SDK overlay" ? live.settings.overlay({}) : executorModule.createSubagentSettings(child);
		const liveSession = Object.assign(perCallSession({}), { cwd: live.projectDir, settings });
		const call = request({ session: liveSession, perCallModel: "mock/target:high" });
		mockDiscovery();

		expect((await resolveEffectiveSubagentPolicy(call)).modelOverride).toEqual(["mock/target:high"]);
		await Bun.write(live.configPath, taskConfig);
		await expect(resolveEffectiveSubagentPolicy(call)).rejects.toThrow(
			'Per-call model mock/target is not approved for agent "worker"',
		);
	});
});

describe("session upstream routing inheritance", () => {
	it("preserves @upstream provider pinning on inherited subagent models", async () => {
		const ROUTED = "openrouter/z-ai/glm-4.7@cerebras";
		const routedModel = parseModelPattern(ROUTED, [getBundledModel("openrouter", "z-ai/glm-4.7")!]).model;

		using dir = TempDir.createSync("omp-subagent-upstream-");
		const authStorage = await AuthStorage.create(dir.join("auth.db"));
		authStorage.keys.setRuntime("openrouter", "test-key");
		const { session: parentSession } = await sdkModule.createAgentSession({
			cwd: dir.path(),
			authStorage,
			settings: Settings.isolated({ "task.isolation.enabled": false }),
			sessionManager: SessionManager.inMemory(dir.path()),
			model: routedModel,
			enableMCP: false,
			enableLsp: false,
			hasUI: false,
		});

		try {
			const dispatched = captureDispatch({ agent: "task" });
			const taskResult = await parentSession.getToolByName("task")!.execute("call-1", {
				i: "run worker",
				context: "test",
				tasks: [{ name: "Worker", solutionSpace: "single", steps: ["do work"] }],
			});
			expect(taskResult.isError).toBeFalsy();
			const manager = parentSession.asyncJobManager;
			const job = manager?.getJob("Worker");
			if (!manager || !job) throw new Error("Worker was not scheduled");
			manager.acknowledgeDeliveries([job.id]);
			await job.promise;
			expect(job.status, job.errorText).toBe("completed");
			expect(dispatched).toHaveLength(1);
			expect(dispatched[0]).toMatchObject({ modelOverride: [ROUTED], parentActiveModelPattern: ROUTED });
		} finally {
			await parentSession.dispose();
		}
	});
});
