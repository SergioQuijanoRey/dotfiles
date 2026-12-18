/**
 * Report validation for research mode, kept free of pi imports so it can be tested with plain node.
 *
 * Why: a research report is only trustworthy if every claim points to a real source. Code checks
 * only the H1 and footnote integrity; the heading structure lives in prompts/research.md so the
 * user can change it without touching code.
 */

import assert from "node:assert";

/** Removes fenced blocks and inline code so examples such as `[^9]` are not treated as citations. */
function codeStrip(markdown: string): string {
	const lines = markdown.split("\n");
	const out: string[] = [];
	let fence: string | undefined;
	for (const line of lines) {
		const m = /^\s*(```+|~~~+)/.exec(line);
		if (fence === undefined && m) {
			fence = m[1][0];
			out.push("");
		} else if (fence !== undefined) {
			if (m && m[1][0] === fence) fence = undefined;
			out.push("");
		} else {
			out.push(line.replace(/`[^`\n]*`/g, ""));
		}
	}
	return out.join("\n");
}

const list = (ids: string[]) => ids.map((i) => `[^${i}]`).join(", ");

/** Returns the list of problems; an empty array means the report is valid. */
export function footnotesCheck(markdown: string): string[] {
	assert(typeof markdown === "string", "footnotesCheck: markdown must be a string");
	const text = codeStrip(markdown);
	const problems: string[] = [];

	const first = text.split("\n").find((l) => l.trim() !== "");
	if (first === undefined || !/^#\s+\S/.test(first)) problems.push('The report must start with a "# <title>" heading.');

	const defs: { id: string; body: string }[] = [];
	for (const m of text.matchAll(/^\[\^([^\]\s]+)\]:\s*(.+)$/gm)) defs.push({ id: m[1], body: m[2] });
	// Definition lines are removed first so their own labels never count as references.
	const body = text.replace(/^\[\^([^\]\s]+)\]:/gm, "");
	const refs = [...body.matchAll(/\[\^([^\]\s]+)\](?!:)/g)].map((m) => m[1]);

	if (refs.length < 1) {
		problems.push('No footnote citations found; cite sources with [^n] and define them as "[^n]: [Title](https://...)".');
	}
	const defIds = defs.map((d) => d.id);
	const undef = [...new Set(refs.filter((r) => !defIds.includes(r)))];
	if (undef.length) problems.push(`Undefined footnotes: ${list(undef)}.`);
	const unused = [...new Set(defIds.filter((d) => !refs.includes(d)))];
	if (unused.length) problems.push(`Unused footnote definitions: ${list(unused)}.`);
	const noUrl = [...new Set(defs.filter((d) => !/https?:\/\/\S+/.test(d.body)).map((d) => d.id))];
	if (noUrl.length) problems.push(`Footnotes without a source URL: ${list(noUrl)}.`);
	const dup = [...new Set(defIds.filter((d, i) => defIds.indexOf(d) !== i))];
	if (dup.length) problems.push(`Duplicate footnote definitions: ${list(dup)}.`);
	return problems;
}
