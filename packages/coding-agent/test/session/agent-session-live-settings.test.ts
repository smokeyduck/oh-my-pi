import { expect, it } from "bun:test";
import { ADAPTIVE_THRESHOLD_PERCENT } from "@oh-my-pi/pi-agent-core/compaction";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { cfgTtsrEnabled } from "@oh-my-pi/pi-coding-agent/export/ttsr-settings";
import { cfgInterruptMode, cfgSteeringMode } from "@oh-my-pi/pi-coding-agent/modes/settings";
import { createAgentSession, discoverAuthStorage } from "@oh-my-pi/pi-coding-agent/sdk";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import {
	cfgCompactionEnabled,
	cfgCompactionMethodOrder,
	cfgCompactionThresholdPercent,
	cfgToolsFormat,
} from "@oh-my-pi/pi-coding-agent/session/context-settings";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import * as cfg from "@oh-my-pi/pi-coding-agent/session/settings";
import { TempDir } from "@oh-my-pi/pi-utils";
import { bareSessionOptions } from "../helpers/session-dirs-3";

const TREE_MARKER = "live-settings-tree-marker/";

it("applies code-driven settings to the running agent and rebuilds the prompt once per batch", async () => {
	using dir = TempDir.createSync("@pi-live-settings-");
	const modelRegistry = new ModelRegistry(await discoverAuthStorage(dir.path()));
	const settings = Settings.isolated();
	let builds = 0;
	const { session: live } = await createAgentSession({
		cwd: dir.path(),
		agentDir: dir.path(),
		modelRegistry,
		sessionManager: SessionManager.inMemory(),
		settings,
		model: getBundledModel("openai", "gpt-4o-mini"),
		disableExtensionDiscovery: true,
		skills: [],
		contextFiles: [],
		promptTemplates: [],
		slashCommands: [],
		enableMCP: false,
		enableLsp: false,
		rules: [],
		workspaceTree: {
			rootPath: dir.path(),
			rendered: TREE_MARKER,
			truncated: false,
			totalLines: 1,
			agentsMdFiles: [],
		},
		systemPrompt: defaultPrompt => {
			builds++;
			return defaultPrompt;
		},
	});
	// Watches apply on the next microtask; prompt rebuilds then serialize on the tool-registry mutation queue.
	const drain = async () => {
		await Promise.resolve();
		await live.runToolRegistryMutation(async () => {});
	};
	try {
		cfg.cfgTemperature.set(settings, 0.2);
		cfg.cfgTopP.set(settings, -1);
		cfgSteeringMode.set(settings, "all");
		cfgInterruptMode.set(settings, "wait");
		cfg.cfgOmitThinking.set(settings, true);
		cfg.cfgTierOpenai.set(settings, "priority");
		await Promise.resolve();
		expect(live.agent.temperature).toBe(0.2);
		expect(live.agent.topP).toBeUndefined();
		expect(live.steeringMode).toBe("all");
		expect(live.interruptMode).toBe("wait");
		expect(live.agent.hideThinkingSummary).toBe(true);
		expect(live.serviceTierByFamily.openai).toBe("priority");
		// Exactly one transcript entry: the watch applies the tier once.
		const tierEntries = live.sessionManager.getBranch().filter(entry => entry.type === "service_tier_change");
		expect(tierEntries).toHaveLength(1);

		await drain();
		const initial = live.systemPrompt.join("\n");
		expect(initial).not.toContain(TREE_MARKER);
		builds = 0;
		cfg.cfgPersonality.set(settings, "none");
		await drain();
		expect(builds).toBe(1);
		const afterPersonality = live.systemPrompt.join("\n");
		expect(afterPersonality).not.toBe(initial);

		cfg.cfgIncludeWorkspaceTree.set(settings, true);
		cfgTtsrEnabled.set(settings, false);
		cfgToolsFormat.set(settings, "glm");
		await drain();
		expect(builds).toBe(2);
		expect(live.systemPrompt.join("\n")).not.toBe(afterPersonality);
		expect(live.systemPrompt.join("\n")).toContain(TREE_MARKER);
	} finally {
		await live.dispose();
		// The discovered auth DB lives in dir; Windows cannot delete it while open.
		modelRegistry.authStorage.close();
	}
});

it("restores compaction preferences only in the transcript that owns them", async () => {
	using dir = TempDir.createSync("pi-session-compaction-");
	const cwd = dir.path();
	const modelRegistry = new ModelRegistry(await discoverAuthStorage(cwd));
	const start = async (settings: Settings, sessionManager: SessionManager) => {
		const { session } = await createAgentSession({
			...bareSessionOptions(cwd),
			settings,
			sessionManager,
			modelRegistry,
			model: getBundledModel("openai", "gpt-4o-mini"),
		});
		return session;
	};
	const manager = SessionManager.create(cwd, cwd);
	const settings = Settings.isolated();
	cfgCompactionThresholdPercent.set(settings, 20);
	const normalOrder = cfgCompactionMethodOrder.get(settings);
	let live: AgentSession | undefined;
	try {
		const current = await start(settings, manager);
		live = current;
		const first = manager.getSessionId();
		const file = current.sessionFile!;
		const fresh = current.freshSession();
		expect(fresh?.sessionId).not.toBe(first);
		expect(() =>
			current.setSessionCompactionSettings(current.sessionId, { "compaction.thresholdPercent": 80 }),
		).toThrow("The session changed");
		current.setSessionCompactionSettings(first, { "compaction.thresholdPercent": 80 });
		expect(cfgCompactionThresholdPercent.get(settings)).toBe(80);
		current.setSessionCompactionSettings(first, {
			"compaction.thresholdPercent": ADAPTIVE_THRESHOLD_PERCENT,
			"compaction.methodOrder": ["shake", "soft"],
			"compaction.enabled": false,
		});
		expect(cfgCompactionThresholdPercent.get(settings)).toBe(ADAPTIVE_THRESHOLD_PERCENT);
		expect(settings.getProvenanceDetails(cfgCompactionThresholdPercent).globalValue).toBe(20);
		await manager.ensureOnDisk();

		expect(await current.newSession()).toBe(true);
		expect(cfgCompactionThresholdPercent.get(settings)).toBe(20);
		expect(cfgCompactionMethodOrder.get(settings)).toEqual(normalOrder);
		expect(() => current.setSessionCompactionSettings(first, { "compaction.thresholdPercent": 80 })).toThrow();
		expect(await current.switchSession(file, { keepModel: true })).toBe(true);
		expect(cfgCompactionThresholdPercent.get(settings)).toBe(ADAPTIVE_THRESHOLD_PERCENT);

		await current.dispose();
		live = undefined;
		const reopenedSettings = Settings.isolated();
		live = await start(reopenedSettings, await SessionManager.open(file, cwd));
		expect(cfgCompactionThresholdPercent.get(reopenedSettings)).toBe(ADAPTIVE_THRESHOLD_PERCENT);
		expect(cfgCompactionMethodOrder.get(reopenedSettings)).toEqual(["shake", "soft"]);
		expect(cfgCompactionEnabled.get(reopenedSettings)).toBe(false);
	} finally {
		try {
			await live?.dispose();
		} finally {
			modelRegistry.authStorage.close();
		}
	}
});
