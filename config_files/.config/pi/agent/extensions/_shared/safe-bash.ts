/**
 * Read-only bash policy for planning mode.
 *
 * Why: planning must never mutate files, repos or databases. We use an allowlist of
 * commands (anything unknown is rejected) and refuse shell constructs that can hide
 * writes (redirections, command substitution, background jobs).
 */

// `cd` only changes the working directory of the throwaway shell, and every later segment
// (`cd x && rm y`) is still checked one by one, so it cannot hide a mutation.
const READ_ONLY_COMMANDS = new Set([
	"cd",
	"cat", "head", "tail", "less", "more", "wc", "ls", "tree", "pwd", "echo", "printf", "true", "false",
	"grep", "egrep", "fgrep", "rg", "fd", "find", "file", "stat", "du", "df", "which", "whereis", "type",
	"sort", "uniq", "cut", "tr", "diff", "cmp", "jq", "yq", "column", "basename", "dirname", "realpath",
	"readlink", "date", "env", "printenv", "uname", "whoami", "id", "hostname", "nl", "tac", "rev", "fold",
	"sed", "awk", "test", "[", "sha256sum", "md5sum", "ps", "nix", "node", "python3", "python",
]);

const GIT_READ_ONLY = new Set([
	"status", "log", "diff", "show", "branch", "tag", "remote", "rev-parse", "ls-files", "blame",
	"describe", "shortlog", "grep", "ls-tree", "cat-file", "config", "rev-list", "reflog", "stash-list",
]);

// Interpreters and package/nix tools may only be asked for their version.
const VERSION_ONLY = new Set(["node", "python3", "python", "nix"]);

// Network access in plan mode must go through the web tools (auditable, cached, SSRF-protected),
// never through bash. Flagged separately so the caller can point the agent to those tools.
const NETWORK_COMMANDS = new Set([
	"curl", "wget", "http", "https", "httpie", "xh", "lynx", "w3m", "links", "elinks", "aria2c", "nc", "ncat", "telnet",
]);

const DENY_WORDS = /\b(insert\s+into|update\s+\w+\s+set|delete\s+from|drop\s+(table|database|schema)|alter\s+table|truncate|create\s+(table|database))\b/i;

export interface SafeBashResult {
	ok: boolean;
	reason?: string;
	// True when the block is caused by a network command, so the caller can suggest the web tools.
	network?: boolean;
}

/** Replace quoted contents with "Q" (same length) so operator scans ignore them. */
function scrubQuotes(cmd: string): { scrubbed: string; error?: string } {
	let out = "";
	let i = 0;
	while (i < cmd.length) {
		const ch = cmd[i];
		if (ch === "'") {
			const end = cmd.indexOf("'", i + 1);
			if (end < 0) return { scrubbed: cmd, error: "unterminated quote" };
			out += "'" + "Q".repeat(end - i - 1) + "'";
			i = end + 1;
		} else if (ch === '"') {
			let j = i + 1;
			while (j < cmd.length && cmd[j] !== '"') {
				// Command substitution inside double quotes still executes.
				if (cmd[j] === "\\") j++;
				else if (cmd[j] === "`" || (cmd[j] === "$" && cmd[j + 1] === "(")) {
					return { scrubbed: cmd, error: "command substitution" };
				}
				j++;
			}
			if (j >= cmd.length) return { scrubbed: cmd, error: "unterminated quote" };
			out += '"' + "Q".repeat(j - i - 1) + '"';
			i = j + 1;
		} else {
			out += ch;
			i++;
		}
	}
	return { scrubbed: out };
}

export function isSafeBash(command: string): SafeBashResult {
	if (typeof command !== "string" || command.trim() === "") return { ok: false, reason: "empty command" };
	if (DENY_WORDS.test(command)) return { ok: false, reason: "mutating SQL keyword" };

	const { scrubbed, error } = scrubQuotes(command);
	if (error) return { ok: false, reason: error };

	// Harmless redirections are removed before scanning for dangerous ones.
	const cleaned = scrubbed.replace(/\d?>&\d|&?>\s*\/dev\/null|\d>\s*\/dev\/null/g, " ");
	if (/[<>]/.test(cleaned)) return { ok: false, reason: "redirection" };
	if (/`|\$\(|<\(/.test(cleaned)) return { ok: false, reason: "command substitution" };
	if (/(^|[^&])&([^&]|$)/.test(cleaned)) return { ok: false, reason: "background job" };

	// Split on ; && || | and newlines, keeping indexes aligned with the original.
	const re = /&&|\|\||[;|\n]/g;
	let start = 0;
	const segments: string[] = [];
	for (let m = re.exec(cleaned); m; m = re.exec(cleaned)) {
		segments.push(command.slice(start, m.index));
		start = m.index + m[0].length;
	}
	segments.push(command.slice(start));

	for (const raw of segments) {
		const words = raw.trim().split(/\s+/).filter(Boolean);
		// Skip leading VAR=value assignments.
		while (words.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(words[0])) words.shift();
		if (words.length === 0) continue;
		const cmd = words[0].replace(/^.*\//, "");
		const rest = words.slice(1);
		if (NETWORK_COMMANDS.has(cmd)) return { ok: false, reason: `network command: ${cmd}`, network: true };

		if (cmd === "git") {
			const sub = rest.find((w) => !w.startsWith("-"));
			if (!sub || !GIT_READ_ONLY.has(sub)) return { ok: false, reason: `git ${sub ?? ""} is not read-only` };
			if (sub === "branch" && rest.some((w) => /^-[dDmMcC]$|--delete|--move|--copy/.test(w)))
				return { ok: false, reason: "git branch mutation" };
			if (sub === "tag" && rest.some((w) => /^-[daf]$|--delete/.test(w))) return { ok: false, reason: "git tag mutation" };
			if (sub === "config" && !rest.some((w) => /^--(get|list|get-all)$|^-l$/.test(w)))
				return { ok: false, reason: "git config write" };
			if (sub === "remote" && rest.some((w) => /^(add|remove|rm|rename|set-url|prune)$/.test(w)))
				return { ok: false, reason: "git remote mutation" };
			continue;
		}
		if (!READ_ONLY_COMMANDS.has(cmd)) return { ok: false, reason: `command not allowlisted: ${cmd}` };
		if (VERSION_ONLY.has(cmd) && !rest.every((w) => /^(-v|-V|--version|--help)$/.test(w)))
			return { ok: false, reason: `${cmd} only allowed for --version` };
		if (cmd === "sed" && rest.some((w) => /^-[a-zA-Z]*i|^--in-place/.test(w))) return { ok: false, reason: "sed -i" };
		if (cmd === "find" && rest.some((w) => /^-(exec|execdir|ok|okdir|delete|fprint|fprintf|fls)$/.test(w)))
			return { ok: false, reason: "find with side effects" };
		if (cmd === "awk" && /system\s*\(|\|\s*getline|print[^;]*[|>]/.test(raw)) return { ok: false, reason: "awk side effects" };
		if (cmd === "sort" && rest.some((w) => /^-o|^--output/.test(w))) return { ok: false, reason: "sort -o" };
		if (cmd === "env" && rest.some((w) => !w.includes("="))) return { ok: false, reason: "env running a command" };
		if (cmd === "rg" && rest.some((w) => /^--pre/.test(w))) return { ok: false, reason: "rg --pre" };
	}
	return { ok: true };
}
