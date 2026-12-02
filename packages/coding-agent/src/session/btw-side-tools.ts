import { realpath } from "node:fs/promises";
import { type } from "@oh-my-pi/omptype";
import type { Tool, ToolCall, ToolResultMessage } from "@oh-my-pi/pi-ai";
import { WebSearchTool, webSearchSchema } from "../web/search";
import { btwWorkspaceReadTool, runBtwWorkspaceRead } from "./btw-workspace-read";
import type { SessionTools } from "./session-tools";

export type BtwToolActivity = {
	tool: "read_workspace_file" | "web_search";
	status: "running" | "complete" | "error";
};

// Don't accept undeclared provider overrides on a side-channel search.
const searchArgs = webSearchSchema.onUndeclaredKey("reject");
const unavailable = "This tool is unavailable in this side question.";
const blocked = "Web search is blocked by the session's tool permissions; /btw cannot request approval.";

function toolError(call: ToolCall, text: string): ToolResultMessage {
	return {
		role: "toolResult",
		toolCallId: call.id,
		toolName: call.name,
		content: [{ type: "text", text }],
		isError: true,
		timestamp: Date.now(),
	};
}

/** A closed dispatch list, independent of the main loop (no extension hooks, prompts, or raw tool frames). */
export async function prepareBtwSideTools(tools: SessionTools, cwd: string) {
	const read = tools.getBtwBuiltInTool("read");
	const search = tools.getBtwBuiltInTool("web_search");
	const web = search instanceof WebSearchTool ? search : undefined;
	const root = read ? await realpath(cwd) : undefined;
	const definitions: Tool[] = [];
	if (root !== undefined) definitions.push(btwWorkspaceReadTool);
	if (web) definitions.push({ name: web.name, description: web.description, parameters: searchArgs, strict: true });
	return {
		definitions,
		async run(
			call: ToolCall,
			signal: AbortSignal,
			onActivity?: (activity: BtwToolActivity) => void,
		): Promise<ToolResultMessage> {
			const tool = call.name;
			if (!((tool === "read_workspace_file" && root !== undefined) || (tool === "web_search" && web))) {
				return toolError(call, unavailable);
			}
			onActivity?.({ tool, status: "running" });
			let result: ToolResultMessage;
			if (tool === "read_workspace_file" && root !== undefined && read) {
				result = await runBtwWorkspaceRead(
					root,
					call,
					signal,
					absolutePath =>
						tools.getBtwBuiltInTool("read") === read && tools.allowsBtwTool(read, { path: absolutePath }, cwd),
				);
			} else if (web && tools.getBtwBuiltInTool("web_search") === web) {
				const params = searchArgs(call.arguments);
				if (params instanceof type.errors) {
					result = toolError(call, "Invalid web search arguments.");
				} else if (!tools.allowsBtwTool(web, params, cwd)) {
					result = toolError(call, blocked);
				} else {
					try {
						const found = await web.execute(call.id, params, signal);
						result = found.details.error
							? toolError(call, "Web search failed to retrieve results.")
							: {
									role: "toolResult",
									toolCallId: call.id,
									toolName: tool,
									content: found.content,
									isError: false,
									timestamp: Date.now(),
								};
					} catch {
						signal.throwIfAborted();
						result = toolError(call, "Web search failed to retrieve results.");
					}
				}
			} else {
				result = toolError(call, unavailable);
			}
			signal.throwIfAborted();
			onActivity?.({ tool, status: result.isError ? "error" : "complete" });
			return result;
		},
	};
}
