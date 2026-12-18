/**
 * pi-subagents support for read-only modes (plan, research).
 *
 * Why: the planner may delegate read-only work (parallel recon, web research briefs) when it
 * really pays off, but these modes must stay read-only. The plan-mode `tool_call` guard and
 * safe-bash never run inside child sessions, so children are constrained by pi-subagents' own
 * capability ceiling (agent + tool allowlists), and the parent-side guard below blocks call
 * shapes that would write outside the session artifacts (output paths, worktrees, host commands,
 * mutating management actions, resuming pre-plan writers).
 */

import assert from "node:assert";
import * as fs from "node:fs";
import * as path from "node:path";
import { pathToFileURL } from "node:url";
import type { ToolInfo } from "./web-tools.ts";

export const SUBAGENTS_PACKAGE = "pi-subagents";

// Used only when no tool carries provenance (older pi without sourceInfo).
// Names from pi-subagents' own RESERVED_TOOL_NAMES list (src/runs/background/wait-config.js) plus bg_wait.
const SUBAGENTS_NAME_FALLBACK = new Set([
	"subagent", "subagents_enable", "subagent_supervisor", "contact_supervisor", "intercom", "structured_output",
	"subagent_launch", "subagent_command", "watchdog_diff", "watchdog_ask", "watchdog_warn",
	"watchdog_permission_decision", "bg_wait",
]);

// pi-subagents rejects ceiling entries outside this pattern, so invalid config must never reach it.
const NAME_PATTERN = /^[A-Za-z0-9_.:-]+$/;

// Management actions that only read state. Anything else (including future actions) is blocked by construction.
// interrupt/stop are kept: stopping a child can never mutate the repo.
const READ_ONLY_ACTIONS = new Set([
	"list", "get", "models", "children.list", "guide", "validate", "status", "doctor", "mission.list", "mission.show",
	"lane.status", "refine.show", "inspector.status", "project.status", "command.status", "watchdog.status",
	"schedule.list", "schedule.show", "schedule.history", "interrupt", "stop",
]);

export interface SubagentsConfig {
	enabled: boolean;
	allowedAgents: string[];
	allowedTools: string[];
	allowedWorkflows: string[];
}

export const SUBAGENTS_DEFAULT: SubagentsConfig = {
	enabled: true,
	allowedAgents: ["scout", "researcher", "reviewer", "oracle", "evidence-auditor"],
	allowedTools: [
		"read", "grep", "find", "ls", "web_search", "fetch_content", "get_search_content", "source_check",
		"contact_supervisor", "watchdog_diff",
	],
	allowedWorkflows: ["parallel", "review"],
};

export type CeilingHandle = { update(ceiling: unknown): void; dispose(): void };
export type RegisterFn = (options: { sessionId: string; source: string; ceiling: unknown }) => CeilingHandle;

function isFromPackage(t: ToolInfo): boolean {
	return typeof t.sourceInfo?.source === "string" && t.sourceInfo.source.includes(SUBAGENTS_PACKAGE);
}

/** Names of pi-subagents tools in `all` (by provenance, else name fallback), de-duplicated, in input order. */
export function subagentsToolsSelect(all: ToolInfo[]): string[] {
	assert(Array.isArray(all), "subagentsToolsSelect: tools must be an array");
	const byProvenance = all.filter(isFromPackage);
	const picked = byProvenance.length > 0 ? byProvenance : all.filter((t) => SUBAGENTS_NAME_FALLBACK.has(t.name));
	const names = [...new Set(picked.map((t) => t.name))];
	for (const n of names) assert(typeof n === "string" && n !== "", "subagentsToolsSelect: tool name must be non-empty");
	return names;
}

function nameListNormalize(raw: unknown, fallback: string[]): string[] {
	if (!Array.isArray(raw)) return [...fallback];
	if (!raw.every((n) => typeof n === "string" && NAME_PATTERN.test(n))) return [...fallback];
	return [...new Set(raw as string[])];
}

/** Field-level merge with defaults: a broken field falls back alone, so one typo never disables the ceiling. */
export function subagentsConfigNormalize(raw: unknown): SubagentsConfig {
	const r = raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
	const cfg: SubagentsConfig = {
		enabled: typeof r.enabled === "boolean" ? r.enabled : SUBAGENTS_DEFAULT.enabled,
		// An explicit empty list is valid: pi-subagents reads it as "no agent can launch".
		allowedAgents: nameListNormalize(r.allowedAgents, SUBAGENTS_DEFAULT.allowedAgents),
		allowedTools: nameListNormalize(r.allowedTools, SUBAGENTS_DEFAULT.allowedTools),
		allowedWorkflows: nameListNormalize(r.allowedWorkflows, SUBAGENTS_DEFAULT.allowedWorkflows),
	};
	assert(cfg.allowedTools.length <= 256 && cfg.allowedAgents.length <= 256, "subagentsConfigNormalize: list too long");
	return cfg;
}

/**
 * Loads pi-subagents' capability-ceiling module from the installed package.
 * Why by provenance: plan-spec has no package.json and Node resolution from the extension dir does
 * not reach ~/.pi/agent/npm/node_modules. The registry lives on globalThis, so sharing it with the
 * copy pi-subagents loaded itself is safe.
 */
export async function subagentsCeilingModuleLoad(all: ToolInfo[]): Promise<{ register: RegisterFn } | { error: string }> {
	try {
		const tool = all.find(
			(t) => (t.name === "subagent" || t.name === "subagents_enable") && isFromPackage(t) && typeof t.sourceInfo?.path === "string",
		);
		if (!tool) return { error: "pi-subagents not installed" };
		let dir = path.dirname(tool.sourceInfo!.path!);
		let pkgDir: string | undefined;
		for (let i = 0; i <= 6; i++) {
			const pj = path.join(dir, "package.json");
			if (fs.existsSync(pj) && JSON.parse(fs.readFileSync(pj, "utf8")).name === SUBAGENTS_PACKAGE) {
				pkgDir = dir;
				break;
			}
			const up = path.dirname(dir);
			if (up === dir) break;
			dir = up;
		}
		if (!pkgDir) return { error: "pi-subagents package.json not found" };
		const pkg = JSON.parse(fs.readFileSync(path.join(pkgDir, "package.json"), "utf8"));
		const rel = pkg.exports?.["./capability-ceiling"]?.default;
		if (typeof rel !== "string") return { error: "installed pi-subagents has no capability-ceiling export" };
		const mod = await import(pathToFileURL(path.resolve(pkgDir, rel)).href);
		if (typeof mod.registerSubagentCapabilityCeiling !== "function") {
			return { error: "registerSubagentCapabilityCeiling missing in pi-subagents" };
		}
		return { register: mod.registerSubagentCapabilityCeiling as RegisterFn };
	} catch (e) {
		return { error: e instanceof Error ? e.message : String(e) };
	}
}

export interface SubagentsCallPolicy {
	// Prefix used in every block reason, e.g. "Plan mode" or "Research mode".
	modeLabel: string;
	// When set, `output` paths that pass this predicate are allowed instead of blocked. Receives an absolute path.
	outputAllowed?: (absPath: string) => boolean;
	// Human hint appended to output-related block reasons (e.g. "use an absolute path under <dir>/sources/").
	outputHint?: string;
}

/**
 * Policy for `subagent` and `subagent_launch` (one per workflow child) calls in a read-only mode.
 * The ceiling limits what children can do; this blocks what the parent call itself would write.
 */
export function subagentsCallCheck(
	toolName: string,
	input: any,
	cfg: SubagentsConfig,
	policy: SubagentsCallPolicy,
): { ok: true } | { ok: false; reason: string } {
	assert(typeof toolName === "string" && toolName !== "", "subagentsCallCheck: toolName required");
	assert(policy && typeof policy.modeLabel === "string" && policy.modeLabel !== "", "subagentsCallCheck: policy.modeLabel required");
	// pi-subagents accepts every field at the top level or inside `options`.
	const field = (k: string) => input?.[k] ?? input?.options?.[k];
	const block = (why: string) => ({ ok: false as const, reason: `${policy.modeLabel}: subagent call blocked (${why}).` });
	const hasOutput = (v: unknown) => typeof v === "string" && v !== "" && v !== "false";
	const outputBlock = () => block(`\`output\` must be an absolute path allowed in this mode; ${policy.outputHint ?? ""}`.trim());

	if (toolName === "subagent") {
		const action = field("action");
		if (action !== undefined && !READ_ONLY_ACTIONS.has(String(action))) return block(`action "${action}" is not read-only`);
		if (field("worktree") || field("isolation") === "worktree") return block("worktrees are not allowed in this mode");
		const output = field("output");
		if (hasOutput(output)) {
			if (!policy.outputAllowed) return block("omit `output`; the runtime keeps child output in the session artifacts dir");
			// Relative outputs would resolve outside the allowed dirs, so only absolute paths are judged.
			if (!(path.isAbsolute(String(output)) && policy.outputAllowed(path.normalize(String(output))))) return outputBlock();
		}
		// Without artifacts, relative agent outputs (scout's context.md) would resolve into the cwd.
		if (field("artifacts") === false) return block("`artifacts: false` is not allowed in this mode");
		if (field("machine") !== undefined) return block("remote or tab runners (`machine`) are not allowed in this mode");
		const workflow = field("workflow");
		// Named resources may run host commands (run-ci); raw scripts cannot call runs.host.
		if (typeof workflow === "string" && !workflow.includes("/") && !cfg.allowedWorkflows.includes(workflow)) {
			return block(`named workflow "${workflow}" is not allowed; allowed: ${cfg.allowedWorkflows.join(", ") || "(none)"}`);
		}
		return { ok: true };
	}
	if (toolName === "subagent_launch") {
		if (input?.worktree === true) return block("worktrees are not allowed in this mode");
		if (hasOutput(input?.output)) {
			if (!policy.outputAllowed) return block(`omit \`output\` on workflow children in this mode`);
			// Launch outputs are always absolute (pi-subagents docs/workflows.md).
			if (!policy.outputAllowed(path.normalize(String(input.output)))) return outputBlock();
		}
		if (Array.isArray(input?.commands) && input.commands.length > 0) return block("host commands are not allowed in this mode");
		// Resuming could revive a writer launched before the mode started.
		if (input?.resume !== undefined) return block("resume is disabled in this mode");
	}
	return { ok: true };
}

/** Paragraph injected in planning.md via {{subagents}}. */
export function subagentsRender(state: { available: true; cfg: SubagentsConfig } | { available: false; why: string }): string {
	let text: string;
	if (!state.available) {
		text = `Subagents are not available in plan mode (${state.why}).`;
	} else {
		const agents = state.cfg.allowedAgents.length ? state.cfg.allowedAgents.map((a) => `\`${a}\``).join(", ") : "(none)";
		text =
			"Subagents: `subagents_enable` then `subagent` are available, and you are authorized to use them on your own judgment, " +
			"but only when there is a solid reason, such as parallel read-only exploration of a large unfamiliar codebase or a focused " +
			"web research brief that would otherwise flood your context. Do not delegate what a few direct reads or greps answer, and " +
			`do not use a subagent to review the spec. Allowed agents: ${agents}. Children are read-only (no bash, write or edit). ` +
			"Do not pass `output`, `worktree`, or mutating actions; `resume` and `steer` are disabled. Treat child findings as leads: " +
			"verify decision-critical facts yourself before putting them in the spec.";
	}
	assert(text !== "", "subagentsRender: rendered text must be non-empty");
	return text;
}
