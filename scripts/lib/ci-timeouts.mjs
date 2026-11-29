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
		if (/^\S/.test(line)) {
			if (inJobs) flush();
			current = null;
			inJobs = /^jobs:\s*$/.test(line);
			continue;
		}
		if (!inJobs) continue;
		const job = /^ {2}([A-Za-z0-9_-]+):\s*$/.exec(line);
		if (job) {
			flush();
			current = job[1];
			hasTimeout = false;
		} else if (/^ {4}timeout-minutes:\s*\S/.test(line)) {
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
	return Object.entries(scripts ?? {})
		.filter(([, cmd]) => /\bnode\b[^&|;]*--test\b/.test(cmd) && !(/--test-timeout[= ]\d+/.test(cmd) && /--test-force-exit\b/.test(cmd)))
		.map(([name]) => name);
}
