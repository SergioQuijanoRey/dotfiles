/**
 * Small helpers shared by the read-only modes (plan, research).
 * Kept free of pi imports so they can be tested with plain node.
 */

import * as os from "node:os";
import * as path from "node:path";

export function expandHome(p: string): string {
	return p.startsWith("~") ? path.join(os.homedir(), p.slice(1)) : p;
}

// Minute precision is enough for humans scanning output dirs; callers add a numeric suffix on same-minute collisions.
export function timestamp(): string {
	const d = new Date();
	const p = (n: number) => String(n).padStart(2, "0");
	return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}_${p(d.getHours())}${p(d.getMinutes())}`;
}

export function ansiFg(hex: string): (s: string) => string {
	const m = /^#?([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i.exec(hex);
	if (!m) return (s) => s;
	const [r, g, b] = [m[1], m[2], m[3]].map((h) => Number.parseInt(h, 16));
	return (s) => `\x1b[38;2;${r};${g};${b}m${s}\x1b[39m`;
}
