/**
 * plan-spec: read-only planning mode that ends in a plan_spec_<timestamp>.md file,
 * followed by a guided choice of how to run the implementation.
 *
 * Why this exists: planning should be cheap to tweak (prompts/planning.md, plan-spec.json),
 * impossible to turn into accidental writes, and hand a self-contained spec to the
 * implementation agent (often a different model with a fresh context).
 *
 * Each submitted spec is paired with a prompt_<timestamp>.md holding the user's raw prompts and
 * ask_user_question answers of the planning session (captured from events, zero model tokens).
 *
 * plan-spec.json `requiredSections` defines the spec contract (names, descriptions, order):
 * it drives the planning prompt, the submit_plan schema and the submit_plan validation.
 */

import assert from "node:assert";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { CustomEditor, getMarkdownTheme } from "@earendil-works/pi-coding-agent";
import { Box, Markdown, Text } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import { isSafeBash } from "../_shared/safe-bash.ts";
import { type PlanTranscript, faqFromQuestionnaire, transcriptNormalize, transcriptRender } from "./transcript.ts";
import { type Section, sectionsCheck, sectionsNamesInline, sectionsNormalize, sectionsRender } from "./sections.ts";
import {
	type CeilingHandle,
	type RegisterFn,
	SUBAGENTS_DEFAULT,
	type SubagentsConfig,
	subagentsCallCheck,
	subagentsCeilingModuleLoad,
	subagentsConfigNormalize,
	subagentsRender,
	subagentsToolsSelect,
} from "../_shared/subagents.ts";
import { ansiFg, expandHome, timestamp } from "../_shared/mode-utils.ts";
import { webToolsRender, webToolsSelect } from "../_shared/web-tools.ts";

const EXT_DIR = path.dirname(new URL(import.meta.url).pathname);
const CONFIG_PATH = path.join(os.homedir(), ".pi", "agent", "plan-spec.json");
const STATUS_KEY = "plan-spec";
const CONTEXT_TYPE = "plan-spec-context";
const ENTRY_TYPE = "plan-spec";
// Distinct from ENTRY_TYPE so session_start state restore never picks up a view entry.
const VIEW_TYPE = "plan-spec-view";
// Tool shipped by npm:@juicesharp/rpiv-ask-user-question (installed via `pi install`).
const ASK_TOOL = "ask_user_question";

interface Config {
	planningModel: string;
	planningThinking: string;
	implementationModel: string;
	implementationThinking: string;
	extraReadOnlyTools: string[];
	requiredSections: Section[];
	plansDir: string;
	accentColor: string;
	subagents: SubagentsConfig;
}

const DEFAULT_CONFIG: Config = {
	planningModel: "anthropic/claude-opus-5-5",
	planningThinking: "high",
	implementationModel: "anthropic/claude-sonnet-5-5",
	implementationThinking: "medium",
	extraReadOnlyTools: [],
	requiredSections: [
		{ name: "Goal", description: "what improves and who benefits (outcome, not steps)." },
		{ name: "Non-Goals", description: "work readers could expect that this plan leaves out." },
		{
			name: "Changes",
			description: "grouped by behavior; include chosen approach, interfaces, config, compatibility, edge cases.",
		},
		{ name: "Verification", description: "concrete checks with expected results, covering success and failure cases." },
		{ name: "Assumptions", description: "defaults chosen on the user's behalf and their impact." },
	],
	plansDir: ".pi/plans",
	accentColor: "#a855f7",
	subagents: SUBAGENTS_DEFAULT,
};

/** Config is re-read on every use so edits apply without /reload. Creates defaults on first run. */
function loadConfig(): Config {
	if (!fs.existsSync(CONFIG_PATH)) {
		fs.writeFileSync(CONFIG_PATH, `${JSON.stringify(DEFAULT_CONFIG, null, 2)}\n`);
		return { ...DEFAULT_CONFIG };
	}
	try {
		const merged = { ...DEFAULT_CONFIG, ...JSON.parse(fs.readFileSync(CONFIG_PATH, "utf8")) };
		// A broken section list must never disable validation or produce an empty prompt list.
		merged.requiredSections = sectionsNormalize(merged.requiredSections) ?? DEFAULT_CONFIG.requiredSections;
		// Field-level merge: a partial or broken subagents block keeps the defaults for the rest.
		merged.subagents = subagentsConfigNormalize(merged.subagents);
		return merged;
	} catch {
		return { ...DEFAULT_CONFIG };
	}
}

function readPrompt(name: string): string {
	return fs.readFileSync(path.join(EXT_DIR, "prompts", name), "utf8");
}

function latestSpec(plansDir: string): string | undefined {
	if (!fs.existsSync(plansDir)) return undefined;
	// The prefix matters: it keeps the sibling prompt_*.md files from ever being picked as a spec.
	const files = fs.readdirSync(plansDir).filter((f) => /^plan_spec_.*\.md$/.test(f)).sort();
	return files.length ? path.join(plansDir, files[files.length - 1]) : undefined;
}

interface SavedState {
	tools: string[];
	model?: string;
	thinking?: string;
}

// Snapshot of a submitted plan: renders without file I/O and survives the file being moved or deleted.
interface PlanView {
	path: string;
	markdown: string;
}

export default function planSpecExtension(pi: ExtensionAPI): void {
	let planning = false;
	let saved: SavedState | undefined;
	let specSubmitted: { path: string; markdown: string } | undefined;
	let cwd = process.cwd();
	// Raw user prompts and ask_user_question answers of the current planning session, written
	// next to every submitted spec so the user can see what was asked. Captured from events, zero model tokens.
	let transcript: PlanTranscript = { prompts: [], faq: [] };
	// pi-subagents capability ceiling registered while planning; undefined means subagents are unavailable.
	let ceiling: CeilingHandle | undefined;
	let ceilingRegister: RegisterFn | undefined;
	// Why subagents are unavailable, surfaced in the planning prompt and in block messages.
	let subagentsWhy = "not initialized";
	// One warning per plan-mode entry, so a missing package does not nag every turn.
	let subagentsWarned = false;

	// ---------------------------------------------------------------- helpers

	function plansDirAbs(cfg: Config): string {
		return path.resolve(cwd, cfg.plansDir);
	}

	/** pi-web-access tools (registered, not just active), used for the allowlist and planner hints. */
	function webToolsNames(): string[] {
		return webToolsSelect(pi.getAllTools() as any[]);
	}

	/**
	 * Tools activated when entering planning. Anything else is dropped, whatever other extensions registered.
	 * Subagents enter only through the loader (keeps the big `subagent` schema out until needed), plus
	 * `subagent_launch`: pi-subagents offers workflow children to tool_call handlers only when it is active,
	 * and it is deferred, so the model never sees it.
	 */
	function planningToolsActive(cfg: Config): string[] {
		const all = pi.getAllTools().map((t: any) => t.name as string);
		const base = ["read", "grep", "find", "ls", "bash", "submit_plan", ASK_TOOL, ...cfg.extraReadOnlyTools];
		const sub = ceiling ? [all.includes("subagents_enable") ? "subagents_enable" : "subagent", "subagent_launch"] : [];
		return [...new Set([...base, ...webToolsNames(), ...sub])].filter((n) => all.includes(n));
	}

	/** Tools the guard lets through: the active set plus pi-subagents tools the loader may activate later. */
	function planningToolsAllowed(cfg: Config): string[] {
		const sub = ceiling ? subagentsToolsSelect(pi.getAllTools() as any[]) : [];
		return [...new Set([...planningToolsActive(cfg), ...sub])];
	}

	function subagentsCeilingDispose(): void {
		ceiling?.dispose();
		ceiling = undefined;
	}

	/**
	 * Registers (or live-updates) the read-only capability ceiling for this session. Must run before any
	 * subagent tool is reachable. Any failure fails closed: no ceiling means no subagent tools.
	 */
	async function subagentsCeilingApply(ctx: ExtensionContext, cfg: Config): Promise<void> {
		if (!cfg.subagents.enabled) {
			subagentsCeilingDispose();
			subagentsWhy = "disabled in plan-spec.json";
			return;
		}
		// denyExtensions stays false: researcher needs pi-web-access tools; the tool allowlist keeps children read-only.
		const policy = { allowedAgents: cfg.subagents.allowedAgents, allowedTools: cfg.subagents.allowedTools, denyExtensions: false };
		const failClosed = (why: string) => {
			subagentsCeilingDispose();
			subagentsWhy = why;
			if (!subagentsWarned) ctx.ui.notify(`plan-spec: subagents disabled in plan mode: ${why}`, "warning");
			subagentsWarned = true;
		};
		try {
			if (ceiling) return void ceiling.update(policy);
			if (!ceilingRegister) {
				const loaded = await subagentsCeilingModuleLoad(pi.getAllTools() as any[]);
				if ("error" in loaded) return failClosed(loaded.error);
				ceilingRegister = loaded.register;
			}
			ceiling = ceilingRegister({ sessionId: ctx.sessionManager.getSessionId(), source: "plan-spec", ceiling: policy });
			assert(ceiling && typeof ceiling.dispose === "function", "plan-spec: invalid capability ceiling handle");
		} catch (e) {
			failClosed(e instanceof Error ? e.message : String(e));
		}
	}

	async function applyModel(ctx: ExtensionContext, spec: string, thinking: string): Promise<void> {
		const [provider, ...rest] = spec.split("/");
		const model = ctx.modelRegistry.find(provider, rest.join("/"));
		if (!model) return void ctx.ui.notify(`plan-spec: model not found: ${spec}. Keeping current model.`, "warning");
		const ok = await pi.setModel(model);
		if (!ok) return void ctx.ui.notify(`plan-spec: no auth for ${spec}. Keeping current model.`, "warning");
		pi.setThinkingLevel(thinking as any);
	}

	function applyPlanningUi(ctx: ExtensionContext, cfg: Config): void {
		const color = ansiFg(cfg.accentColor);
		ctx.ui.setStatus(STATUS_KEY, color("\x1b[1m PLAN MODE (read-only) \x1b[22m"));
		ctx.ui.setWorkingMessage("Planning...");
		// The border getter ignores reassignments so pi's own border updates cannot undo the purple.
		class PlanEditor extends CustomEditor {
			constructor(tui: any, theme: any, kb: any) {
				super(tui, theme, kb);
				Object.defineProperty(this, "borderColor", { get: () => color, set: () => {}, configurable: true });
			}
		}
		ctx.ui.setEditorComponent((tui: any, theme: any, kb: any) => new PlanEditor(tui, theme, kb));
	}

	function clearUi(ctx: ExtensionContext): void {
		ctx.ui.setStatus(STATUS_KEY, undefined);
		ctx.ui.setWorkingMessage();
		ctx.ui.setEditorComponent(undefined);
	}

// Mode flag on globalThis: both extensions are separate instances, and tool names (submit_*) are active outside the modes too.
	function modeFlagSet(on: boolean): void {
		const g = globalThis as any;
		g.__piModeActive = { ...g.__piModeActive, plan: on };
	}

	function persist(): void {
		pi.appendEntry(ENTRY_TYPE, { planning, saved, transcript });
	}

	async function enterPlanning(ctx: ExtensionContext): Promise<void> {
		const cfg = loadConfig();
		if (!planning) {
			saved = {
				tools: pi.getActiveTools(),
				model: ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : undefined,
				thinking: pi.getThinkingLevel(),
			};
			planning = true;
			transcript = { prompts: [], faq: [] };
			modeFlagSet(true);
			subagentsWarned = false;
			await applyModel(ctx, cfg.planningModel, cfg.planningThinking);
		}
		await subagentsCeilingApply(ctx, cfg);
		pi.setActiveTools(planningToolsActive(cfg));
		applyPlanningUi(ctx, cfg);
		persist();
	}

	async function leavePlanning(ctx: ExtensionContext, opts: { restoreModel: boolean }): Promise<void> {
		// Already-launched async children keep their retained ceiling snapshot.
		subagentsCeilingDispose();
		if (planning && saved) {
			pi.setActiveTools(saved.tools);
			if (opts.restoreModel && saved.model) await applyModel(ctx, saved.model, saved.thinking ?? "medium");
		}
		planning = false;
		transcript = { prompts: [], faq: [] };
		modeFlagSet(false);
		saved = undefined;
		clearUi(ctx);
		persist();
	}

	// ---------------------------------------------------------------- submit_plan tool

	// Fixed at registration: JSON edits reach this schema text only after /reload, while the prompt
	// and the validation are live. Acceptable because the injected prompt carries the same list.
	const sectionsAtRegistration = sectionsNamesInline(loadConfig().requiredSections);

	pi.registerTool({
		name: "submit_plan",
		label: "Submit plan",
		description:
			"Finish planning: save the decision-complete spec as plan_spec_<timestamp>.md. Call exactly once, only when no decision remains open.",
		parameters: Type.Object({
			title: Type.String({ description: "Short plan title" }),
			markdown: Type.String({
				description: `Full plan spec in Markdown starting with "# <title>". Required ## sections, in this order: ${sectionsAtRegistration}.`,
			}),
		}),
		async execute(_id: string, params: { title: string; markdown: string }) {
			const fail = (text: string) => ({ content: [{ type: "text", text }], details: {}, isError: true });
			if (!planning) return fail("submit_plan is only available in planning mode.");
			const cfg = loadConfig();
			const md = params.markdown ?? "";
			if (md.trim() === "") return fail("The plan markdown is empty.");
			const problems = sectionsCheck(md, cfg.requiredSections);
			if (problems.length) return fail(`Plan rejected. ${problems.join(" ")} Fix and call submit_plan again.`);

			const dir = plansDirAbs(cfg);
			fs.mkdirSync(dir, { recursive: true });
			const stamp = timestamp();
			let suffix = "";
			// Never overwrite: same-minute plans get a numeric suffix, and the pair always shares it.
			for (let n = 1; fs.existsSync(path.join(dir, `plan_spec_${stamp}${suffix}.md`)) || fs.existsSync(path.join(dir, `prompt_${stamp}${suffix}.md`)); n++) suffix = `_${n}`;
			const file = path.join(dir, `plan_spec_${stamp}${suffix}.md`);
			const promptFile = path.join(dir, `prompt_${stamp}${suffix}.md`);
			const tmp = `${file}.tmp`;
			const text = md.endsWith("\n") ? md : `${md}\n`;
			fs.writeFileSync(tmp, text);
			fs.renameSync(tmp, file);
			specSubmitted = { path: file, markdown: text };

			// Best-effort: the plan is already saved and is the important artifact.
			let saveNote = "";
			let promptPath: string | undefined;
			try {
				const body = transcriptRender(transcript);
				if (body !== undefined) {
					fs.writeFileSync(`${promptFile}.tmp`, body);
					fs.renameSync(`${promptFile}.tmp`, promptFile);
					promptPath = promptFile;
					saveNote = ` (prompts: ${promptFile})`;
				}
			} catch (e) {
				saveNote = ` (prompt file not saved: ${e instanceof Error ? e.message : String(e)})`;
			}
			return {
				content: [{ type: "text", text: `Plan saved to ${file}${saveNote}. Stop now and wait for the user's decision.` }],
				details: { path: file, promptPath },
				terminate: true,
			};
		},
	});

	// Plan card in the transcript: always fully expanded because reviewing the whole plan is its purpose.
	// Malformed entries degrade to a dim notice so they never break transcript rendering.
	pi.registerEntryRenderer<PlanView>(VIEW_TYPE, (entry: any, _opts: any, theme: any) => {
		const data = entry.data as Partial<PlanView> | undefined;
		if (!data || typeof data.markdown !== "string" || data.markdown === "") {
			return new Text(theme.fg("dim", "plan-spec: plan content unavailable"), 0, 0);
		}
		const box = new Box(1, 1, (t: string) => theme.bg("customMessageBg", t));
		box.addChild(new Text(theme.fg("accent", theme.bold(`Plan spec: ${data.path}`)), 0, 0));
		box.addChild(new Markdown(data.markdown, 0, 0, getMarkdownTheme()));
		return box;
	});

	// ---------------------------------------------------------------- transcript capture

	// `input` fires before skill/template expansion and before steer/followUp queueing, so it sees the raw text of every user prompt.
	pi.on("input", async (event: any) => {
		if (!planning) return;
		const text = typeof event.text === "string" ? event.text : "";
		if (text.trim() === "") return;
		transcript.prompts.push(text);
		persist();
	});

	pi.on("tool_result", async (event: any) => {
		if (!planning || event.toolName !== ASK_TOOL || event.isError || event.parentToolCallId) return;
		const entries = faqFromQuestionnaire(event.details);
		if (entries.length === 0) return;
		transcript.faq.push(...entries);
		persist();
	});

	// ---------------------------------------------------------------- guards and context

	pi.on("tool_call", async (event: any) => {
		if (!planning) return;
		const cfg = loadConfig();
		if (!planningToolsAllowed(cfg).includes(event.toolName)) {
			// pi-subagents re-adds subagents_enable every turn, so explain why it is refused.
			if (!ceiling && subagentsToolsSelect(pi.getAllTools() as any[]).includes(event.toolName)) {
				return { block: true, reason: `Plan mode: subagents unavailable (${subagentsWhy}).` };
			}
			return { block: true, reason: `Plan mode is read-only: tool "${event.toolName}" is not allowed.` };
		}
		if (event.toolName === "subagent" || event.toolName === "subagent_launch") {
			const verdict = subagentsCallCheck(event.toolName, event.input, cfg.subagents, { modeLabel: "Plan mode" });
			if (!verdict.ok) return { block: true, reason: verdict.reason };
		}
		if (event.toolName === "bash") {
			const verdict = isSafeBash(String(event.input?.command ?? ""));
			if (!verdict.ok && verdict.network) {
				// Point to the web tools so the planner researches instead of giving up or asking the user.
				return {
					block: true,
					reason: `Plan mode: bash command blocked (${verdict.reason}). Do not use bash for internet access. ${webToolsRender(webToolsNames())}\nCommand: ${event.input?.command}`,
				};
			}
			if (!verdict.ok) {
				return {
					block: true,
					reason: `Plan mode: bash command blocked (${verdict.reason}). Use read-only commands or ask the user.\nCommand: ${event.input?.command}`,
				};
			}
		}
	});

	pi.on("before_agent_start", async (event: any, ctx: ExtensionContext) => {
		if (!planning || event.messageType !== "user") return;
		const cfg = loadConfig();
		// Applies plan-spec.json edits to the ceiling live; a no-op update on success.
		await subagentsCeilingApply(ctx, cfg);
		const sections = sectionsRender(cfg.requiredSections);
		const content = readPrompt("planning.md")
			.replace("{{required_sections}}", sections)
			.replace("{{web_tools}}", webToolsRender(webToolsNames()))
			.replace(
				"{{subagents}}",
				subagentsRender(ceiling ? { available: true, cfg: cfg.subagents } : { available: false, why: subagentsWhy }),
			);
		// A placeholder typo would otherwise reach the model silently.
		assert(!content.includes("{{"), "plan-spec: unreplaced placeholder in planning.md");
		return {
			message: {
				customType: CONTEXT_TYPE,
				content,
				display: false,
			},
		};
	});

	// Drop stale planning instructions once we left planning mode.
	pi.on("context", async (event: any) => {
		if (planning) return;
		return { messages: event.messages.filter((m: any) => m.customType !== CONTEXT_TYPE) };
	});

	// ---------------------------------------------------------------- plan review and decision

	pi.on("agent_settled", async (_event: any, ctx: ExtensionContext) => {
		if (!planning || !specSubmitted) return;
		const { path: file, markdown } = specSubmitted;
		specSubmitted = undefined;
		// Appended before the hasUI check: durable record of every submitted plan, shown on /resume.
		pi.appendEntry<PlanView>(VIEW_TYPE, { path: file, markdown });
		if (!ctx.hasUI) return void console.log(`plan-spec: saved ${file}`);

		const cfg = loadConfig();
		const FRESH = `1. Implement in a FRESH context with ${cfg.implementationModel} (recommended)`;
		const SAME = `2. Implement in this SAME context (stays on ${cfg.planningModel}: keeps the prompt cache; switching model would re-read all context uncached, slower and costlier)`;
		const COMPACT = `3. COMPACT context, then implement with ${cfg.implementationModel} (compaction runs on ${cfg.planningModel}, then the model switches on the small summary, so the cache loss is cheap)`;
		const REVISE = "4. Keep planning: stay in plan mode and type feedback to revise the spec (Esc)";
		const STOP = "5. Stop: I will review the spec manually and run /plan execute later";
		const choice = await ctx.ui.select(`Plan saved: ${file}\nScroll up to review the plan above. What next?`, [FRESH, SAME, COMPACT, REVISE, STOP]);
		if (choice === STOP) {
			await leavePlanning(ctx, { restoreModel: true });
			ctx.ui.notify(`Spec kept at ${file}. Run: /plan execute @${file}`, "info");
			return;
		}
		// Esc maps to "keep planning" so dismissing the menu never loses plan mode by accident.
		if (choice === REVISE || choice === undefined) {
			ctx.ui.notify("Still in plan mode. Type your feedback; the agent will revise and call submit_plan again.", "info");
			return;
		}
		const flag = choice === FRESH ? "--fresh" : choice === SAME ? "--same" : choice === COMPACT ? "--compact" : undefined;
		assert(flag !== undefined, "plan-spec: unexpected menu choice");
		// newSession/compact need a command context, so dispatch through the command.
		pi.sendUserMessage(`/plan execute @${file} ${flag}`, { expandPromptTemplates: true });
	});

	// ---------------------------------------------------------------- execution

	async function execute(args: string, ctx: any): Promise<void> {
		const cfg = loadConfig();
		const tokens = args.split(/\s+/).filter(Boolean);
		const flag = tokens.find((t) => /^--(fresh|same|compact)$/.test(t)) ?? "--fresh";
		const fileTok = tokens.find((t) => !t.startsWith("--"));
		const file = fileTok ? path.resolve(cwd, expandHome(fileTok.replace(/^@/, ""))) : latestSpec(plansDirAbs(cfg));
		if (!file || !fs.existsSync(file)) {
			return void ctx.ui.notify(file ? `Spec not found: ${file}` : `No plan_spec_*.md in ${plansDirAbs(cfg)}`, "error");
		}
		const spec = fs.readFileSync(file, "utf8");
		if (spec.trim() === "") return void ctx.ui.notify(`Spec is empty: ${file}`, "error");

		const kickoff = (inline: boolean) =>
			readPrompt("implementation.md")
				.replace("{{spec_path}}", file)
				.replace("{{spec}}", inline ? spec : "(The full spec is already in this conversation above; re-read the file if unsure.)");
		const label = ctx.ui.theme ? ansiFg(cfg.accentColor)(` IMPLEMENTING ${path.basename(file)} `) : "";

		if (flag === "--same") {
			await leavePlanning(ctx, { restoreModel: false });
			ctx.ui.setStatus(STATUS_KEY, label);
			pi.sendUserMessage(kickoff(false));
		} else if (flag === "--compact") {
			ctx.ui.notify("Compacting context before implementation...", "info");
			ctx.compact({
				customInstructions: `Preserve the spec file path (${file}) and all decisions made while planning.`,
				onComplete: async () => {
					await leavePlanning(ctx, { restoreModel: false });
					await applyModel(ctx, cfg.implementationModel, cfg.implementationThinking);
					ctx.ui.setStatus(STATUS_KEY, label);
					pi.sendUserMessage(kickoff(true));
				},
				onError: (e: Error) => ctx.ui.notify(`Compaction failed: ${e.message}. Staying in planning mode.`, "error"),
			});
		} else {
			// Fresh session: restore the user's tools first, then pick the implementation model,
			// which the new session inherits.
			await leavePlanning(ctx, { restoreModel: true });
			await applyModel(ctx, cfg.implementationModel, cfg.implementationThinking);
			const prompt = kickoff(true);
			await ctx.newSession({
				parentSession: ctx.sessionManager.getSessionFile(),
				withSession: async (c: any) => {
					c.ui.setStatus(STATUS_KEY, label);
					await c.sendUserMessage(prompt);
				},
			});
		}
	}

	// ---------------------------------------------------------------- /plan command

	pi.registerCommand("plan", {
		description: "Read-only planning mode. /plan [text|@file] | execute [@spec] | off",
		getArgumentCompletions: (prefix: string) => {
			const items = ["execute", "off"].filter((i) => i.startsWith(prefix)).map((i) => ({ value: i, label: i }));
			return items.length ? items : null;
		},
		handler: async (rawArgs: string, ctx: any) => {
			cwd = ctx.cwd ?? cwd;
			const args = (rawArgs ?? "").trim();

			if (args === "off") {
				await leavePlanning(ctx, { restoreModel: true });
				return void ctx.ui.notify("Plan mode off.", "info");
			}
			if (args === "execute" || args.startsWith("execute ")) return execute(args.slice("execute".length), ctx);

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

			// Two modes swapping tools, editor and ceiling at once would corrupt each other's saved state.
			if ((globalThis as any).__piModeActive?.research) {
				return void ctx.ui.notify("Leave research mode first (/research off).", "error");
			}
			await enterPlanning(ctx);
			if (prompt) pi.sendUserMessage(prompt);
			else ctx.ui.notify("Plan mode on. Describe what you want to plan.", "info");
		},
	});

	// ---------------------------------------------------------------- session restore

	pi.on("session_start", async (_event: any, ctx: ExtensionContext) => {
		cwd = ctx.cwd ?? cwd;
		const entry = ctx.sessionManager
			.getEntries()
			.filter((e: any) => e.type === "custom" && e.customType === ENTRY_TYPE)
			.pop() as any;
		if (entry?.data?.planning) {
			planning = true;
			modeFlagSet(true);
			saved = entry.data.saved;
			transcript = transcriptNormalize(entry.data.transcript);
			subagentsWarned = false;
			const cfg = loadConfig();
			await subagentsCeilingApply(ctx, cfg);
			pi.setActiveTools(planningToolsActive(cfg));
			applyPlanningUi(ctx, cfg);
		} else {
			transcript = { prompts: [], faq: [] };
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
