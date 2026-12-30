// Unit + end-to-end tests for the shared test runner (scripts/run-tests.mjs,
// scripts/lib/test-runner.mjs) — nano-ide#730.
import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import {
	acquireBuildLock,
	breakStaleLock,
	buildClosure,
	buildLockDir,
	removeLegacyLockDir,
	buildFailedMarker,
	buildOutput,
	buildWorkspaces,
	ensureBuilds,
	findTestFiles,
	globToRegExp,
	isBuildFresh,
	nodeTestArgs,
	readWorkspaces,
	recordedBuild,
	requiredBuilds,
	resolveConcurrency,
	runPool,
	runTestFile,
	testsNeedOwnBuild,
} from "./test-runner.mjs";

const execFileAsync = promisify(execFile);
const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const runner = join(repoRoot, "scripts", "run-tests.mjs");

/** @param {(dir: string) => Promise<void> | void} fn */
async function withTmp(fn) {
	const dir = mkdtempSync(join(tmpdir(), "run-tests-"));
	try {
		await fn(dir);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}

test("resolveConcurrency: TEST_CONCURRENCY wins, else half the cores, at least 1", () => {
	assert.equal(resolveConcurrency({ TEST_CONCURRENCY: "2" }, 8), 2);
	assert.equal(resolveConcurrency({}, 8), 4);
	assert.equal(resolveConcurrency({}, 7), 3);
	assert.equal(resolveConcurrency({}, 1), 1);
	assert.equal(resolveConcurrency({ TEST_CONCURRENCY: "" }, 4), 2);
	assert.throws(() => resolveConcurrency({ TEST_CONCURRENCY: "0" }, 4), /TEST_CONCURRENCY/);
	assert.throws(() => resolveConcurrency({ TEST_CONCURRENCY: "two" }, 4), /TEST_CONCURRENCY/);
});

test("globToRegExp: * stays in a segment, **/ crosses segments (including none)", () => {
	const re = globToRegExp("src/**/*.test.ts");
	assert.ok(re.test("src/a.test.ts"));
	assert.ok(re.test("src/x/y/a.test.ts"));
	assert.ok(!re.test("src/a.test.tsx"));
	assert.ok(!re.test("other/a.test.ts"));
	assert.ok(!globToRegExp("test/*.test.ts").test("test/sub/a.test.ts"));
});

test("findTestFiles skips node_modules and dist and defaults to node's test patterns", async () => {
	await withTmp((dir) => {
		for (const f of ["a.test.ts", "src/b.test.mjs", "node_modules/x/c.test.js", "dist/d.test.js", "e.ts"]) {
			mkdirSync(dirname(join(dir, f)), { recursive: true });
			writeFileSync(join(dir, f), "");
		}
		assert.deepEqual(findTestFiles(dir, []), ["a.test.ts", "src/b.test.mjs"]);
		assert.deepEqual(findTestFiles(dir, ["src/**/*.test.mjs"]), ["src/b.test.mjs"]);
	});
});

test("nodeTestArgs keeps --test-force-exit and strips types only for TS", () => {
	assert.deepEqual(nodeTestArgs("a.test.ts", 60000), [
		"--test",
		"--test-timeout=60000",
		"--test-force-exit",
		"--test-reporter=spec",
		"--experimental-strip-types",
		"a.test.ts",
	]);
	assert.ok(!nodeTestArgs("a.test.mjs", 1).includes("--experimental-strip-types"));
});

test("runPool never exceeds its limit and keeps result order", async () => {
	let inFlight = 0;
	let peak = 0;
	const out = await runPool([5, 1, 4, 2, 3, 1], 2, async (ms) => {
		inFlight++;
		peak = Math.max(peak, inFlight);
		await new Promise((r) => setTimeout(r, ms * 5));
		inFlight--;
		return ms * 10;
	});
	assert.equal(peak, 2);
	assert.deepEqual(out, [50, 10, 40, 20, 30, 10]);
});

test("TEST_CONCURRENCY=2: the runner never runs more than 2 test files at once", async () => {
	await withTmp(async (dir) => {
		const log = join(dir, "log");
		writeFileSync(log, "");
		// Each file appends start/end marks; overlap is reconstructed from the log.
		const body = `import { appendFileSync } from "node:fs";
import { test } from "node:test";
test("t", async () => {
  appendFileSync(${JSON.stringify(log)}, "+\\n");
  await new Promise((r) => setTimeout(r, 300));
  appendFileSync(${JSON.stringify(log)}, "-\\n");
});
`;
		for (let i = 0; i < 6; i++) writeFileSync(join(dir, `f${i}.test.mjs`), body);
		const { stdout } = await execFileAsync(process.execPath, [runner, "*.test.mjs"], {
			cwd: dir,
			env: { ...process.env, TEST_CONCURRENCY: "2" },
		});
		assert.match(stdout, /concurrency 2/);
		let now = 0;
		let peak = 0;
		for (const mark of readFileSync(log, "utf8").trim().split("\n")) {
			now += mark === "+" ? 1 : -1;
			peak = Math.max(peak, now);
		}
		assert.equal(peak, 2);
	});
});

test("a hung file is killed after TEST_FILE_TIMEOUT_MS and named", async () => {
	await withTmp(async (dir) => {
		writeFileSync(
			join(dir, "hang.test.mjs"),
			`import { test } from "node:test";\ntest("hang", () => new Promise(() => { setInterval(() => {}, 1000); }));\n`,
		);
		writeFileSync(join(dir, "ok.test.mjs"), `import { test } from "node:test";\ntest("ok", () => {});\n`);
		const err = await execFileAsync(process.execPath, [runner], {
			cwd: dir,
			env: { ...process.env, TEST_FILE_TIMEOUT_MS: "1500" },
		}).then(
			() => assert.fail("runner should fail"),
			(e) => e,
		);
		assert.equal(err.code, 1);
		assert.match(err.stdout, /✖ hang\.test\.mjs TIMED OUT after 1500 ms/);
		assert.match(err.stdout, /✔ ok\.test\.mjs/);
		assert.match(err.stdout, /Slowest files:/);
	});
});

test("buildOutput reads main, then exports['.']", () => {
	assert.equal(buildOutput({ main: "./dist/index.js" }), "./dist/index.js");
	assert.equal(buildOutput({ exports: { ".": { types: "x", default: "./dist/a.js" } } }), "./dist/a.js");
	assert.equal(buildOutput({ exports: "./dist/b.js" }), "./dist/b.js");
	assert.equal(buildOutput({}), undefined);
});

const ws = (name, deps, hasBuild = true) => ({ name, dir: "/x", deps, hasBuild, output: "./dist/i.js" });

test("buildClosure: transitive intra-repo deps in build order, buildless ones dropped", () => {
	const all = [ws("t", ["u", "ext"]), ws("u", ["w", "a"]), ws("w", []), ws("a", []), ws("other", []), ws("nb", [], false)];
	const names = buildClosure("t", all).map((w) => w.name);
	assert.deepEqual(new Set(names), new Set(["t", "u", "w", "a"]));
	assert.ok(names.indexOf("w") < names.indexOf("u"));
	assert.ok(names.indexOf("u") < names.indexOf("t"));
	assert.deepEqual(
		requiredBuilds(all[0], all, false).map((w) => w.name).includes("t"),
		false,
	);
});

test("the real workspace graph: urban-testkit's tests need urban and its deps built", () => {
	const all = readWorkspaces(repoRoot);
	const self = all.find((w) => w.name === "@nanobpm/urban-testkit");
	assert.ok(self);
	const names = requiredBuilds(self, all, false).map((w) => w.name);
	for (const dep of ["@nanobpm/urban", "@nanobpm/workflow", "@nanobpm/agentic"]) {
		assert.ok(names.includes(dep), `${dep} in ${names.join(", ")}`);
	}
});

test("testsNeedOwnBuild detects ../dist imports and self-name imports only", async () => {
	await withTmp((dir) => {
		writeFileSync(join(dir, "a.test.ts"), `import { x } from "./a.ts";\n`);
		writeFileSync(join(dir, "b.test.ts"), `import { x } from "../dist/index.js";\n`);
		writeFileSync(join(dir, "c.test.ts"), `import { x } from "@scope/pkg/sub";\n`);
		writeFileSync(join(dir, "d.test.ts"), `import { x } from "@scope/pkg-other";\n`);
		assert.equal(testsNeedOwnBuild(dir, "@scope/pkg", ["a.test.ts", "d.test.ts"]), false);
		assert.equal(testsNeedOwnBuild(dir, "@scope/pkg", ["b.test.ts"]), true);
		assert.equal(testsNeedOwnBuild(dir, "@scope/pkg", ["c.test.ts"]), true);
	});
});

test("isBuildFresh: missing output is stale; output older than a source is stale", async () => {
	await withTmp((dir) => {
		const w = { name: "p", dir, deps: [], hasBuild: true, output: "./dist/index.js" };
		mkdirSync(join(dir, "src"));
		writeFileSync(join(dir, "package.json"), "{}");
		writeFileSync(join(dir, "src", "index.ts"), "");
		writeFileSync(join(dir, "src", "index.test.ts"), "");
		assert.equal(isBuildFresh(w), false);
		mkdirSync(join(dir, "dist"));
		writeFileSync(join(dir, "dist", "index.js"), "");
		const old = new Date(Date.now() - 60_000);
		for (const f of ["package.json", "src", "src/index.ts", "src/index.test.ts"]) utimesSync(join(dir, f), old, old);
		assert.equal(isBuildFresh(w), true);
		// Editing a test file does not force a rebuild; editing a source does.
		utimesSync(join(dir, "src", "index.test.ts"), new Date(), new Date(Date.now() + 5_000));
		assert.equal(isBuildFresh(w), true);
		utimesSync(join(dir, "src", "index.ts"), new Date(), new Date(Date.now() + 5_000));
		assert.equal(isBuildFresh(w), false);
	});
});

test("every workspace test script goes through the shared runner", () => {
	const offenders = readWorkspaces(repoRoot)
		.map((w) => [w.name, JSON.parse(readFileSync(join(w.dir, "package.json"), "utf8")).scripts?.test])
		.filter(([, script]) => typeof script === "string" && !script.includes("scripts/run-tests.mjs"));
	assert.deepEqual(offenders, []);
});

test("isBuildFresh: a changed build script (e.g. a generator under scripts/) is stale", async () => {
	await withTmp((dir) => {
		const w = { name: "p", dir, deps: [], hasBuild: true, output: "./dist/index.js" };
		mkdirSync(join(dir, "src"));
		mkdirSync(join(dir, "scripts"));
		writeFileSync(join(dir, "package.json"), "{}");
		writeFileSync(join(dir, "src", "index.ts"), "");
		writeFileSync(join(dir, "scripts", "gen.mjs"), "");
		mkdirSync(join(dir, "dist"));
		writeFileSync(join(dir, "dist", "index.js"), "");
		const later = new Date(Date.now() + 5_000);
		utimesSync(join(dir, "dist", "index.js"), later, later);
		assert.equal(isBuildFresh(w), true);
		const latest = new Date(Date.now() + 10_000);
		utimesSync(join(dir, "scripts", "gen.mjs"), latest, latest);
		assert.equal(isBuildFresh(w), false);
	});
});

test("isBuildFresh: deleting a source file after a build is stale", async () => {
	await withTmp((dir) => {
		const w = { name: "p", dir, deps: [], hasBuild: true, output: "./dist/index.js" };
		mkdirSync(join(dir, "src", "nodes"), { recursive: true });
		writeFileSync(join(dir, "package.json"), "{}");
		writeFileSync(join(dir, "src", "index.ts"), "");
		writeFileSync(join(dir, "src", "nodes", "a.ts"), "");
		const old = new Date(Date.now() - 60_000);
		for (const f of ["package.json", "src/index.ts", "src/nodes/a.ts", "src/nodes", "src"]) {
			utimesSync(join(dir, f), old, old);
		}
		mkdirSync(join(dir, "dist"));
		writeFileSync(join(dir, "dist", "index.js"), "");
		assert.equal(isBuildFresh(w), true);
		rmSync(join(dir, "src", "nodes", "a.ts"));
		assert.equal(isBuildFresh(w), false);
	});
});

test("nodeTestArgs selects the spec reporter so summaries parse even when stdout is piped", () => {
	assert.ok(nodeTestArgs("a.test.mjs", 1).includes("--test-reporter=spec"));
});

test("the runner's aggregate counts are non-zero for piped output", async () => {
	await withTmp(async (dir) => {
		writeFileSync(join(dir, "a.test.mjs"), `import { test } from "node:test";\ntest("a", () => {});\ntest("b", () => {});\n`);
		const { stdout } = await execFileAsync(process.execPath, [runner], { cwd: dir });
		assert.match(stdout, /tests 2, pass 2, fail 0/);
	});
});

test("cancelling the runner (SIGTERM) kills active test process groups and stops dispatch", async () => {
	if (process.platform === "win32") return;
	await withTmp(async (dir) => {
		const pidFile = join(dir, "pid");
		writeFileSync(
			join(dir, "a.test.mjs"),
			`import { writeFileSync } from "node:fs";\nimport { test } from "node:test";\ntest("hang", () => { writeFileSync(${JSON.stringify(pidFile)}, String(process.pid)); return new Promise(() => { setInterval(() => {}, 1000); }); });\n`,
		);
		writeFileSync(join(dir, "b.test.mjs"), `import { test } from "node:test";\ntest("b", () => {});\n`);
		const { spawn } = await import("node:child_process");
		const child = spawn(process.execPath, [runner], { cwd: dir, env: { ...process.env, TEST_CONCURRENCY: "1" }, stdio: ["ignore", "pipe", "pipe"] });
		let out = "";
		child.stdout.on("data", (d) => {
			out += d;
		});
		const deadline = Date.now() + 20_000;
		while (!existsSync(pidFile) || readFileSync(pidFile, "utf8") === "") {
			if (Date.now() > deadline) assert.fail("test never started");
			await new Promise((r) => setTimeout(r, 50));
		}
		const testPid = Number(readFileSync(pidFile, "utf8"));
		const exited = new Promise((r) => child.on("close", (code, signal) => r({ code, signal })));
		child.kill("SIGTERM");
		const { code } = await exited;
		assert.notEqual(code, 0);
		await new Promise((r) => setTimeout(r, 300));
		assert.throws(() => process.kill(testPid, 0), /ESRCH/);
		assert.doesNotMatch(out, /b\.test\.mjs/);
	});
});

// A two-package repo (b depends on a) whose builds really run: each build
// copies src/index.js to dist/index.js and appends its name to build.log; a
// package whose src contains "BROKEN" emits its output and THEN fails, like
// tsc without noEmitOnError.
const BUILD_SCRIPT = `
const fs = require("node:fs");
fs.mkdirSync("dist", { recursive: true });
const src = fs.readFileSync("src/index.js", "utf8");
fs.writeFileSync("dist/index.js", src);
fs.appendFileSync("../../build.log", require("./package.json").name + "\\n");
if (src.includes("BROKEN")) process.exit(1);
`;
function fakeRepo(dir) {
	for (const [name, deps] of [["a", {}], ["b", { a: "*" }]]) {
		const pkg = join(dir, "packages", name);
		mkdirSync(join(pkg, "src"), { recursive: true });
		writeFileSync(join(pkg, "package.json"), JSON.stringify({ name, main: "./dist/index.js", scripts: { build: "node build.cjs" }, dependencies: deps }));
		writeFileSync(join(pkg, "build.cjs"), BUILD_SCRIPT);
		writeFileSync(join(pkg, "src", "index.js"), "ok");
		const old = new Date(Date.now() - 60_000);
		for (const f of ["package.json", "src/index.js", "src"]) utimesSync(join(pkg, f), old, old);
	}
	const workspaces = readWorkspaces(dir);
	const self = workspaces.find((w) => w.name === "b");
	const run = (env = {}) =>
		ensureBuilds({
			self,
			workspaces,
			includeSelf: true,
			env,
			build: (w) => execFileSync(process.execPath, ["build.cjs"], { cwd: w.dir, stdio: "ignore" }),
		});
	const log = () => (existsSync(join(dir, "build.log")) ? readFileSync(join(dir, "build.log"), "utf8").trim().split("\n") : []);
	return { run, log };
}

test("ensureBuilds: missing deps build in order, and a second run reuses the outputs", async () => {
	await withTmp((dir) => {
		const { run, log } = fakeRepo(dir);
		assert.deepEqual(run(), { ok: true, built: ["a", "b"] });
		assert.deepEqual(log(), ["a", "b"]);
		assert.deepEqual(run(), { ok: true, built: [] });
		assert.deepEqual(log(), ["a", "b"]);
	});
});

test("ensureBuilds: TEST_BUILD=0 reports the stale set and builds nothing", async () => {
	await withTmp((dir) => {
		const { run, log } = fakeRepo(dir);
		const r = run({ TEST_BUILD: "0" });
		assert.equal(r.ok, false);
		assert.match(r.ok ? "" : r.message, /\(a, b\)[\s\S]*npm run build/);
		assert.deepEqual(log(), []);
	});
});

test("ensureBuilds: a failed build that emitted output is not trusted as fresh next run", async () => {
	await withTmp((dir) => {
		const { run, log } = fakeRepo(dir);
		const src = join(dir, "packages", "a", "src", "index.js");
		writeFileSync(src, "BROKEN");
		utimesSync(src, new Date(Date.now() - 30_000), new Date(Date.now() - 30_000));
		const first = run();
		assert.equal(first.ok, false);
		assert.ok(existsSync(join(dir, "packages", "a", "dist", "index.js")), "the failed build emitted output");
		assert.equal(run().ok, false, "the next run rebuilds a instead of skipping it");
		assert.deepEqual(log(), ["a", "a"]);
		writeFileSync(src, "fixed");
		// Pin the source mtime: the build's output must not share its tick.
		utimesSync(src, new Date(Date.now() - 30_000), new Date(Date.now() - 30_000));
		assert.deepEqual(run(), { ok: true, built: ["a", "b"] });
		assert.deepEqual(run(), { ok: true, built: [] });
	});
});

/** Simulate the root `npm run build` (scripts/build-workspaces.mjs) over the fake repo. */
function explicitBuild(dir) {
	const later = new Date(Date.now() + 5_000);
	buildWorkspaces(readWorkspaces(dir), (w) => {
		try {
			execFileSync(process.execPath, ["build.cjs"], { cwd: w.dir, stdio: "ignore" });
		} finally {
			if (existsSync(join(w.dir, "dist", "index.js"))) utimesSync(join(w.dir, "dist", "index.js"), later, later);
		}
	});
}

test("ensureBuilds: a successful explicit build after a failed runner build clears the failure (TEST_BUILD=0)", async () => {
	await withTmp((dir) => {
		const { run } = fakeRepo(dir);
		const src = join(dir, "packages", "a", "src", "index.js");
		writeFileSync(src, "BROKEN");
		const past = new Date(Date.now() - 30_000);
		utimesSync(src, past, past);
		assert.equal(run().ok, false);
		// The user fixes the source and runs `npm run build` themselves (not via the runner).
		writeFileSync(src, "fixed");
		utimesSync(src, past, past);
		explicitBuild(dir);
		assert.deepEqual(run({ TEST_BUILD: "0" }), { ok: true, built: [] });
	});
});

test("ensureBuilds: a failed explicit build that emits newer output is still untrusted (TEST_BUILD=0)", async () => {
	await withTmp((dir) => {
		const { run } = fakeRepo(dir);
		const src = join(dir, "packages", "a", "src", "index.js");
		writeFileSync(src, "BROKEN");
		const past = new Date(Date.now() - 30_000);
		utimesSync(src, past, past);
		assert.equal(run().ok, false);
		assert.throws(() => explicitBuild(dir));
		assert.equal(run({ TEST_BUILD: "0" }).ok, false);
	});
});

test("ensureBuilds: a failed explicit build with no prior runner build is untrusted (TEST_BUILD=0)", async () => {
	await withTmp((dir) => {
		const { run } = fakeRepo(dir);
		const src = join(dir, "packages", "a", "src", "index.js");
		writeFileSync(src, "BROKEN");
		const past = new Date(Date.now() - 30_000);
		utimesSync(src, past, past);
		assert.throws(() => explicitBuild(dir));
		assert.equal(run({ TEST_BUILD: "0" }).ok, false);
	});
});

test("recordedBuild: an interrupted build (killed mid-way, output newer than sources) is never fresh", async () => {
	await withTmp((dir) => {
		const w = { name: "p", dir, deps: [], hasBuild: true, output: "./dist/index.js" };
		mkdirSync(join(dir, "src"));
		writeFileSync(join(dir, "package.json"), "{}");
		writeFileSync(join(dir, "src", "index.ts"), "");
		const old = new Date(Date.now() - 60_000);
		for (const f of ["package.json", "src/index.ts", "src"]) utimesSync(join(dir, f), old, old);
		const interrupted = new Error("simulated SIGKILL: the process never returns");
		assert.throws(
			() =>
				recordedBuild(w, () => {
					// tsc emitted partial output, then the process was killed before
					// returning; no catch/finally of the runner ever ran.
					mkdirSync(join(dir, "dist"));
					writeFileSync(join(dir, "dist", "index.js"), "partial");
					assert.equal(existsSync(buildFailedMarker(w)), true, "marker exists while the build runs");
					throw interrupted;
				}),
			interrupted,
		);
		assert.equal(isBuildFresh(w), false);
		recordedBuild(w, () => writeFileSync(join(dir, "dist", "index.js"), "full"));
		assert.equal(existsSync(buildFailedMarker(w)), false);
		assert.equal(isBuildFresh(w), true);
	});
});

test("runTestFile: a spawn failure is reported as a failed file and the run continues", async () => {
	await withTmp(async (dir) => {
		writeFileSync(join(dir, "ok.test.mjs"), 'import { test } from "node:test";\ntest("ok", () => {});\n');
		const opts = { testTimeoutMs: 30_000, fileTimeoutMs: 60_000 };
		const results = await Promise.all([
			runTestFile({ ...opts, cwd: join(dir, "does-not-exist"), file: "ok.test.mjs" }),
			runTestFile({ ...opts, cwd: dir, file: "ok.test.mjs" }),
		]);
		assert.notEqual(results[0].code, 0);
		assert.match(results[0].output, /failed to run ok\.test\.mjs/);
		assert.equal(results[1].code, 0, results[1].output);
	});
});

test("isBuildFresh: output with the same mtime as a source is stale (coarse-mtime collision)", async () => {
	await withTmp((dir) => {
		const w = { name: "p", dir, deps: [], hasBuild: true, output: "./dist/index.js" };
		mkdirSync(join(dir, "src"));
		mkdirSync(join(dir, "dist"));
		writeFileSync(join(dir, "package.json"), "{}");
		writeFileSync(join(dir, "src", "index.ts"), "");
		writeFileSync(join(dir, "dist", "index.js"), "");
		const t = new Date(Date.now() - 60_000);
		for (const f of ["package.json", "src", "src/index.ts", "dist/index.js"]) utimesSync(join(dir, f), t, t);
		assert.equal(isBuildFresh(w), false);
		const later = new Date(t.getTime() + 1_000);
		utimesSync(join(dir, "dist", "index.js"), later, later);
		assert.equal(isBuildFresh(w), true);
	});
});

test("recordedBuild: concurrent builds across processes are serialised, so a success never clears a running build's marker", async () => {
	await withTmp(async (dir) => {
		const w = { name: "p", dir, deps: [], hasBuild: true, output: "./dist/index.js" };
		mkdirSync(join(dir, "src"));
		mkdirSync(join(dir, "dist"));
		writeFileSync(join(dir, "package.json"), "{}");
		writeFileSync(join(dir, "src", "index.ts"), "");
		const old = new Date(Date.now() - 60_000);
		for (const f of ["package.json", "src/index.ts", "src"]) utimesSync(join(dir, f), old, old);
		const lib = join(repoRoot, "scripts", "lib", "test-runner.mjs");
		const script = (body) =>
			`import { recordedBuild } from ${JSON.stringify(lib)};\nimport fs from "node:fs";\nconst w = ${JSON.stringify(w)};\n${body}`;
		const started = join(dir, "b-started");
		const go = join(dir, "b-go");
		// B: slow build that emits output and then fails, once released.
		const b = execFileAsync(process.execPath, [
			"--input-type=module",
			"-e",
			script(`try { recordedBuild(w, () => {
				fs.writeFileSync(${JSON.stringify(started)}, "");
				const s = new Int32Array(new SharedArrayBuffer(4));
				const until = Date.now() + 10_000;
				while (!fs.existsSync(${JSON.stringify(go)}) && Date.now() < until) Atomics.wait(s, 0, 0, 20);
				fs.writeFileSync(${JSON.stringify(join(dir, "dist", "index.js"))}, "broken");
				fs.appendFileSync(${JSON.stringify(join(dir, "order"))}, "B\\n");
				throw new Error("B failed");
			}); } catch {}`),
		]);
		while (!existsSync(started)) await new Promise((r) => setTimeout(r, 20));
		// A: fast successful build started while B is running.
		const a = execFileAsync(process.execPath, [
			"--input-type=module",
			"-e",
			script(`recordedBuild(w, () => fs.appendFileSync(${JSON.stringify(join(dir, "order"))}, "A\\n"));`),
		]);
		// Without a lock A finishes now; with one it blocks until B releases.
		await Promise.race([a, new Promise((r) => setTimeout(r, 1_000))]);
		writeFileSync(go, "");
		await Promise.all([a, b]);
		// A's build must not overlap B's: it runs only after B's failed build ended,
		// so its success legitimately supersedes B's output (and clears the marker).
		assert.equal(readFileSync(join(dir, "order"), "utf8"), "B\nA\n");
		assert.equal(existsSync(buildFailedMarker(w)), false);
		assert.equal(existsSync(join(dir, "node_modules", ".cache", "run-tests", "build.lock")), false);
	});
});

/** A pid that is certainly dead: a child that has already exited. */
function deadPid() {
	return Number(execFileSync(process.execPath, ["-e", "process.stdout.write(String(process.pid))"], { encoding: "utf8" }));
}

for (const [label, seed] of [
	["an empty owner record (holder died before writing it)", (lock) => writeFileSync(lock, "")],
	["a garbage owner record", (lock) => writeFileSync(lock, "not-a-pid")],
	["an ownerless legacy lock directory", (lock) => mkdirSync(lock)],
	["a dead owner", (lock) => writeFileSync(lock, `${deadPid()}:abcd`)],
]) {
	test(`acquireBuildLock: recovers an abandoned lock with ${label} instead of waiting forever`, async () => {
		await withTmp(async (dir) => {
			const w = { name: "p", dir, deps: [], hasBuild: true, output: "./dist/index.js" };
			const lock = buildLockDir(w);
			mkdirSync(dirname(lock), { recursive: true });
			seed(lock);
			const child = execFileAsync(
				process.execPath,
				[
					"--input-type=module",
					"-e",
					`import { acquireBuildLock } from ${JSON.stringify(join(repoRoot, "scripts", "lib", "test-runner.mjs"))};
					acquireBuildLock(${JSON.stringify(w)})();`,
				],
				{ timeout: 10_000 },
			);
			await child;
			assert.equal(existsSync(lock), false);
		});
	});
}

test("breakStaleLock: competing recoverers of the same dead owner never delete the lock a new owner acquired", async () => {
	await withTmp(async (dir) => {
		const w = { name: "p", dir, deps: [], hasBuild: true, output: "./dist/index.js" };
		const lock = buildLockDir(w);
		mkdirSync(dirname(lock), { recursive: true });
		const stale = `${deadPid()}:abcd`;
		writeFileSync(lock, stale);
		// A and B both observed `stale`. B wins the takeover and acquires the lock.
		assert.equal(breakStaleLock(w, stale), true);
		const releaseB = acquireBuildLock(w);
		const bToken = readFileSync(lock, "utf8");
		// A now acts on its stale observation: it must not remove B's live lock.
		assert.equal(breakStaleLock(w, stale), false);
		assert.equal(readFileSync(lock, "utf8"), bToken);
		releaseB();
		assert.equal(existsSync(lock), false);
	});
});

test("acquireBuildLock: release never deletes a lock that a different owner now holds", async () => {
	await withTmp(async (dir) => {
		const w = { name: "p", dir, deps: [], hasBuild: true, output: "./dist/index.js" };
		const lock = buildLockDir(w);
		mkdirSync(dirname(lock), { recursive: true });
		const release = acquireBuildLock(w);
		// Simulate our lock being taken over and replaced by another owner.
		writeFileSync(lock, `${process.pid}:ffff`);
		release();
		assert.equal(readFileSync(lock, "utf8"), `${process.pid}:ffff`);
	});
});

test("removeLegacyLockDir: never deletes a live file lock that replaced the legacy directory", () => {
	const dir = mkdtempSync(join(tmpdir(), "legacy-lock-"));
	try {
		const lock = join(dir, "build.lock");
		// Contender A already replaced the legacy directory with its live file lock;
		// contender B, which observed EISDIR earlier, now runs legacy recovery.
		writeFileSync(lock, `${process.pid}:abcd`);
		removeLegacyLockDir(lock);
		assert.equal(readFileSync(lock, "utf8"), `${process.pid}:abcd`);
		// A real legacy directory (with contents) is removed.
		rmSync(lock);
		mkdirSync(join(lock, "nested"), { recursive: true });
		writeFileSync(join(lock, "owner"), "x");
		removeLegacyLockDir(lock);
		assert.equal(existsSync(lock), false);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
