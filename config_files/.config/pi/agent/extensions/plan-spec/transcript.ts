/**
 * Planning transcript: the user's raw prompts and ask_user_question answers of a plan session.
 *
 * Why this exists: each submitted plan_spec_<timestamp>.md gets a sibling prompt_<timestamp>.md so the
 * user can see what was asked next to the spec that came out of it. Pure functions, no pi imports,
 * so plain node can test them.
 */

import assert from "node:assert";

export interface FaqEntry {
	question: string;
	answer: string;
}
export interface PlanTranscript {
	prompts: string[];
	faq: FaqEntry[];
}

// Same placeholder as @juicesharp/rpiv-ask-user-question uses for empty answers.
const NO_INPUT = "(no input)";
const SEPARATOR = `\n\n${"-".repeat(80)}\n\n`;

const isObject = (v: unknown): v is Record<string, any> => typeof v === "object" && v !== null;
const nonEmpty = (v: unknown): v is string => typeof v === "string" && v !== "";

/** Accepts persisted session data. Returns a clean transcript; unknown/broken input becomes empty. */
export function transcriptNormalize(raw: unknown): PlanTranscript {
	if (!isObject(raw)) return { prompts: [], faq: [] };
	const prompts = Array.isArray(raw.prompts) ? raw.prompts.filter((p: unknown): p is string => typeof p === "string" && p.trim() !== "") : [];
	const faq = Array.isArray(raw.faq)
		? raw.faq
				.filter((f: unknown) => isObject(f) && typeof f.question === "string" && typeof f.answer === "string")
				.map((f: any) => ({ question: f.question as string, answer: f.answer as string }))
		: [];
	return { prompts, faq };
}

/** Maps an ask_user_question result's `details` to FAQ entries. Cancelled, malformed or empty results give []. */
export function faqFromQuestionnaire(details: unknown): FaqEntry[] {
	if (!isObject(details) || !Array.isArray(details.answers) || details.cancelled === true) return [];
	const answers = details.answers
		.filter((a: unknown) => isObject(a) && typeof a.question === "string")
		.sort((a: any, b: any) => (Number(a.questionIndex) || 0) - (Number(b.questionIndex) || 0));
	const out: FaqEntry[] = [];
	for (const a of answers) {
		let text: string;
		if (a.kind === "multi") {
			const selected = Array.isArray(a.selected) ? a.selected.filter((s: unknown) => typeof s === "string") : [];
			text = [...selected, ...(nonEmpty(a.answer) ? [a.answer] : [])].join(", ");
		} else {
			text = nonEmpty(a.answer) ? a.answer : "";
		}
		if (text === "") text = NO_INPUT;
		if (nonEmpty(a.notes)) text += `\n\nNotes: ${a.notes}`;
		out.push({ question: a.question, answer: text });
	}
	if (nonEmpty(details.globalNote)) out.push({ question: "Global note", answer: details.globalNote });
	return out;
}

/** Renders the prompt_<timestamp>.md body. Returns undefined when there is nothing to write. */
export function transcriptRender(t: PlanTranscript): string | undefined {
	if (t.prompts.length === 0 && t.faq.length === 0) return undefined;
	let out = t.prompts.length === 1 ? t.prompts[0] : t.prompts.join(SEPARATOR);
	if (t.faq.length > 0) {
		const pairs = t.faq.map((f) => `**Q:** ${f.question}\n**A:** ${f.answer}`).join("\n\n");
		out += `${t.prompts.length > 0 ? "\n\n" : ""}# User FAQ\n\n${pairs}`;
	}
	if (!out.endsWith("\n")) out += "\n";
	assert(out.length > 0, "transcriptRender: empty output");
	return out;
}
