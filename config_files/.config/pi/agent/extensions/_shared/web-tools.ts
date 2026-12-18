/**
 * Discovery of the pi-web-access tools for read-only modes (plan, research).
 *
 * Why: the planner must research the internet through these tools (auditable, cached,
 * SSRF-protected) instead of curl through bash. They are identified by package provenance
 * (`sourceInfo.source`), not by name. pi-web-access lets users rename its tools, and the old
 * name regex missed `source_check`: a `web_enable` call activated it and the plan-mode guard
 * then blocked it.
 */

import assert from "node:assert";

export const WEB_PACKAGE = "pi-web-access";

// Used only when no tool carries provenance (older pi without sourceInfo).
const WEB_NAME_FALLBACK = /^(web_|fetch|search|get_search|source_check)/;

export interface ToolInfo {
	name: string;
	sourceInfo?: { source?: string; path?: string };
}

/** Names of the pi-web-access tools in `all`, de-duplicated, in input order. */
export function webToolsSelect(all: ToolInfo[]): string[] {
	assert(Array.isArray(all), "webToolsSelect: tools must be an array");
	const byProvenance = all.filter((t) => typeof t.sourceInfo?.source === "string" && t.sourceInfo.source.includes(WEB_PACKAGE));
	const picked = byProvenance.length > 0 ? byProvenance : all.filter((t) => WEB_NAME_FALLBACK.test(t.name));
	const names = [...new Set(picked.map((t) => t.name))];
	for (const n of names) assert(typeof n === "string" && n !== "", "webToolsSelect: tool name must be a non-empty string");
	return names;
}

/** One-paragraph hint naming the real web tools, injected into planning prompts and block messages. */
export function webToolsRender(names: string[]): string {
	assert(Array.isArray(names), "webToolsRender: names must be an array");
	let text: string;
	if (names.length === 0) {
		text = "No web tools are installed (pi-web-access missing), so ask the user for any external facts you need.";
	} else {
		text = `Web tools available: ${names.map((n) => `\`${n}\``).join(", ")}.`;
		// pi-web-access may lazily activate its tools; web_enable is the way to load them.
		if (names.includes("web_enable")) {
			text += " If one of them is not in your tool list, call `web_enable` first; the tools appear on the next request.";
		}
	}
	assert(text !== "", "webToolsRender: rendered text must be non-empty");
	return text;
}
