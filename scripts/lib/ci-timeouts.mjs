// Guards for the "a hanging test holds CI for hours" defect class
// (https://github.com/nanobpm/nano-ide/issues/657):
//   - every GitHub Actions job must declare `timeout-minutes`;
//   - every `node --test` invocation must pass `--test-timeout` (a hung test
//     fails, named) and `--test-force-exit` (a leaked handle, e.g. a socket
//     whose close never fires, cannot keep the runner alive afterwards).

/**
 * Return the ids of jobs in a workflow YAML text that lack a job-level
 * `timeout-minutes`. Line-based, with indentation derived from the text (not
 * assumed): job ids are the keys at the indent of the first line under the
 * top-level `jobs:` block, and job-level keys sit at the indent of the first
 * line under each job.
 * @param {string} text
 * @returns {string[]}
 */
export function jobsMissingTimeout(text) {
	const missing = [];
	let inJobs = false;
	let jobIndent = -1;
	let keyIndent = -1;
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
			jobIndent = -1;
			continue;
		}
		if (!inJobs) continue;
		const indent = /^ */.exec(line)[0].length;
		if (jobIndent < 0) jobIndent = indent;
		if (indent === jobIndent) {
			flush();
			const job = /^ *(["']?)([A-Za-z0-9_.-]+)\1:\s*(#.*)?$/.exec(line);
			// An unrecognised job header still counts as a job (fail closed).
			current = job ? job[2] : line.trim();
			hasTimeout = false;
			keyIndent = -1;
		} else if (current !== null && indent > jobIndent) {
			if (keyIndent < 0) keyIndent = indent;
			if (indent === keyIndent && /^ *timeout-minutes:\s*[^\s#]/.test(line)) hasTimeout = true;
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
		const words = commandWords(segment);
		const nodeAt = words.findIndex((w) => /(^|\/)node$/.test(w));
		if (nodeAt < 0) return false;
		const argv = nodeOptionWords(words.slice(nodeAt + 1));
		if (!argv.includes("--test")) return false;
		// Node applies NODE_OPTIONS first and the command line overrides it, so flags are
		// ordered NODE_OPTIONS then argv and every option is resolved last-occurrence-wins.
		// Only the last NODE_OPTIONS assignment is in effect, and Node (not the shell)
		// tokenizes its value, so shell redirection syntax inside it is plain text.
		const envAssign = words.slice(0, nodeAt).findLast((w) => w.startsWith("NODE_OPTIONS="));
		const flags = [
			...(envAssign === undefined ? [] : nodeOptionWords(nodeOptionsWords(envAssign.slice("NODE_OPTIONS=".length)))),
			...argv,
		];
		// 0 (and Infinity) disable the per-test timeout, so only a positive integer bounds it.
		const timeout = flags.reduce((ok, w, i) => {
			if (w.startsWith("--test-timeout=")) return /^--test-timeout=0*[1-9]\d*$/.test(w);
			if (w === "--test-timeout") return /^0*[1-9]\d*$/.test(flags[i + 1] ?? "");
			return ok;
		}, false);
		// Last occurrence wins, so a later negation (--no-test-force-exit, --test-force-exit=false)
		// disables forced exit even when the plain flag appears earlier.
		const forceExit = flags.reduce((on, w) => {
			if (w === "--test-force-exit" || w === "--test-force-exit=true") return true;
			if (w === "--no-test-force-exit" || w.startsWith("--test-force-exit=")) return false;
			return on;
		}, false);
		return !(timeout && forceExit);
	};
	return Object.entries(scripts ?? {})
		.filter(([, cmd]) => splitShellSegments(String(cmd)).some(unbounded))
		.map(([name]) => name);
}

// Node options that consume the following argv word as their value when given without `=`.
const VALUE_OPTIONS = new Set([
	"--test-name-pattern", "--test-skip-pattern", "--test-reporter", "--test-reporter-destination",
	"--test-concurrency", "--test-shard", "--test-isolation", "--test-global-setup",
	"--test-coverage-include", "--test-coverage-exclude", "--test-coverage-branches",
	"--test-coverage-functions", "--test-coverage-lines", "--title", "-r", "--require",
	"--import", "--loader", "--experimental-loader", "-C", "--conditions", "--env-file",
	"--env-file-if-exists", "--input-type", "--eval", "-e", "--print", "-p",
	"--stack-size", "--max-old-space-size", "--watch-path", "--inspect-port", "--disable-warning",
	"--localstorage-file", "--experimental-config-file", "--diagnostic-dir", "--redirect-warnings",
	"--unhandled-rejections", "--dns-result-order", "--secure-heap", "--secure-heap-min",
]);

/**
 * Keep only the words Node parses as its own options: values of known value-taking
 * options are kept as values (so `--test-name-pattern --test-timeout=1` keeps the
 * pattern, not a timeout, adjacent), and scanning stops at the first positional or `--`
 * (everything after that is script/test-file argv, not node options).
 * Values are replaced by a non-flag placeholder so they can never match a flag.
 * @param {string[]} words
 * @returns {string[]}
 */
export function nodeOptionWords(words) {
	const out = [];
	for (let i = 0; i < words.length; i++) {
		const w = normalizeOptionName(words[i]);
		if (w === "--" || !w.startsWith("-") || w === "-") break;
		out.push(w);
		if (VALUE_OPTIONS.has(w)) {
			i++;
			out.push("<value>");
		} else if (w === "--test-timeout" && i + 1 < words.length) {
			out.push(words[++i]);
		}
	}
	return out;
}

/**
 * Node accepts `_` for `-` in option names (`--test_timeout`), so normalize the name
 * part (before any `=`) of a `--` option; the value is left untouched.
 * @param {string} w
 * @returns {string}
 */
function normalizeOptionName(w) {
	if (!w.startsWith("--") || w === "--") return w;
	const eq = w.indexOf("=");
	return eq < 0 ? w.replaceAll("_", "-") : w.slice(0, eq).replaceAll("_", "-") + w.slice(eq);
}

/**
 * Tokenize a NODE_OPTIONS value the way Node does: split on ASCII spaces only (a tab or
 * newline stays inside the word), with double
 * quotes grouping (and `\` escaping inside them); no shell syntax is recognised.
 * @param {string} value
 * @returns {string[]}
 */
export function nodeOptionsWords(value) {
	const out = [];
	let current = "";
	let inWord = false;
	let quoted = false;
	for (let i = 0; i < value.length; i++) {
		const ch = value[i];
		if (quoted) {
			if (ch === "\\" && i + 1 < value.length) current += value[++i];
			else if (ch === '"') quoted = false;
			else current += ch;
		} else if (ch === " ") {
			if (inWord) out.push(current);
			current = "";
			inWord = false;
		} else {
			inWord = true;
			if (ch === '"') quoted = true;
			else current += ch;
		}
	}
	if (inWord) out.push(current);
	return out;
}

/**
 * Split a shell command on unquoted `&&`, `||`, `;`, `|`, `&` (background) and
 * newlines (redirections like `2>&1`, `&>`, `<&0`, `>|` are not separators); separators inside
 * single or double quotes (e.g. `--test-name-pattern="a|b"`) are kept.
 * @param {string} cmd
 * @returns {string[]}
 */
export function splitShellSegments(cmd) {
	const segments = [];
	let current = "";
	let quote = "";
	// The previous character was an unquoted, unescaped `>` or `<` (a redirection
	// operator), so a following `|`/`&` belongs to it (`>|`, `<&`); an escaped `\>` is
	// a literal and must not suppress the separator.
	let prevRedir = "";
	for (let i = 0; i < cmd.length; i++) {
		const ch = cmd[i];
		const prev = prevRedir;
		prevRedir = "";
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
			(ch === "|" && prev !== ">") ||
			ch === "\n" ||
			(ch === "&" && prev !== ">" && prev !== "<" && cmd[i + 1] !== ">")
		) {
			if ((ch === "|" || ch === "&") && cmd[i + 1] === ch) i++;
			segments.push(current);
			current = "";
		} else {
			if (ch === ">" || ch === "<") prevRedir = ch;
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
	return shellTokens(cmd).map((t) => t.text);
}

/**
 * Tokenize a shell command segment, recording whether each word contained any
 * quoted or escaped character (a literal word can never be shell syntax).
 * Unquoted `(` and `)` are subshell/grouping operators, so they delimit words.
 * An unquoted redirection operator (`>`, `>>`, `<`, `<<`, `<<<`, `>&`, `<&`, `>|`, with an
 * optional all-digit or `&` fd prefix) also delimits words and becomes its own
 * `op` token, whether or not whitespace surrounds it (`node --test>log`).
 * @param {string} cmd
 * @returns {{text: string, literal: boolean, op: boolean}[]}
 */
function shellTokens(cmd) {
	const words = [];
	let current = "";
	let inWord = false;
	let literal = false;
	let quote = "";
	const end = () => {
		if (inWord) words.push({ text: current, literal, op: false });
		current = "";
		inWord = false;
		literal = false;
	};
	for (let i = 0; i < cmd.length; i++) {
		const ch = cmd[i];
		if (quote) {
			if (ch === quote) quote = "";
			else if (ch === "\\" && quote === '"' && cmd[i + 1] === "\n") i++;
			else if (ch === "\\" && quote === '"' && i + 1 < cmd.length) current += cmd[++i];
			else current += ch;
		} else if (ch === "\\" && cmd[i + 1] === "\n") {
			// Backslash-newline is a line continuation: removed, joining the lines.
			i++;
		} else if (/\s/.test(ch) || ch === "(" || ch === ")") {
			end();
		} else if (ch === ">" || ch === "<") {
			// An unquoted all-digit (or `&`) word directly before the operator is its fd.
			let op = "";
			if (inWord && !literal && /^(\d+|&)$/.test(current)) {
				op = current;
				current = "";
				inWord = false;
			}
			end();
			op += ch;
			const next = cmd[i + 1];
			if (next === ch || next === "&" || (ch === ">" && next === "|")) op += cmd[++i];
			// `<<<` (here-string) is a single operator, not `<<` followed by `<`.
			if (op.endsWith("<<") && cmd[i + 1] === "<") op += cmd[++i];
			words.push({ text: op, literal: false, op: true });
		} else {
			inWord = true;
			if (ch === '"' || ch === "'") {
				quote = ch;
				literal = true;
			} else if (ch === "\\" && i + 1 < cmd.length) {
				current += cmd[++i];
				literal = true;
			} else current += ch;
		}
	}
	end();
	return words;
}

/**
 * The argv words of a command segment, with unquoted shell syntax removed:
 * grouping (`(`, `)`, `{`, `}`) and redirections (`2>&1`, `>out`, `> out`,
 * `&>log`, `<in`, `--test>log`) are not arguments the program sees.
 * @param {string} cmd
 * @returns {string[]}
 */
export function commandWords(cmd) {
	const tokens = shellTokens(cmd);
	const out = [];
	for (let i = 0; i < tokens.length; i++) {
		const { text, literal, op } = tokens[i];
		if (op) {
			// The redirection target (quoted or not) is the next non-operator word;
			// never let an adjacent operator token stand in for it.
			while (i + 1 < tokens.length && tokens[i + 1].op) i++;
			i++;
			continue;
		}
		if (!literal && (text === "{" || text === "}")) continue;
		out.push(text);
	}
	return out;
}
