#!/usr/bin/env node
// The single test runner every workspace's `test` script uses (nano-ide#730).
//
//   node ../../scripts/run-tests.mjs "src/**/*.test.ts"
//
// - Runs at most TEST_CONCURRENCY test files at once (default: half the cores).
// - Kills a file that outlives TEST_FILE_TIMEOUT_MS (default 300000) and names it.
// - Per-test timeout: TEST_TIMEOUT_MS (default 60000); `--test-force-exit` kept;
//   no retries.
// - Build-order guard: before running, builds (once, cached by mtime) every
//   intra-repo dependency — and the workspace itself when its tests import its
//   own dist/ — whose build output is missing or older than its sources.
//   TEST_BUILD=0 fails fast with one clear message instead.
// - Prints the slowest files at the end.

import { execFileSync } from "node:child_process";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
	DEFAULT_FILE_TIMEOUT_MS,
	DEFAULT_TEST_TIMEOUT_MS,
	findTestFiles,
	isBuildFresh,
	killActiveTestGroups,
	positiveIntEnv,
	readWorkspaces,
	requiredBuilds,
	resolveConcurrency,
	runPool,
	runTestFile,
	testsNeedOwnBuild,
} from "./lib/test-runner.mjs";

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..");
const cwd = process.cwd();
const env = process.env;

let concurrency;
let fileTimeoutMs;
let testTimeoutMs;
try {
	concurrency = resolveConcurrency(env);
	fileTimeoutMs = positiveIntEnv(env.TEST_FILE_TIMEOUT_MS, DEFAULT_FILE_TIMEOUT_MS, "TEST_FILE_TIMEOUT_MS");
	testTimeoutMs = positiveIntEnv(env.TEST_TIMEOUT_MS, DEFAULT_TEST_TIMEOUT_MS, "TEST_TIMEOUT_MS");
} catch (err) {
	console.error(`run-tests: ${err instanceof Error ? err.message : err}`);
	process.exit(2);
}

const files = findTestFiles(cwd, process.argv.slice(2));
if (files.length === 0) {
	console.error(`run-tests: no test files match ${process.argv.slice(2).join(" ") || "the default patterns"} under ${cwd}`);
	process.exit(1);
}

// Build-order guard.
const workspaces = readWorkspaces(repoRoot);
const self = workspaces.find((w) => resolve(w.dir) === resolve(cwd));
if (self) {
	const stale = requiredBuilds(self, workspaces, testsNeedOwnBuild(cwd, self.name, files)).filter((w) => !isBuildFresh(w));
	if (stale.length > 0) {
		const names = stale.map((w) => w.name).join(", ");
		if (env.TEST_BUILD === "0") {
			console.error(
				`run-tests: ${self.name}'s tests need built workspace outputs that are missing or stale (${names}).\nRun \`npm run build\` first.`,
			);
			process.exit(1);
		}
		console.error(`run-tests: building ${names} (output missing or older than sources)`);
		for (const w of stale) {
			try {
				execFileSync("npm", ["run", "build", "-w", w.name], {
					cwd: repoRoot,
					stdio: ["ignore", "inherit", "inherit"],
				});
			} catch {
				console.error(`run-tests: building ${w.name} failed; fix the build (\`npm run build -w ${w.name}\`) before testing.`);
				process.exit(1);
			}
		}
	}
}

console.log(`run-tests: ${files.length} file(s), concurrency ${concurrency}`);
const started = performance.now();
const totals = { tests: 0, pass: 0, fail: 0 };
// Test files run in detached process groups, so a terminal Ctrl-C (or a CI
// cancel's SIGTERM) does not reach them: stop dispatching and kill them here.
let cancelled = false;
for (const sig of ["SIGINT", "SIGTERM", "SIGHUP"]) {
	process.on(sig, () => {
		cancelled = true;
		killActiveTestGroups("SIGKILL");
		console.error(`\nrun-tests: ${sig} — killed running test files, not starting more`);
		process.exit(sig === "SIGINT" ? 130 : 143);
	});
}
const results = await runPool(files, concurrency, async (file) => {
	const r = await runTestFile({ cwd, file, testTimeoutMs, fileTimeoutMs });
	for (const key of Object.keys(totals)) {
		// The file's own summary is the LAST one: a test that spawns its own
		// `node --test` child can echo an earlier, nested summary.
		const all = [...r.output.matchAll(new RegExp(`^ℹ ${key} (\\d+)$`, "gm"))];
		const last = all.at(-1);
		if (last) totals[key] += Number(last[1]);
	}
	const secs = (r.ms / 1000).toFixed(1);
	if (r.timedOut) {
		console.log(r.output);
		console.log(`✖ ${file} TIMED OUT after ${fileTimeoutMs} ms (TEST_FILE_TIMEOUT_MS) — killed`);
	} else if (r.code !== 0) {
		console.log(r.output);
		console.log(`✖ ${file} (${secs}s, exit ${r.code})`);
	} else {
		console.log(`✔ ${file} (${secs}s)`);
	}
	return r;
}, () => cancelled);

const failed = results.filter((r) => r.timedOut || r.code !== 0);
const wall = ((performance.now() - started) / 1000).toFixed(1);
console.log(
	`\nrun-tests: ${files.length - failed.length}/${files.length} files passed; tests ${totals.tests}, pass ${totals.pass}, fail ${totals.fail}; ${wall}s wall at concurrency ${concurrency}`,
);
console.log("Slowest files:");
for (const r of [...results].sort((a, b) => b.ms - a.ms).slice(0, 5)) {
	console.log(`  ${(r.ms / 1000).toFixed(1)}s  ${r.file}`);
}
if (failed.length > 0) {
	console.log(`\nFailed files:\n${failed.map((r) => `  ${r.file}${r.timedOut ? " (timed out)" : ""}`).join("\n")}`);
	process.exit(1);
}
