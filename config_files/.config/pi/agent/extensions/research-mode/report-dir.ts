/**
 * Path helpers for research mode, kept free of pi imports so they can be tested with plain node.
 *
 * Why: the write guard and the subagent output policy both reduce to "is this path inside the
 * report dir", so the rule lives in one pure, testable place.
 */

import assert from "node:assert";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

/** True when `abs` is strictly inside `reportDir` (the dir itself and `..` escapes are outside). */
export function reportDirContains(reportDir: string, abs: string): boolean {
	assert(path.isAbsolute(reportDir), "reportDirContains: reportDir must be absolute");
	assert(path.isAbsolute(abs), "reportDirContains: abs must be absolute");
	const rel = path.relative(reportDir, path.resolve(abs));
	return rel !== "" && !rel.startsWith("..") && !path.isAbsolute(rel);
}

/**
 * True for the dirs pi-subagents manages itself. Agents such as `researcher` declare a default relative
 * `output`, which lands there, so blocking them would break every child without an explicit output.
 */
export function isSubagentsArtifactPath(p: string, cwd: string): boolean {
	assert(path.isAbsolute(p), "isSubagentsArtifactPath: p must be absolute");
	const inside = (dir: string) => {
		const rel = path.relative(dir, p);
		return rel !== "" && !rel.startsWith("..") && !path.isAbsolute(rel);
	};
	return (
		p.includes("/subagent-artifacts/") ||
		inside(path.join(cwd, ".pi", "subagents", "artifacts")) ||
		inside(os.tmpdir())
	);
}

/**
 * Creates `<reportsDirAbs>/report_<ts>` (suffix _1, _2, ... on collision). Creating it at mode entry
 * reserves the name, so two sessions in the same minute never share a report dir.
 */
export function reportDirCreate(reportsDirAbs: string, ts: string): string {
	assert(path.isAbsolute(reportsDirAbs), "reportDirCreate: reportsDirAbs must be absolute");
	assert(ts !== "", "reportDirCreate: timestamp required");
	fs.mkdirSync(reportsDirAbs, { recursive: true });
	for (let n = 0; n < 1000; n++) {
		const dir = path.join(reportsDirAbs, n === 0 ? `report_${ts}` : `report_${ts}_${n}`);
		try {
			fs.mkdirSync(dir, { recursive: false });
			assert(path.isAbsolute(dir), "reportDirCreate: result must be absolute");
			return dir;
		} catch (e: any) {
			if (e?.code !== "EEXIST") throw e;
		}
	}
	throw new Error("reportDirCreate: too many report dirs in the same minute");
}
