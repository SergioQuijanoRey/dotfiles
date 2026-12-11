/**
 * Required spec sections, kept free of pi imports so it can be tested with plain node.
 *
 * Why: `requiredSections` in plan-spec.json is the single source of truth for the spec
 * contract. The same data feeds the planning prompt, the submit_plan tool schema and the
 * validator, so the model is told exactly what submit_plan enforces.
 */

import assert from "node:assert";

export interface Section {
	name: string;
	description: string;
}

/** Accepts the raw config value. Returns a clean, non-empty list or undefined if unusable. */
export function sectionsNormalize(raw: unknown): Section[] | undefined {
	if (!Array.isArray(raw)) return undefined;
	const out: Section[] = [];
	const seen = new Set<string>();
	for (const entry of raw) {
		let name: string;
		let description = "";
		if (typeof entry === "string") {
			name = entry.trim();
		} else if (entry && typeof entry === "object" && typeof (entry as any).name === "string") {
			name = (entry as any).name.trim();
			const d = (entry as any).description;
			if (typeof d === "string") description = d.trim();
		} else continue;
		if (name === "" || seen.has(name.toLowerCase())) continue;
		seen.add(name.toLowerCase());
		out.push({ name, description });
	}
	return out.length ? out : undefined;
}

/** Markdown bullet list injected into planning.md. */
export function sectionsRender(sections: Section[]): string {
	assert(sections.length > 0, "sections must be non-empty");
	return sections
		.map((s) => (s.description ? `- \`## ${s.name}\`: ${s.description}` : `- \`## ${s.name}\``))
		.join("\n");
}

/** Short "Goal, Non-Goals, ..." string for the submit_plan schema description. */
export function sectionsNamesInline(sections: Section[]): string {
	return sections.map((s) => s.name).join(", ");
}

/** Problems with the spec headings; empty array means valid. Missing is reported before order. */
export function sectionsCheck(markdown: string, sections: Section[]): string[] {
	const indices = sections.map((s) => {
		const escaped = s.name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
		const m = new RegExp(`^##\\s+${escaped}\\b`, "im").exec(markdown);
		return m ? m.index : -1;
	});
	const missing = sections.filter((_, i) => indices[i] < 0);
	if (missing.length) return [`Missing required sections: ${missing.map((s) => `## ${s.name}`).join(", ")}.`];
	for (let i = 1; i < indices.length; i++) {
		if (indices[i] <= indices[i - 1]) {
			return [`Sections out of order. Expected order: ${sections.map((s) => `## ${s.name}`).join(", ")}.`];
		}
	}
	return [];
}
