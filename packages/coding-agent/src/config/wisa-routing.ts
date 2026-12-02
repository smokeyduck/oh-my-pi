import type { Api } from "@oh-my-pi/pi-ai/types";
import { classifyModel } from "@oh-my-pi/pi-catalog/compat/taxonomy";

/** Media endpoints belong to the gateway, not the saved provider's name. */
export function isAskWisaEndpoint(baseUrl: string | undefined): boolean {
	if (!baseUrl) return false;
	try {
		const url = new URL(baseUrl);
		return (
			url.origin === "https://api.askwisa.com" &&
			url.pathname.replace(/\/$/, "") === "/v1" &&
			!url.search &&
			!url.hash
		);
	} catch {
		return false;
	}
}

/** Chat family defaults remain opt-in for the seeded Wisa provider. */
export function isWisaGateway(provider: string, baseUrl: string | undefined): boolean {
	return provider === "wisa" && isAskWisaEndpoint(baseUrl);
}

/** Recover known media-only routes from old manually saved and cached chat rows. */
export function askWisaMediaApi(id: string, api: Api): Api | undefined {
	if (api !== "openai-completions" && api !== "openai-responses" && api !== "anthropic-messages") return undefined;
	id = id.toLowerCase();
	if (/^(?:gpt-image-|nano-banana(?:-|$))/.test(id)) return "openai-images";
	if (/^grok-imagine-video(?:-|$)/.test(id)) return "openrouter-video";
	if (/^grok-voice-tts(?:-|$)/.test(id)) return "openai-speech";
	return undefined;
}

/** Explicit provider/model APIs take precedence; never apply to arbitrary gateways. */
export function wisaModelApi(id: string): Api {
	const identity = classifyModel("wisa", id, { lenient: true });
	if (identity.class === "anthropic") return "anthropic-messages";
	if (identity.class === "openai") return "openai-responses";
	return "openai-completions";
}
