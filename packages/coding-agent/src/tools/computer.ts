import { type Type, type } from "@oh-my-pi/omptype";
import type { AgentTool, AgentToolResult, ToolApprovalDecision } from "@oh-my-pi/pi-agent-core";
import type { Model } from "@oh-my-pi/pi-ai";
import { classifyModel } from "@oh-my-pi/pi-catalog/identity";
import type { DesktopCapabilities } from "@oh-my-pi/pi-natives";
import { once, sanitizeText } from "@oh-my-pi/pi-utils";
import * as prompt from "@oh-my-pi/pi-utils/prompt";
import { callSessionTool } from "../eval/js/tool-bridge";
import type { EvalPreludeContext, HostEvalPreludeDefinition } from "../eval/preludes";
import computerUsePrompt from "../prompts/system/computer-use.md" with { type: "text" };
import { assertActEnabled, describeActDecision, describeExpectVerdict, isActEnabled } from "./act/decide";
import { actInWindow, type ComputerCaller, expectInWindow, type WindowActOptions } from "./computer/act";
import { enforceInlineByteCap, saveOutputArtifact } from "./streaming-output";
import {
	type ComputerCallStep,
	DESKTOP_METHODS,
	DISPLAY_METHODS,
	ELEMENT_METHODS,
	isReadOnlyComputerCall,
	renderComputerCall,
	WINDOW_METHODS,
} from "./computer/call";
import {
	type ComputerApprovalState,
	type ComputerScreenshot,
	type ComputerSessionSnapshot,
	isInteractiveStudioComputer,
	modelChoosesTakeover,
	type RunErrorPayload,
	screenStateNotice,
	secureInputNotice,
	secureInputReminder,
} from "./computer/protocol";
import { type ComputerController, ComputerSupervisor } from "./computer/supervisor";
import { computerTurnInFlight, registerComputerController } from "./computer/owner-state";
import { earlierCalls, everyCall } from "./earlier-calls";
import type { ToolSession } from "./index";
import { renderFunctionRun, renderStatusCallChain } from "./run-code";
import { ToolError, throwIfAborted } from "./tool-errors";
import { clampTimeout } from "./tool-timeouts";
import {
	cfgComputerTakeover,
	cfgComputerDisplay,
	cfgComputerEnabled,
	cfgComputerMaxHeight,
	cfgComputerMaxWidth,
	cfgToolsMaxTimeout,
} from "./settings";

// Image transports that cannot preserve native screenshot detail resize frames
// without returning transformed dimensions. Keep their native coordinate frames
// below the empirically verified threshold so pointer actions match what the
// model sees. Claude paths predate the resolved transport capability and retain
// their established model-family fallback.
const COORDINATE_SAFE_MAX_CAPTURE_WIDTH = 1280;
const COORDINATE_SAFE_MAX_CAPTURE_HEIGHT = 896;

function usesCoordinateSafeImageSizing(model: Model | undefined): boolean {
	if (!model) return false;
	const compat = model.compat;
	return (
		(!!compat && "supportsImageDetailOriginal" in compat && compat.supportsImageDetailOriginal === false) ||
		model.identity.class === "anthropic" ||
		(model.requestModelId !== undefined &&
			classifyModel(model.provider, model.requestModelId, { lenient: true }).class === "anthropic")
	);
}

interface ComputerRunParams {
	action: "run";
	code?: string;
	fn?: string;
	args?: unknown[];
	read_only?: boolean;
	timeout?: number;
}

interface ComputerCallParams {
	action: "call";
	chain: ComputerCallStep[];
	timeout?: number;
}

interface ComputerActParams {
	action: "act";
	window: string | number;
	intent: string;
	type?: string;
	setValue?: string;
	threshold?: number;
	dry_run?: boolean;
	timeout?: number;
}

interface ComputerExpectParams {
	action: "expect";
	window: string | number;
	condition: string;
	threshold?: number;
	timeout?: number;
}

type ComputerToolParams = ComputerCallParams | { action: "capabilities" } | { action: "close" };
type ComputerParams = ComputerRunParams | ComputerToolParams | ComputerActParams | ComputerExpectParams;
type ComputerParamsSchema = Type<ComputerParams>;
const getComputerToolSchema: () => Type<ComputerToolParams> = once(() =>
	type({
		action: "'call'",
		chain: type({ method: "string", args: "unknown[]" })
			.array()
			.describe(
				"One desktop helper; window, display and ref can be followed by one handle method. Arguments are JSON data.",
			),
		"timeout?": type("number").describe("Call budget in seconds"),
		"+": "reject",
	})
		.or({ action: "'capabilities'", "+": "reject" })
		.or({ action: "'close'", "+": "reject" }),
);

const getComputerParamsSchema: () => ComputerParamsSchema = once(() =>
	type({
		action: "'run'",
		"code?": type("string").describe(
			"JavaScript executed in the persistent computer session; top-level await allowed; `desktop`, `wait`, `assert` in scope",
		),
		"fn?": type("string").describe("serialized function receiving the computer run scope and positional args"),
		"args?": type("unknown[]").describe("positional function arguments"),
		"read_only?": type("boolean").describe(
			"true = desktop inspection only: screenshots and ax reads allowed, desktop input/mutation blocked",
		),
		"timeout?": type("number").describe("run budget in seconds"),
		"+": "reject",
	})
		.or(getComputerToolSchema())
		.or({
			action: "'act'",
			window: type("string | number").describe("window id the intent acts in"),
			intent: type("string > 0").describe("the element to act on, in words"),
			"type?": type("string").describe("type this text into the element instead of pressing it"),
			"setValue?": type("string").describe("set the element's value instead of pressing it"),
			"threshold?": type("0 < number <= 1").describe("confidence needed"),
			"dry_run?": type("boolean").describe("pick without acting"),
			"timeout?": type("number").describe("budget in seconds"),
			"+": "reject",
		})
		.or({
			action: "'expect'",
			window: type("string | number").describe("window id to check"),
			condition: type("string > 0").describe("what the window should show, in words"),
			"threshold?": type("0 < number <= 1").describe("probability needed"),
			"timeout?": type("number").describe("budget in seconds"),
			"+": "reject",
		}),
);

interface ComputerPreludeDetails extends Partial<
	Pick<DesktopCapabilities, "backend" | "capturePermission" | "inputPermission" | "axPermission">
> {
	code?: string;
	readOnly?: boolean;
	screenshots: ComputerScreenshot[];
	error?: RunErrorPayload;
	value?: unknown;
}

/** Secure-input state as the session's last unlocked run with capabilities reported it. */
interface SecureInputShown {
	held: boolean;
	/** The holder macOS named then. */
	app: string | undefined;
}

/** Creates the session-scoped controller used by the computer prelude. */
export type ComputerControllerFactory = (session: ToolSession) => ComputerController;

/** Capability inspection, explicitly read-only runs, and inspection-only direct calls use read approval. */
export function computerApproval(args: unknown): ToolApprovalDecision {
	if (args === null || typeof args !== "object" || Array.isArray(args) || !("action" in args)) return "exec";
	if (args.action === "capabilities") return "read";
	if (args.action === "call") {
		// Malformed chains fall to exec here and fail schema validation at invoke time.
		try {
			return "chain" in args && Array.isArray(args.chain) && isReadOnlyComputerCall(args.chain) ? "read" : "exec";
		} catch {
			return "exec";
		}
	}
	if (args.action === "expect") return "read";
	if (args.action === "act") return "dry_run" in args && args.dry_run === true ? "read" : "exec";
	return args.action === "run" && "read_only" in args && args.read_only === true ? "read" : "exec";
}

// Cache each template's takeover and act variants, plus the standalone tool's narrower guidance.
const computerPromptRenders = new Map<string, (string | undefined)[]>();

function renderComputerPrompt(
	template: string,
	mode: ComputerSessionSnapshot["takeover"],
	act: boolean,
	standalone = false,
): string {
	const ompTakeover = !modelChoosesTakeover(mode);
	let renders = computerPromptRenders.get(template);
	if (!renders) computerPromptRenders.set(template, (renders = []));
	const slot = (ompTakeover ? 2 : 0) + (standalone ? 4 : act ? 1 : 0);
	return (renders[slot] ??= prompt.render(template, { ompTakeover, act, standalone }));
}

function ownComputerController(session: ToolSession, controller: ComputerController): () => void {
	const unregister = registerComputerController(session.getEvalKernelOwnerId?.() ?? undefined, controller);
	return () => {
		unregister();
		void controller.close();
	};
}

const directComputerDescription = [
	"Inspect and operate the real host desktop. `capabilities` reports support; `close` releases the desktop session.",
	'Example: {"action":"call","chain":[{"method":"window","args":[{"app":"Notepad"}]},{"method":"ax","args":[]}]}',
	`Desktop methods: ${Object.keys(DESKTOP_METHODS).join(", ")}.`,
	`After window(id or filter): ${Object.keys(WINDOW_METHODS).join(", ")}.`,
	`After display(id): ${Object.keys(DISPLAY_METHODS).join(", ")}.`,
	`After ref(accessibility ref): ${Object.keys(ELEMENT_METHODS).join(", ")}.`,
	'Use window(id).click(x, y, options), window(id).type(text), window(id).press("ctrl+a"), or ref("e5").press().',
	"Coordinates come from the latest full screenshot of that target; zoom does not change that frame. Ref IDs come from a fresh accessibility tree.",
].join("\n");

const NON_VISUAL_COMPUTER_ACTIONS = new Set(["apps.open", "clipboard.write", "control.acquire", "control.release"]);

function approvalTarget(chain: ComputerCallStep[]): ComputerCallStep | undefined {
	const root = chain[0]!;
	if (chain.length === 2) return root;
	return NON_VISUAL_COMPUTER_ACTIONS.has(root.method) ? undefined : { method: "desktop", args: [] };
}

/** Native desktop helpers without a general-purpose scripting backend. */
export function createComputerTool(
	session: ToolSession,
	createController: ComputerControllerFactory = current => new ComputerSupervisor(current),
): AgentTool<Type<ComputerToolParams>, unknown> {
	let controller: ComputerController | undefined;
	const guardApproval = process.env.WISA_STUDIO_DEFAULTS === "1";
	const approvals = new WeakMap<object, { state: ComputerApprovalState; chain: string }>();
	const secureInputShown: SecureInputShown = { held: false, app: undefined };
	const getController = () => {
		if (!controller) {
			controller = createController(session);
			const dispose = ownComputerController(session, controller);
			const cleanup = () => {
				unlisten();
				unregisterDispose?.();
				controller = undefined;
				dispose();
			};
			const unlisten = cfgComputerEnabled.listen(session.settings, enabled => {
				if (!enabled) cleanup();
			});
			const unregisterDispose = session.registerDisposeCallback?.(cleanup);
		}
		return controller;
	};
	return {
		name: "computer",
		label: "Computer",
		loadMode: "essential",
		// Desktop state is shared with the rest of the batch, independent of the approval tier.
		effect: "write",
		get description() {
			return `${directComputerDescription}\n\n${renderComputerPrompt(computerUsePrompt, cfgComputerTakeover.get(session.settings), false, true)}`;
		},
		parameters: getComputerToolSchema(),
		approval: args => {
			const tier = computerApproval(args);
			if (args && typeof args === "object") {
				if ("action" in args && args.action === "close") return "read";
				if (
					guardApproval &&
					"chain" in args &&
					Array.isArray(args.chain) &&
					args.chain.length === 1 &&
					args.chain[0]?.method === "control.release"
				) {
					return "read";
				}
			}
			// Studio uses ordinary tool policy even when a bridge or child has no UI context.
			if (guardApproval) return tier;
			return tier === "read" ? "read" : { tier: "exec", policy: "prompt", reason: "Desktop input or mutation" };
		},
		bindApprovalTargets: async (args, signal, context) => {
			if (!guardApproval) return;
			const params = getComputerToolSchema()(args);
			if (params instanceof type.errors || params.action !== "call" || isReadOnlyComputerCall(params.chain)) return;
			// Capture the reviewed desktop state after earlier effects in the batch.
			const earlier = earlierCalls(context, signal, everyCall);
			if (earlier) await earlier;
			const key = args as object;
			approvals.delete(key);
			if (!cfgComputerEnabled.get(session.settings)) throw new ToolError("Computer use is disabled.");
			const target = approvalTarget(params.chain);
			const snapshot = buildComputerSnapshot(session, true);
			if (
				snapshot.takeover === "refuse" &&
				(target?.method === "desktop" ||
					target?.method === "display" ||
					params.chain[0]?.method === "control.acquire")
			) {
				throw new ToolError(
					'Foreground desktop input is disabled by computer.takeover: "refuse". Use a window target.',
				);
			}
			if (!target) return;
			const chain = JSON.stringify(params.chain);
			const run = await getController().run("", 10_000, { ...snapshot, approval: { target } }, signal);
			if (run.error) throw new ToolError(run.error.message);
			const state = run.returnValue as ComputerApprovalState | undefined;
			if (!state?.digest) throw new ToolError("Could not identify the desktop target; no input was sent.");
			approvals.set(key, { state, chain });
		},
		formatApprovalDetails: args => {
			const params = getComputerToolSchema()(args);
			if (params instanceof type.errors || params.action !== "call") return undefined;
			const state = approvals.get(args as object)?.state;
			const parts = params.chain.map(step =>
				["type", "setValue", "selectText", "clipboard.write"].includes(step.method)
					? `${step.method}(<hidden>)`
					: `${step.method}(${step.args.map(arg => JSON.stringify(arg)).join(", ")})`,
			);
			const safeLine = (text: string) =>
				sanitizeText(text)
					.replace(/[\r\n\t]/g, " ")
					.slice(0, 320);
			return [...(state ? [`Target: ${safeLine(state.label)}`] : []), `Action: ${safeLine(parts.join("."))}`];
		},
		execute: async (_id, params, signal, _onUpdate, context) => {
			const earlier = earlierCalls(context, signal, everyCall);
			if (earlier) await earlier;
			if (!cfgComputerEnabled.get(session.settings)) throw new ToolError("Computer use is disabled.");
			if (params.action === "close" && !controller)
				return { content: [{ type: "text", text: "No computer session open" }] };
			let binding: ComputerSessionSnapshot["approval"];
			if (guardApproval && params.action === "call" && !isReadOnlyComputerCall(params.chain)) {
				const target = approvalTarget(params.chain);
				if (target) {
					const approved = approvals.get(params);
					approvals.delete(params);
					if (approved && approved.chain !== JSON.stringify(params.chain)) {
						throw new ToolError("Desktop input has no matching approval target; no input was sent.");
					}
					if (approved) {
						binding = { target, expected: approved.state };
						if (approved.state.windowId) {
							params = {
								...params,
								chain: [{ method: "window", args: [approved.state.windowId] }, params.chain[1]!],
							};
						}
					}
				}
			}
			return await invokeComputer(
				session,
				getController(),
				secureInputShown,
				params,
				{ signal, context },
				true,
				binding,
			);
		},
	};
}

/** Create the enabled-only computer host prelude for one tool session. */
export function createComputerPrelude(
	session: ToolSession,
	createController: ComputerControllerFactory = currentSession =>
		new ComputerSupervisor(currentSession, undefined, undefined, callSessionTool),
): HostEvalPreludeDefinition {
	const controller = createController(session);
	const secureInputShown: SecureInputShown = { held: false, app: undefined };
	// Eval-first-use boundary: source/declaration assets stay unloaded until a
	// JavaScript or Python kernel actually asks for its enabled preludes.
	const { computerPreludeAssets } = require("./computer/prelude-definition");
	const dispose = ownComputerController(session, controller);
	session.registerDisposeCallback?.(dispose);

	return {
		name: "computer",
		// Read when the prompt is built, so a changed computer.takeover re-announces the prelude with the new text.
		get documentation() {
			return renderComputerPrompt(
				computerPreludeAssets.documentation,
				cfgComputerTakeover.get(session.settings),
				isActEnabled(session),
			);
		},
		inlineDocumentation: true,
		javascript: computerPreludeAssets.javascript,
		python: computerPreludeAssets.python,
		exports: ["computer"],
		get guidance() {
			return renderComputerPrompt(
				computerUsePrompt,
				cfgComputerTakeover.get(session.settings),
				isActEnabled(session),
			);
		},
		approval: computerApproval,
		enabled: () => cfgComputerEnabled.get(session.settings) === true,
		invoke: async (parameters, context) => {
			const parsed = getComputerParamsSchema()(parameters);
			if (parsed instanceof type.errors) {
				throw new ToolError(`computer received invalid arguments: ${parsed.summary}`);
			}
			return await invokeComputer(session, controller, secureInputShown, parsed, context);
		},
		status: describeComputerCall,
	};
}

/** Status-tree line for a completed computer call: `desktop.window(3).focus()`, `run(fn)`, `close`. */
function describeComputerCall(parameters: unknown): string | undefined {
	const parsed = getComputerParamsSchema()(parameters);
	if (parsed instanceof type.errors) return undefined;
	switch (parsed.action) {
		case "call":
			// Text `type`, `setValue` and `clipboard.write` enter is their first argument.
			return `desktop.${renderStatusCallChain(parsed.chain, step =>
				step.method === "type" || step.method === "setValue" || step.method === "clipboard.write" ? 0 : undefined,
			)}`;
		case "run":
			return `run(${parsed.fn !== undefined ? "fn" : (parsed.code?.trim().split("\n", 1)[0] ?? "")})`;
		case "act":
			return `desktop.window(${JSON.stringify(parsed.window)}).act(${JSON.stringify(parsed.intent)})`;
		case "expect":
			return `desktop.window(${JSON.stringify(parsed.window)}).expect(${JSON.stringify(parsed.condition)})`;
		case "capabilities":
		case "close":
			return parsed.action;
	}
}

async function invokeComputer(
	session: ToolSession,
	controller: ComputerController,
	secureInputShown: SecureInputShown,
	params: ComputerParams,
	context: Pick<EvalPreludeContext, "signal" | "context">,
	standalone = false,
	approval?: ComputerSessionSnapshot["approval"],
): Promise<AgentToolResult<unknown>> {
	throwIfAborted(context.signal);

	switch (params.action) {
		case "run":
		case "call":
			return await runComputer(session, controller, secureInputShown, params, context, standalone, approval);
		case "act": {
			assertActEnabled(session, "win.act");
			const options: WindowActOptions = { dryRun: params.dry_run === true };
			if (params.type !== undefined) options.type = params.type;
			if (params.setValue !== undefined) options.setValue = params.setValue;
			if (params.threshold !== undefined) options.threshold = params.threshold;
			const call = computerCaller(session, controller, params.timeout, context);
			const decision = await actInWindow(session, call, params.window, params.intent, options, context.signal);
			return {
				content: [{ type: "text", text: describeActDecision(params.intent, decision) }],
				details: { screenshots: [], value: decision } satisfies ComputerPreludeDetails,
			};
		}
		case "expect": {
			assertActEnabled(session, "win.expect");
			const call = computerCaller(session, controller, params.timeout, context);
			const verdict = await expectInWindow(
				session,
				call,
				params.window,
				params.condition,
				params.threshold === undefined ? {} : { threshold: params.threshold },
				context.signal,
			);
			return {
				content: [{ type: "text", text: describeExpectVerdict(params.condition, verdict) }],
				details: { screenshots: [], value: verdict.pass } satisfies ComputerPreludeDetails,
			};
		}
		case "capabilities": {
			const capabilities = await controller.capabilities(buildComputerSnapshot(session, true), context.signal);
			throwIfAborted(context.signal);
			return {
				content: [
					{
						type: "text",
						text: capabilities ? stringifyReturnValue(capabilities) : "Computer capabilities unavailable",
					},
				],
				details: capabilities,
			};
		}
		case "close":
			await controller.reset();
			throwIfAborted(context.signal);
			return { content: [{ type: "text", text: "Closed computer session" }] };
	}
}

/**
 * Direct-call runner for the calls one act helper makes, sharing one budget. Each call runs read-only when it
 * only inspects, like a cell's direct call.
 * @throws the call's own error, by name and message, when it fails.
 */
function computerCaller(
	session: ToolSession,
	controller: ComputerController,
	timeout: number | undefined,
	context: Pick<EvalPreludeContext, "signal" | "context">,
): ComputerCaller {
	const budgetMs = clampTimeout("computer", timeout, cfgToolsMaxTimeout.get(session.settings)) * 1000;
	const deadline = Date.now() + budgetMs;
	return async chain => {
		const remaining = deadline - Date.now();
		if (remaining <= 0) throw new ToolError(`Computer act helper timed out after ${budgetMs}ms`);
		const snapshot = buildComputerSnapshot(session, isReadOnlyComputerCall(chain), context.context);
		const run = await controller.run(renderComputerCall(chain), remaining, snapshot, context.signal, context.context);
		throwIfAborted(context.signal);
		if (run.error) throw new ToolError(`${run.error.name}: ${run.error.message}`);
		return run.returnValue;
	};
}

const COMPUTER_RUN_SCOPE: readonly string[] = ["desktop", "wait", "assert"];

function resolveComputerRunCode(params: ComputerRunParams | ComputerCallParams, standalone: boolean): string {
	if (params.action === "call") return renderComputerCall(params.chain, standalone);
	const code = params.code?.trim();
	const fn = params.fn?.trim();
	if (!code === !fn) throw new ToolError("Action 'run' requires exactly one of 'code' or 'fn'.");
	return fn ? renderFunctionRun(fn, COMPUTER_RUN_SCOPE, params.args ?? []) : code!;
}

/** Freezes the current session settings into the snapshot every worker command carries. */
function buildComputerSnapshot(
	session: ToolSession,
	readOnly: boolean,
	context?: EvalPreludeContext["context"],
): ComputerSessionSnapshot {
	const coordinateSafe = usesCoordinateSafeImageSizing(session.getActiveModel?.());
	const cap = (configured: number, safe: number) => (coordinateSafe ? Math.min(configured, safe) : configured);
	// A headless child can share Studio's process and schema, but not its foreground default.
	const refuseByDefault =
		process.env.WISA_RPC_INTERACTIVE_COMPUTER === "1" &&
		!isInteractiveStudioComputer(context) &&
		!session.settings.isConfigured(cfgComputerTakeover);
	return {
		cwd: session.cwd,
		sessionId: session.getEvalSessionId?.() ?? session.getSessionId?.() ?? "computer",
		agentId: session.getAgentId?.() ?? undefined,
		captureMaxWidth: cap(cfgComputerMaxWidth.get(session.settings), COORDINATE_SAFE_MAX_CAPTURE_WIDTH),
		captureMaxHeight: cap(cfgComputerMaxHeight.get(session.settings), COORDINATE_SAFE_MAX_CAPTURE_HEIGHT),
		display: cfgComputerDisplay.get(session.settings),
		readOnly,
		takeover: refuseByDefault ? "refuse" : cfgComputerTakeover.get(session.settings),
		displayTurn: computerTurnInFlight(session.getEvalKernelOwnerId?.() ?? undefined),
	};
}

async function runComputer(
	session: ToolSession,
	controller: ComputerController,
	secureInputShown: SecureInputShown,
	params: ComputerRunParams | ComputerCallParams,
	context: Pick<EvalPreludeContext, "signal" | "context">,
	standalone: boolean,
	approval?: ComputerSessionSnapshot["approval"],
): Promise<AgentToolResult<unknown>> {
	const signal = context.signal;
	const code = resolveComputerRunCode(params, standalone);
	// Direct inspection calls run read-only so the desktop guard backs the read approval tier.
	const readOnly = params.action === "call" ? isReadOnlyComputerCall(params.chain) : (params.read_only ?? false);
	const timeoutSeconds = clampTimeout("computer", params.timeout, cfgToolsMaxTimeout.get(session.settings));
	const snapshot = buildComputerSnapshot(session, readOnly, context.context);
	if (approval) snapshot.approval = approval;
	const run = await controller.run(code, timeoutSeconds * 1000, snapshot, signal, context.context);
	throwIfAborted(signal);

	const details: ComputerPreludeDetails = {
		code,
		readOnly: snapshot.readOnly,
		screenshots: run.screenshots,
		error: run.error,
	};
	if (run.returnValue !== undefined) details.value = run.returnValue;
	const capabilities = run.capabilities;
	if (capabilities) {
		details.backend = capabilities.backend;
		details.capturePermission = capabilities.capturePermission;
		details.inputPermission = capabilities.inputPermission;
		details.axPermission = capabilities.axPermission;
	}

	const textParts = run.displays
		.filter((content): content is { type: "text"; text: string } => content.type === "text")
		.map(content => content.text);
	if (standalone && run.returnValue !== undefined) textParts.push(stringifyReturnValue(run.returnValue));
	const text = textParts.join("\n");
	const cappedText = await enforceInlineByteCap(text, {
		saveArtifact: full => saveOutputArtifact(session, full),
	});
	const content: AgentToolResult<ComputerPreludeDetails>["content"] = [];
	for (const text of [
		screenStateNotice(capabilities),
		secureInputNoteForRun(secureInputShown, capabilities),
		cappedText,
	]) {
		if (text) content.push({ type: "text", text });
	}
	for (const image of run.displays) {
		if (image.type === "image") content.push({ ...image, detail: "original" });
	}
	if (run.error) content.push({ type: "text", text: `${run.error.name}: ${run.error.message}` });
	return { content, details, ...(run.error ? { isError: true } : {}) };
}

/**
 * The secure-input text for a run: the full note when secure input turned on or its reported holder changed since
 * the last unlocked run with capabilities, else one line that stands on its own, so a model whose context lost the
 * note (compaction, pruning, `/clear`, a resumed session) still reads what holds. A run without capabilities, or one
 * that ended locked (the lock note already says keys fail), leaves the record as it was.
 */
function secureInputNoteForRun(
	shown: SecureInputShown,
	capabilities: DesktopCapabilities | undefined,
): string | undefined {
	if (!capabilities || capabilities.screenLocked) return undefined;
	const repeat = capabilities.secureInput && shown.held && capabilities.secureInputApp === shown.app;
	shown.held = capabilities.secureInput;
	shown.app = capabilities.secureInputApp;
	return repeat ? secureInputReminder(capabilities) : secureInputNotice(capabilities);
}

function stringifyReturnValue(value: unknown): string {
	if (typeof value === "string") return value;
	try {
		return JSON.stringify(value, null, 2) ?? String(value);
	} catch {
		return String(value);
	}
}
