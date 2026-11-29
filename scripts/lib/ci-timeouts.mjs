// Guards for the "a hanging test holds CI for hours" defect class
// (https://github.com/nanobpm/nano-ide/issues/657):
//   - every GitHub Actions job must declare `timeout-minutes`;
//   - every `node --test` invocation must pass `--test-timeout` (a hung test
//     fails, named) and `--test-force-exit` (a leaked handle, e.g. a socket
//     whose close never fires, cannot keep the runner alive afterwards).

/**
 * Return the ids of jobs in a workflow YAML text that lack a job-level
 * `timeout-minutes`. Line-based: job ids are the 2-space-indented keys under
 * the top-level `jobs:` block, and job-level keys are 4-space-indented.
 * @param {string} text
 * @returns {string[]}
 */
export function jobsMissingTimeout(text) {
	const missing = [];
	let inJobs = false;
	let current = null;
	let hasTimeout = false;
	const flush = () => {
		if (current !== null && !hasTimeout) missing.push(current);
	};
	for (const line of text.split(/\r?\n/)) {
		// Comments and blank lines never open or close a YAML block.
		if (/^\s*(#|$)/.test(line)) continue;
		if (/^\S/.test(line)) {
			if (inJobs) flush();
			current = null;
			inJobs = /^jobs:\s*(#.*)?$/.test(line);
			continue;
		}
		if (!inJobs) continue;
		const job = /^ {2}(["']?)([A-Za-z0-9_.-]+)\1:\s*(#.*)?$/.exec(line);
		if (job) {
			flush();
			current = job[2];
			hasTimeout = false;
		} else if (/^ {4}timeout-minutes:\s*[^\s#]/.test(line)) {
			hasTimeout = true;
		}
	}
	if (inJobs) flush();
	return missing;
}

/**
 * Return the names of npm scripts that run `node --test` without both `--test-timeout` and `--test-force-exit`.
 * @param {Record<string, string>} scripts
 * @returns {string[]}
 */
export function testScriptsMissingTimeout(scripts) {
	// Each shell command segment (split on unquoted &&, ||, ;, |, &, newline) is checked on
	// its own, so flags on one invocation cannot vouch for another. Segments are tokenized
	// into shell words (quotes respected), and only whole argv words (or words of a
	// NODE_OPTIONS=... assignment) count as flags, so flag text inside a quoted option
	// value (e.g. --test-name-pattern="--test-timeout=1") is never taken as a timeout.
	const unbounded = (segment) => {
		const words = shellWords(segment);
		const nodeAt = words.findIndex((w) => /(^|\/)node$/.test(w));
		if (nodeAt < 0 || !words.slice(nodeAt + 1).includes("--test")) return false;
		const flags = [];
		for (const [i, w] of words.entries()) {
			if (i > nodeAt) flags.push(w);
			else if (w.startsWith("NODE_OPTIONS=")) flags.push(...shellWords(w.slice("NODE_OPTIONS=".length)));
		}
		const timeout = flags.some((w, i) => /^--test-timeout=\d+$/.test(w) || (w === "--test-timeout" && /^\d+$/.test(flags[i + 1] ?? "")));
		return !(timeout && flags.includes("--test-force-exit"));
	};
	return Object.entries(scripts ?? {})
		.filter(([, cmd]) => splitShellSegments(String(cmd)).some(unbounded))
		.map(([name]) => name);
}

/**
 * Split a shell command on unquoted `&&`, `||`, `;`, `|`, `&` (background) and
 * newlines (redirections like `2>&1` / `&>` are not separators); separators inside
 * single or double quotes (e.g. `--test-name-pattern="a|b"`) are kept.
 * @param {string} cmd
 * @returns {string[]}
 */
export function splitShellSegments(cmd) {
	const segments = [];
	let current = "";
	let quote = "";
	for (let i = 0; i < cmd.length; i++) {
		const ch = cmd[i];
		if (quote) {
			if (ch === "\\" && quote === '"' && i + 1 < cmd.length) {
				current += ch + cmd[++i];
				continue;
			}
			if (ch === quote) quote = "";
			current += ch;
		} else if (ch === "\\" && i + 1 < cmd.length) {
			current += ch + cmd[++i];
		} else if (ch === '"' || ch === "'") {
			quote = ch;
			current += ch;
		} else if (
			ch === ";" ||
			ch === "|" ||
			ch === "\n" ||
			(ch === "&" && cmd[i - 1] !== ">" && cmd[i + 1] !== ">")
		) {
			if ((ch === "|" || ch === "&") && cmd[i + 1] === ch) i++;
			segments.push(current);
			current = "";
		} else {
			current += ch;
		}
	}
	segments.push(current);
	return segments;
}

/**
 * Tokenize one shell command segment into words: split on unquoted whitespace,
 * strip quotes and backslash escapes (no expansion is performed).
 * @param {string} cmd
 * @returns {string[]}
 */
export function shellWords(cmd) {
	const words = [];
	let current = "";
	let inWord = false;
	let quote = "";
	for (let i = 0; i < cmd.length; i++) {
		const ch = cmd[i];
		if (quote) {
			if (ch === quote) quote = "";
			else if (ch === "\\" && quote === '"' && i + 1 < cmd.length) current += cmd[++i];
			else current += ch;
		} else if (/\s/.test(ch)) {
			if (inWord) words.push(current);
			current = "";
			inWord = false;
		} else {
			inWord = true;
			if (ch === '"' || ch === "'") quote = ch;
			else if (ch === "\\" && i + 1 < cmd.length) current += cmd[++i];
			else current += ch;
		}
	}
	if (inWord) words.push(current);
	return words;
}
