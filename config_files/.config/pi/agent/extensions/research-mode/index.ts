/**
 * research-mode: web research with restricted writes that ends in a footnoted report directory
 * `<reportsDir>/report_<timestamp>/` (report.md plus sources/ and notes/).
 *
 * Why this exists: deep research needs many web calls, scratch files and optional parallel
 * subagents, but must never touch the repo or databases. Writes are therefore confined to a
 * report dir created fresh at mode entry, bash is plan mode's read-only bash, and the final
 * report goes through submit_report so its citations are validated.
 *
 * Subagent design: children are read-only (the tool_call guard never runs inside child sessions,
 * so write paths could not be enforced there). The parent gives each child an absolute `output`
 * under <reportDir>/sources/ with outputMode "file-only"; the pi-subagents runtime persists the
 * child's final answer there, keeping the parent context small and the evidence auditable.
 *
 * The report style lives in prompts/research.md; code validates only the H1 and the footnotes.
 */

import assert from "node:assert";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { CustomEditor, getMarkdownTheme } from "@earendil-works/pi-coding-agent";
import { Box, Markdown, Text } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import { ansiFg, expandHome, timestamp } from "../_shared/mode-utils.ts";
import { isSafeBash } from "../_shared/safe-bash.ts";
import {
	type CeilingHandle,
	type RegisterFn,
	SUBAGENTS_DEFAULT,
	type SubagentsConfig,
	subagentsCallCheck,
	subagentsCeilingModuleLoad,
	subagentsConfigNormalize,
	subagentsToolsSelect,
} from "../_shared/subagents.ts";
import { webToolsRender, webToolsSelect } from "../_shared/web-tools.ts";
import { footnotesCheck } from "./footnotes.ts";
import { isSubagentsArtifactPath, reportDirContains, reportDirCreate } from "./report-dir.ts";

const EXT_DIR = path.dirname(new URL(import.meta.url).pathname);
const CONFIG_PATH = path.join(os.homedir(), ".pi", "agent", "research-mode.json");
const STATUS_KEY = "research-mode";
const CONTEXT_TYPE = "research-mode-context";
const ENTRY_TYPE = "research-mode";
// Distinct from ENTRY_TYPE so session_start state restore never picks up a view entry.
const VIEW_TYPE = "research-mode-view";
// Tool shipped by npm:@juicesharp/rpiv-ask-user-question (installed via `pi install`).
const ASK_TOOL = "ask_user_question";

interface Config {
	researchModel: string;
	researchThinking: string;
	reportsDir: string;
	accentColor: string;
	extraReadOnlyTools: string[];
	subagents: SubagentsConfig;
}

const DEFAULT_CONFIG: Config = {
	researchModel: "anthropic/claude-opus-5-5",
	researchThinking: "high",
	reportsDir: ".pi/reports",
	accentColor: "#f97316",
	extraReadOnlyTools: [],
	subagents: {
		enabled: true,
		allowedAgents: ["researcher", "scout", "evidence-auditor"],
		allowedTools: [...SUBAGENTS_DEFAULT.allowedTools],
		allowedWorkflows: ["parallel"],
	},
};

/** Config is re-read on every use so edits apply without /reload. Creates defaults on first run. */
function loadConfig(): Config {
	if (!fs.existsSync(CONFIG_PATH)) {
		fs.writeFileSync(CONFIG_PATH, `${JSON.stringify(DEFAULT_CONFIG, null, 2)}\n`);
		return { ...DEFAULT_CONFIG };
	}
	try {
		const merged = { ...DEFAULT_CONFIG, ...JSON.parse(fs.readFileSync(CONFIG_PATH, "utf8")) };
		// Field-level merge: a partial or broken subagents block keeps the defaults for the rest.
		merged.subagents = subagentsConfigNormalize({ ...DEFAULT_CONFIG.subagents, ...(merged.subagents ?? {}) });
		if (!Array.isArray(merged.extraReadOnlyTools)) merged.extraReadOnlyTools = [];
		return merged;
	} catch {
		return { ...DEFAULT_CONFIG };
	}
}

function readPrompt(name: string): string {
	return fs.readFileSync(path.join(EXT_DIR, "prompts", name), "utf8");
}

/** Paragraph injected in research.md via {{subagents}}. */
function researchSubagentsRender(
	state: { available: true; cfg: SubagentsConfig; reportDir: string } | { available: false; why: string },
): string {
	if (!state.available) {
		return `Subagents are not available in research mode (${state.why}). Do all research yourself with the web tools.`;
	}
	const agents = state.cfg.allowedAgents.length ? state.cfg.allowedAgents.map((a) => `\`${a}\``).join(", ") : "(none)";
	const dir = state.reportDir;
	const text = `Subagents are available and encouraged when the topic splits into 3+ independent subtopics or the source volume would flood your context. Allowed agents: ${agents}. Children are read-only: they cannot write files; the runtime saves their final answer to the \`output\` path you give. Call \`subagents_enable\` first if \`subagent\` is not in your tool list. Fan out with one workflow script, written as a \`\`\`js workflow fenced block in your reply, followed in the same reply by subagent({ workflow: true }):

\`\`\`js workflow
const topics = [
  { slug: "pricing", brief: "Research ... Cite every claim with its URL." },
  { slug: "benchmarks", brief: "Research ... Cite every claim with its URL." },
];
const results = await runs.all(topics.map((t) => ({
  key: t.slug,
  agent: "researcher",
  task: t.brief,
  output: "${dir}/sources/" + t.slug + ".md",
  outputMode: "file-only",
})));
return results.map((r) => ({ key: r.key, ok: r.ok, output: r.outputReference ?? r.output }));
\`\`\`

Rules: \`output\` must be an absolute path under ${dir}/sources/; never pass \`worktree\`, \`machine\`, \`artifacts: false\`, or mutating actions; \`resume\` is disabled. After the run, read the files under sources/ and verify decision-critical claims yourself (fetch_content / source_check) before citing them. Cite the original web URLs from the child files, not the child files themselves.`;
	assert(text !== "", "researchSubagentsRender: rendered text must be non-empty");
	return text;
}

interface SavedState {
	tools: string[];
	model?: string;
	thinking?: string;
}

// Snapshot of a submitted report: renders without file I/O and survives the file being moved or deleted.
interface ReportView {
	path: string;
	markdown: string;
}

export default function researchModeExtension(pi: ExtensionAPI): void {
	let researching = false;
	let saved: SavedState | undefined;
	let reportDir = "";
	let reportSubmitted: { path: string; markdown: string } | undefined;
	let cwd = process.cwd();
	// pi-subagents capability ceiling registered while researching; undefined means subagents are unavailable.
	let ceiling: CeilingHandle | undefined;
	let ceilingRegister: RegisterFn | undefined;
	// Why subagents are unavailable, surfaced in the prompt and in block messages.
	let subagentsWhy = "not initialized";
	// One warning per mode entry, so a missing package does not nag every turn.
	let subagentsWarned = false;

	// ---------------------------------------------------------------- helpers

	function reportsDirAbs(cfg: Config): string {
		return path.resolve(cwd, expandHome(cfg.reportsDir));
	}

	function webToolsNames(): string[] {
		return webToolsSelect(pi.getAllTools() as any[]);
	}

	/**
	 * Tools activated in research mode. Anything else is dropped, whatever other extensions registered.
	 * Subagents enter only through the loader plus `subagent_launch` (see plan-spec for the reason).
	 * write/edit are active but confined to the report dir by the tool_call guard.
	 */
	function researchToolsActive(cfg: Config): string[] {
		const all = pi.getAllTools().map((t: any) => t.name as string);
		const base = ["read", "grep", "find", "ls", "bash", "write", "edit", "submit_report", ASK_TOOL, ...cfg.extraReadOnlyTools];
		const sub = ceiling ? [all.includes("subagents_enable") ? "subagents_enable" : "subagent", "subagent_launch"] : [];
		return [...new Set([...base, ...webToolsNames(), ...sub])].filter((n) => all.includes(n));
	}

	/** Tools the guard lets through: the active set plus pi-subagents tools the loader may activate later. */
	function researchToolsAllowed(cfg: Config): string[] {
		const sub = ceiling ? subagentsToolsSelect(pi.getAllTools() as any[]) : [];
		return [...new Set([...researchToolsActive(cfg), ...sub])];
	}

	function subagentsCeilingDispose(): void {
		ceiling?.dispose();
		ceiling = undefined;
	}

	/**
	 * Registers (or live-updates) the read-only capability ceiling for this session. Must run before any
	 * subagent tool is reachable. Any failure fails closed: no ceiling means no subagent tools.
	 */
	async function research_subagentsCeilingApply(ctx: ExtensionContext, cfg: Config): Promise<void> {
		if (!cfg.subagents.enabled) {
			subagentsCeilingDispose();
			subagentsWhy = "disabled in research-mode.json";
			return;
		}
		// denyExtensions stays false: researcher needs pi-web-access tools; the tool allowlist keeps children read-only.
		const policy = { allowedAgents: cfg.subagents.allowedAgents, allowedTools: cfg.subagents.allowedTools, denyExtensions: false };
		const failClosed = (why: string) => {
			subagentsCeilingDispose();
			subagentsWhy = why;
			if (!subagentsWarned) ctx.ui.notify(`research-mode: subagents disabled in research mode: ${why}`, "warning");
			subagentsWarned = true;
		};
		try {
			if (ceiling) return void ceiling.update(policy);
			if (!ceilingRegister) {
				const loaded = await subagentsCeilingModuleLoad(pi.getAllTools() as any[]);
				if ("error" in loaded) return failClosed(loaded.error);
				ceilingRegister = loaded.register;
			}
			ceiling = ceilingRegister({ sessionId: ctx.sessionManager.getSessionId(), source: "research-mode", ceiling: policy });
			assert(ceiling && typeof ceiling.dispose === "function", "research-mode: invalid capability ceiling handle");
		} catch (e) {
			failClosed(e instanceof Error ? e.message : String(e));
		}
	}

	async function research_applyModel(ctx: ExtensionContext, spec: string, thinking: string): Promise<void> {
		const [provider, ...rest] = spec.split("/");
		const model = ctx.modelRegistry.find(provider, rest.join("/"));
		if (!model) return void ctx.ui.notify(`research-mode: model not found: ${spec}. Keeping current model.`, "warning");
		const ok = await pi.setModel(model);
		if (!ok) return void ctx.ui.notify(`research-mode: no auth for ${spec}. Keeping current model.`, "warning");
		pi.setThinkingLevel(thinking as any);
	}

	function applyResearchUi(ctx: ExtensionContext, cfg: Config): void {
		const color = ansiFg(cfg.accentColor);
		ctx.ui.setStatus(STATUS_KEY, color("\x1b[1m RESEARCH MODE \x1b[22m"));
		ctx.ui.setWorkingMessage("Researching...");
		// The border getter ignores reassignments so pi's own border updates cannot undo the orange.
		class ResearchEditor extends CustomEditor {
			constructor(tui: any, theme: any, kb: any) {
				super(tui, theme, kb);
				Object.defineProperty(this, "borderColor", { get: () => color, set: () => {}, configurable: true });
			}
		}
		ctx.ui.setEditorComponent((tui: any, theme: any, kb: any) => new ResearchEditor(tui, theme, kb));
	}

	function clearUi(ctx: ExtensionContext): void {
		ctx.ui.setStatus(STATUS_KEY, undefined);
		ctx.ui.setWorkingMessage();
		ctx.ui.setEditorComponent(undefined);
	}

// Mode flag on globalThis: both extensions are separate instances, and tool names (submit_*) are active outside the modes too.
	function modeFlagSet(on: boolean): void {
		const g = globalThis as any;
		g.__piModeActive = { ...g.__piModeActive, research: on };
	}

	function persist(): void {
		pi.appendEntry(ENTRY_TYPE, { researching, saved, reportDir });
	}

	/** Returns false when entry is refused (plan mode active). */
	async function enterResearch(ctx: ExtensionContext): Promise<boolean> {
		// Two modes swapping tools, editor and ceiling at once would corrupt each other's saved state.
		if ((globalThis as any).__piModeActive?.plan) {
			ctx.ui.notify("Leave plan mode first (/plan off).", "error");
			return false;
		}
		const cfg = loadConfig();
		if (!researching) {
			saved = {
				tools: pi.getActiveTools(),
				model: ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : undefined,
				thinking: pi.getThinkingLevel(),
			};
			// Created now to reserve the timestamp name; an empty leftover dir is harmless.
			reportDir = reportDirCreate(reportsDirAbs(cfg), timestamp());
			researching = true;
			modeFlagSet(true);
			subagentsWarned = false;
			await research_applyModel(ctx, cfg.researchModel, cfg.researchThinking);
		}
		await research_subagentsCeilingApply(ctx, cfg);
		pi.setActiveTools(researchToolsActive(cfg));
		applyResearchUi(ctx, cfg);
		persist();
		return true;
	}

	async function leaveResearch(ctx: ExtensionContext, opts: { restoreModel: boolean }): Promise<void> {
		// Already-launched async children keep their retained ceiling snapshot.
		subagentsCeilingDispose();
		if (researching && saved) {
			pi.setActiveTools(saved.tools);
			if (opts.restoreModel && saved.model) await research_applyModel(ctx, saved.model, saved.thinking ?? "medium");
		}
		researching = false;
		modeFlagSet(false);
		saved = undefined;
		reportDir = "";
		clearUi(ctx);
		persist();
	}

	// ---------------------------------------------------------------- submit_report tool

	pi.registerTool({
		name: "submit_report",
		label: "Submit report",
		description:
			"Finish research: save the final report as report.md inside the current report dir. The markdown must start with '# <title>' and cite every web-derived claim with markdown footnotes ([^n] references plus '[^n]: [Title](https://...)' definitions). Calling it again overwrites report.md with a revised version.",
		parameters: Type.Object({
			title: Type.String({ description: "Short report title" }),
			markdown: Type.String({ description: "Full report markdown, starting with '# <title>', with footnote citations." }),
		}),
		async execute(_id: string, params: { title: string; markdown: string }) {
			const fail = (text: string) => ({ content: [{ type: "text", text }], details: {}, isError: true });
			if (!researching) return fail("submit_report is only available in research mode.");
			const md = params.markdown ?? "";
			if (md.trim() === "") return fail("The report markdown is empty.");
			const problems = footnotesCheck(md);
			if (problems.length) return fail(`Report rejected. ${problems.join(" ")} Fix and call submit_report again.`);

			assert(path.isAbsolute(reportDir), "research-mode: reportDir must be absolute while researching");
			fs.mkdirSync(reportDir, { recursive: true });
			const file = path.join(reportDir, "report.md");
			// Temp file then rename: a half-written report is never left behind.
			const tmp = `${file}.tmp`;
			const text = md.endsWith("\n") ? md : `${md}\n`;
			fs.writeFileSync(tmp, text);
			fs.renameSync(tmp, file);
			reportSubmitted = { path: file, markdown: text };
			return {
				content: [{ type: "text", text: `Report saved to ${file}. Stop now and wait for the user's decision.` }],
				details: { path: file },
				terminate: true,
			};
		},
	});

	// Report card in the transcript: fully expanded because reviewing the whole report is its purpose.
	// Malformed entries degrade to a dim notice so they never break transcript rendering.
	pi.registerEntryRenderer<ReportView>(VIEW_TYPE, (entry: any, _opts: any, theme: any) => {
		const data = entry.data as Partial<ReportView> | undefined;
		if (!data || typeof data.markdown !== "string" || data.markdown === "") {
			return new Text(theme.fg("dim", "research-mode: report content unavailable"), 0, 0);
		}
		const box = new Box(1, 1, (t: string) => theme.bg("customMessageBg", t));
		box.addChild(new Text(theme.fg("accent", theme.bold(`Research report: ${data.path}`)), 0, 0));
		box.addChild(new Markdown(data.markdown, 0, 0, getMarkdownTheme()));
		return box;
	});

	// ---------------------------------------------------------------- guards and context

	pi.on("tool_call", async (event: any) => {
		if (!researching) return;
		assert(path.isAbsolute(reportDir), "research-mode: reportDir must be absolute while researching");
		const cfg = loadConfig();
		const name: string = event.toolName;
		if (!researchToolsAllowed(cfg).includes(name)) {
			// pi-subagents re-adds subagents_enable every turn, so explain why it is refused.
			if (!ceiling && subagentsToolsSelect(pi.getAllTools() as any[]).includes(name)) {
				return { block: true, reason: `Research mode: subagents unavailable (${subagentsWhy}).` };
			}
			return { block: true, reason: `Research mode: tool "${name}" is not allowed.` };
		}

		if (name === "bash") {
			const verdict = isSafeBash(String(event.input?.command ?? ""));
			if (!verdict.ok && verdict.network) {
				// Point to the web tools so the agent researches through them instead of curl.
				return {
					block: true,
					reason: `Research mode: bash command blocked (${verdict.reason}). Do not use bash for internet access. ${webToolsRender(webToolsNames())}\nCommand: ${event.input?.command}`,
				};
			}
			if (!verdict.ok) {
				return {
					block: true,
					reason: `Research mode: bash command blocked (${verdict.reason}). Use read-only commands or ask the user.\nCommand: ${event.input?.command}`,
				};
			}
		}

		if (name === "write" || name === "edit") {
			const abs = path.resolve(cwd, expandHome(String(event.input?.path ?? "").replace(/^@/, "")));
			// report.md must go through submit_report so it passes footnote validation and triggers the review menu.
			if (abs === path.join(reportDir, "report.md")) {
				return { block: true, reason: "Research mode: write the final report with submit_report, not write/edit." };
			}
			// Everything inside the report dir is research-owned: it was created fresh at mode entry.
			if (!reportDirContains(reportDir, abs)) {
				return {
					block: true,
					reason: `Research mode: files can only be created inside the report dir ${reportDir}/ (e.g. notes/, sources/). Existing project files are read-only.`,
				};
			}
		}

		if (name === "subagent" || name === "subagent_launch") {
			const verdict = subagentsCallCheck(name, event.input, cfg.subagents, {
				modeLabel: "Research mode",
				outputHint: `use an absolute path under ${reportDir}/sources/`,
				outputAllowed: (p: string) =>
					(reportDirContains(reportDir, p) && p !== path.join(reportDir, "report.md")) || isSubagentsArtifactPath(p, cwd),
			});
			if (!verdict.ok) return { block: true, reason: verdict.reason };
		}
	});

	pi.on("before_agent_start", async (event: any, ctx: ExtensionContext) => {
		if (!researching || event.messageType !== "user") return;
		const cfg = loadConfig();
		// Applies research-mode.json edits to the ceiling live; a no-op update on success.
		await research_subagentsCeilingApply(ctx, cfg);
		const content = readPrompt("research.md")
			.replaceAll("{{report_dir}}", reportDir)
			.replace("{{web_tools}}", () => webToolsRender(webToolsNames()))
			.replace("{{subagents}}", () =>
				researchSubagentsRender(ceiling ? { available: true, cfg: cfg.subagents, reportDir } : { available: false, why: subagentsWhy }),
			);
		// A placeholder typo would otherwise reach the model silently.
		assert(!content.includes("{{"), "research-mode: unreplaced placeholder in research.md");
		return { message: { customType: CONTEXT_TYPE, content, display: false } };
	});

	// Drop stale research instructions once we left research mode.
	pi.on("context", async (event: any) => {
		if (researching) return;
		return { messages: event.messages.filter((m: any) => m.customType !== CONTEXT_TYPE) };
	});

	// ---------------------------------------------------------------- report review and decision

	pi.on("agent_settled", async (_event: any, ctx: ExtensionContext) => {
		if (!researching || !reportSubmitted) return;
		const { path: file, markdown } = reportSubmitted;
		reportSubmitted = undefined;
		// Appended before the hasUI check: durable record of every submitted report, shown on /resume.
		pi.appendEntry<ReportView>(VIEW_TYPE, { path: file, markdown });
		if (!ctx.hasUI) return void console.log(`research-mode: saved ${file}`);

		const KEEP = "1. Keep researching: stay in research mode and type follow-ups; the report can be revised (Esc)";
		const EXIT = "2. Exit research mode (restore tools, model and editor)";
		const choice = await ctx.ui.select(`Report saved: ${file}\nScroll up to review it. What next?`, [KEEP, EXIT]);
		if (choice === EXIT) {
			await leaveResearch(ctx, { restoreModel: true });
			ctx.ui.notify(`Report kept at ${file}`, "info");
			return;
		}
		// Esc maps to "keep researching" so dismissing the menu never loses the mode by accident.
		ctx.ui.notify("Still in research mode. Type follow-ups; the agent will revise report.md via submit_report.", "info");
	});

	// ---------------------------------------------------------------- /research command

	pi.registerCommand("research", {
		description: "Research mode (web research, writes only inside the report dir). /research [text|@file] | off",
		getArgumentCompletions: (prefix: string) => {
			const items = ["off"].filter((i) => i.startsWith(prefix)).map((i) => ({ value: i, label: i }));
			return items.length ? items : null;
		},
		handler: async (rawArgs: string, ctx: any) => {
			cwd = ctx.cwd ?? cwd;
			const args = (rawArgs ?? "").trim();

			if (args === "off") {
				await leaveResearch(ctx, { restoreModel: true });
				return void ctx.ui.notify("Research mode off.", "info");
			}

			let prompt = args;
			if (args.startsWith("@")) {
				const [fileTok, ...extra] = args.split(/\s+/);
				const file = path.resolve(cwd, expandHome(fileTok.slice(1)));
				try {
					prompt = `${fs.readFileSync(file, "utf8")}\n${extra.join(" ")}`.trim();
				} catch {
					return void ctx.ui.notify(`Cannot read prompt file: ${file}`, "error");
				}
			}

			if (!(await enterResearch(ctx))) return;
			if (prompt) pi.sendUserMessage(prompt);
			else ctx.ui.notify(`Research mode on. Report dir: ${reportDir}. Describe what to research.`, "info");
		},
	});

	// ---------------------------------------------------------------- session restore

	pi.on("session_start", async (_event: any, ctx: ExtensionContext) => {
		cwd = ctx.cwd ?? cwd;
		const entry = ctx.sessionManager
			.getEntries()
			.filter((e: any) => e.type === "custom" && e.customType === ENTRY_TYPE)
			.pop() as any;
		if (entry?.data?.researching && typeof entry.data.reportDir === "string" && path.isAbsolute(entry.data.reportDir)) {
			researching = true;
			modeFlagSet(true);
			saved = entry.data.saved;
			reportDir = entry.data.reportDir;
			// The dir may have been removed between sessions; the write guard assumes it exists.
			fs.mkdirSync(reportDir, { recursive: true });
			subagentsWarned = false;
			const cfg = loadConfig();
			await research_subagentsCeilingApply(ctx, cfg);
			pi.setActiveTools(researchToolsActive(cfg));
			applyResearchUi(ctx, cfg);
		} else {
			modeFlagSet(false);
			subagentsCeilingDispose();
		}
	});

	// The ceiling registry lives on globalThis and outlives this extension instance, so a registration
	// left behind would keep restricting the old session id after reloads or session switches.
	pi.on("session_shutdown", async () => {
		subagentsCeilingDispose();
	});
}
