// Run: node --test "scripts/lib/**/*.test.mjs"
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { jobsMissingTimeout, testScriptsMissingTimeout } from "./ci-timeouts.mjs";

const root = fileURLToPath(new URL("../../", import.meta.url));

test("jobsMissingTimeout flags jobs without timeout-minutes", () => {
	const yml = [
		"name: X",
		"jobs:",
		"  a:",
		"    runs-on: ubuntu-latest",
		"    timeout-minutes: 5",
		"    steps:",
		"      - run: echo timeout-minutes: 1",
		"  b:",
		"    runs-on: ubuntu-latest",
		"    steps:",
		"      - run: echo",
		"",
	].join("\n");
	assert.deepEqual(jobsMissingTimeout(yml), ["b"]);
});

test("testScriptsMissingTimeout flags node --test without --test-timeout", () => {
	assert.deepEqual(
		testScriptsMissingTimeout({
			ok: "node --test --test-timeout=60000 --test-force-exit x",
			noForce: "node --test --test-timeout=60000 x",
			bad: "node --test --experimental-strip-types x",
			other: "tsc",
		}),
		["noForce", "bad"],
	);
});

test("jobsMissingTimeout is not fooled by comments or blank lines inside jobs", () => {
	const yml = [
		"jobs:",
		"  a:",
		"    timeout-minutes: 5",
		"# column-zero comment",
		"",
		"  b:",
		"    runs-on: ubuntu-latest",
		"  # indented comment",
		"    # timeout-minutes: 5",
		"",
	].join("\n");
	assert.deepEqual(jobsMissingTimeout(yml), ["b"]);
});

test("testScriptsMissingTimeout checks every node --test invocation separately", () => {
	assert.deepEqual(
		testScriptsMissingTimeout({
			ok: "node --test --test-timeout=60000 --test-force-exit a && node --test --test-timeout=1 --test-force-exit b",
			secondBare: "node --test --test-timeout=60000 --test-force-exit a && node --test b",
			firstBare: "node --test a; node --test --test-timeout=60000 --test-force-exit b",
			splitFlags: "node --test --test-timeout=60000 a || node --test --test-force-exit b",
			piped: "node --test a | tee x --test-timeout=1 --test-force-exit",
		}),
		["secondBare", "firstBare", "splitFlags", "piped"],
	);
});

test("every workflow job declares timeout-minutes", () => {
	const dir = join(root, ".github/workflows");
	for (const f of readdirSync(dir).filter((n) => /\.ya?ml$/.test(n))) {
		assert.deepEqual(jobsMissingTimeout(readFileSync(join(dir, f), "utf8")), [], `${f}: jobs missing timeout-minutes`);
	}
});

test("every node --test script passes --test-timeout and --test-force-exit", () => {
	const pkgs = [join(root, "package.json")];
	const walk = (d, depth) => {
		for (const e of readdirSync(d, { withFileTypes: true })) {
			if (!e.isDirectory() || e.name === "node_modules" || e.name === "dist" || e.name.startsWith(".")) continue;
			const p = join(d, e.name);
			if (existsSync(join(p, "package.json"))) pkgs.push(join(p, "package.json"));
			if (depth > 0) walk(p, depth - 1);
		}
	};
	walk(join(root, "packages"), 1);
	for (const p of pkgs) {
		const { scripts } = JSON.parse(readFileSync(p, "utf8"));
		assert.deepEqual(testScriptsMissingTimeout(scripts), [], `${p}: scripts missing --test-timeout/--test-force-exit`);
	}
});

test("a hanging test with a leaked handle fails within --test-timeout, named", () => {
	const dir = mkdtempSync(join(tmpdir(), "hang-"));
	try {
		const file = join(dir, "hang.test.mjs");
		writeFileSync(
			file,
			'import { test } from "node:test";\ntest("deliberately hanging test", () => new Promise(() => { setInterval(() => {}, 1000); }));\n',
		);
		const started = Date.now();
		const r = spawnSync(process.execPath, ["--test", "--test-timeout=500", "--test-force-exit", "--test-reporter=spec", file], {
			encoding: "utf8",
			timeout: 30000,
			env: Object.fromEntries(Object.entries(process.env).filter(([k]) => k !== "NODE_TEST_CONTEXT")),
		});
		assert.notEqual(r.status, 0, "hanging test must fail");
		assert.equal(r.signal, null, "runner must exit on its own, not be killed");
		assert.ok(Date.now() - started < 30000);
		// Node 22 applies --test-timeout to the whole file too, so the file-level
		// cancel can win the race and only the file (not the test) is named.
		// Node 24 names the test instead. Either way the hang is attributed.
		assert.ok(
			r.stdout.includes("deliberately hanging test") || r.stdout.includes(file),
			`hanging test or file must be named in output:\n${r.stdout}`,
		);
		assert.match(r.stdout, /timed out after 500ms/);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("jobsMissingTimeout honours trailing YAML comments on jobs: and job keys", () => {
	const yaml = ["jobs: # CI jobs", "  build: # Build and test", "    runs-on: ubuntu-latest", "  lint:   # Lint", "    timeout-minutes: 5 # cap", "  'quoted':", "    runs-on: x"].join("\n");
	assert.deepEqual(jobsMissingTimeout(yaml), ["build", "quoted"]);
});

test("jobsMissingTimeout rejects a timeout-minutes whose value is only a comment", () => {
	assert.deepEqual(jobsMissingTimeout("jobs:\n  a:\n    timeout-minutes: # todo\n"), ["a"]);
	assert.deepEqual(jobsMissingTimeout("jobs:\n  a:\n    timeout-minutes:\n"), ["a"]);
	assert.deepEqual(jobsMissingTimeout("jobs:\n  a:\n    timeout-minutes: 10 # ok\n"), []);
});

test("testScriptsMissingTimeout does not split on separators inside quotes", () => {
	const ok = "node --test --test-timeout=60000 --test-force-exit --test-name-pattern=\"a|b;c&&d\" x.test.mjs";
	const ok2 = "node --test --test-name-pattern='a||b' --test-timeout=60000 --test-force-exit x.test.mjs";
	assert.deepEqual(testScriptsMissingTimeout({ ok, ok2 }), []);
	// Separators outside quotes still split per invocation.
	const bad = "node --test --test-timeout=1 --test-force-exit \"a|b\" | node --test y";
	assert.deepEqual(testScriptsMissingTimeout({ bad }), ["bad"]);
});

test("testScriptsMissingTimeout splits on background '&' and newlines, not redirections", () => {
	const bg = "node --test a.test.mjs & node --test --test-timeout=1 --test-force-exit b.test.mjs";
	const nl = "node --test a.test.mjs\nnode --test --test-timeout=1 --test-force-exit b.test.mjs";
	assert.deepEqual(testScriptsMissingTimeout({ bg, nl }), ["bg", "nl"]);
	const redir = "node --test --test-timeout=1 --test-force-exit x.test.mjs 2>&1 &> out.log";
	assert.deepEqual(testScriptsMissingTimeout({ redir }), []);
});

test("flag text inside a quoted option value is not taken as a real flag", () => {
	const r = testScriptsMissingTimeout({
		quotedPattern: "node --test --test-force-exit --test-name-pattern=\"--test-timeout=1\" x.test.mjs",
		quotedSingle: "node --test '--test-name-pattern=--test-timeout=1 --test-force-exit' x.test.mjs",
		quotedNodeOptions: "NODE_OPTIONS=\"--title='--test-timeout=1' --test-force-exit\" node --test x.test.mjs",
		nodeOptionsOk: "NODE_OPTIONS=\"--test-timeout=60000 --test-force-exit\" node --test x.test.mjs",
		spaced: "node --test --test-timeout 60000 --test-force-exit x.test.mjs",
		quotedFlags: "node --test \"--test-timeout=60000\" '--test-force-exit' x.test.mjs",
	});
	assert.deepEqual(r, ["quotedPattern", "quotedSingle", "quotedNodeOptions"]);
});

test("a space-separated option value is not taken as a real flag", () => {
	const scripts = {};
	for (const opt of ["--test-name-pattern", "--test-skip-pattern", "--title", "-r", "--require", "--import", "--loader", "--conditions", "-C", "--env-file"]) {
		scripts[opt] = `node --test --test-force-exit ${opt} --test-timeout=1 x.test.mjs`;
	}
	scripts.nodeOptions = "NODE_OPTIONS='--test-force-exit --require --test-timeout=1' node --test x.test.mjs";
	scripts.timeoutValueIsOption = "node --test --test-force-exit --test-timeout --test-name-pattern x.test.mjs";
	assert.deepEqual(testScriptsMissingTimeout(scripts), Object.keys(scripts));
	assert.deepEqual(testScriptsMissingTimeout({ ok: "node --test --test-name-pattern foo --test-timeout 60000 --test-force-exit x.test.mjs" }), []);
});

test("words after the first positional are script argv, not node options", () => {
	const scripts = {
		afterFile: "node --test x.test.mjs --test-timeout=1 --test-force-exit",
		afterDashDash: "node --test -- --test-timeout=1 --test-force-exit",
		mixed: "node --test --test-force-exit x.test.mjs --test-timeout=60000",
	};
	assert.deepEqual(testScriptsMissingTimeout(scripts), Object.keys(scripts));
});

test("jobsMissingTimeout derives indentation instead of assuming 2/4 spaces", () => {
	// 4-space jobs: the old fixed-indent parser saw no jobs here and passed.
	assert.deepEqual(jobsMissingTimeout("jobs:\n    a:\n        runs-on: x\n    b:\n        timeout-minutes: 5\n"), ["a"]);
	// 1-space jobs, 3-space keys.
	assert.deepEqual(jobsMissingTimeout("jobs:\n a:\n   runs-on: x\n b:\n   timeout-minutes: 5\n"), ["a"]);
	// A step-level timeout-minutes (deeper than the job keys) does not count.
	assert.deepEqual(jobsMissingTimeout("jobs:\n    a:\n        steps:\n            - run: x\n              timeout-minutes: 5\n"), ["a"]);
});

test("grouping and redirections are shell syntax, not argv (review r4733170137)", () => {
	const B = "--test-timeout=60000 --test-force-exit";
	const unbounded = {
		sub: "(node --test x.test.mjs)",
		subSpaced: "( node --test x.test.mjs )",
		brace: "{ node --test x.test.mjs; }",
		redirFd: "node 2>&1 --test x.test.mjs",
		redirSpaced: "node > out.log --test x.test.mjs",
		redirAll: "node &>log --test x.test.mjs",
		redirQuotedTarget: 'node >"--test-timeout=1" --test x.test.mjs',
		redirSingleQuotedTarget: "node 2>'--test-force-exit' --test x.test.mjs",
		redirEscapedTarget: "node >\\--test-timeout=1 --test x.test.mjs",
		redirPartQuotedTarget: 'node >"--test"-timeout=1 --test x.test.mjs',
		glued: "node --test>out.log x.test.mjs",
		gluedTarget: "node --test --test-force-exit>--test-timeout=1 x.test.mjs",
		gluedFd: "node --test --test-force-exit 2>--test-timeout=1 x.test.mjs",
		gluedInput: "node --test --test-force-exit<--test-timeout=1 x.test.mjs",
		hereString: "node --test --test-force-exit <<< --test-timeout=1 x.test.mjs",
		hereStringGlued: "node --test --test-force-exit<<<--test-timeout=1 x.test.mjs",
		hereStringFd: "node --test --test-force-exit 0<<< --test-timeout=1 x.test.mjs",
	};
	const bounded = {
		sub: `(node --test ${B} x.test.mjs)`,
		brace: `{ node --test ${B} x.test.mjs; }`,
		redirFd: `node 2>&1 --test ${B} x.test.mjs`,
		redirSpaced: `node > out.log --test ${B} x.test.mjs`,
		quotedRedirArg: `node --test ${B} ">x" x.test.mjs`,
		redirQuotedTarget: `node 2>'out.log' --test ${B} x.test.mjs`,
		quotedParen: `node --test --test-name-pattern="(a)" ${B} x.test.mjs`,
		gluedOk: `node --test ${B}>out.log 2>&1`,
		gluedTimeoutDigit: "node --test --test-force-exit --test-timeout=1>x x.test.mjs",
		gluedNode: `node>out.log --test ${B} x.test.mjs`,
		hereStringOk: `node --test ${B} x.test.mjs <<< input`,
		quotedGt: `node --test --test-name-pattern="a>b" ${B} x.test.mjs`,
	};
	assert.deepEqual(testScriptsMissingTimeout(unbounded).sort(), Object.keys(unbounded).sort());
	assert.deepEqual(testScriptsMissingTimeout(bounded), []);
});

test("a later negation of --test-force-exit disables forced exit", () => {
	const ok = "node --test --test-timeout=1 --test-force-exit a.test.mjs";
	assert.deepEqual(testScriptsMissingTimeout({
		a: "node --test --test-timeout=1 --test-force-exit --no-test-force-exit a.test.mjs",
		b: "node --test --test-timeout=1 --test-force-exit=false a.test.mjs",
		c: "NODE_OPTIONS=--no-test-force-exit " + ok.replace("--test-force-exit ", "") ,
		d: ok,
	}), ["a", "b", "c"]);
});

test("command-line flags override NODE_OPTIONS, last occurrence wins for every guarded flag", () => {
	assert.deepEqual(testScriptsMissingTimeout({
		argvNegatesEnv: "NODE_OPTIONS=--test-force-exit node --test --test-timeout=1 --no-test-force-exit a.test.mjs",
		argvEnablesOverEnvNegation: "NODE_OPTIONS=--no-test-force-exit node --test --test-timeout=1 --test-force-exit a.test.mjs",
		laterBadTimeout: "node --test --test-timeout=1 --test-force-exit --test-timeout=abc a.test.mjs",
		argvBadTimeoutOverEnv: "NODE_OPTIONS=--test-timeout=1 node --test --test-force-exit --test-timeout=abc a.test.mjs",
		laterGoodTimeout: "node --test --test-timeout=abc --test-force-exit --test-timeout=1 a.test.mjs",
	}).sort(), ["argvBadTimeoutOverEnv", "argvNegatesEnv", "laterBadTimeout"]);
});

test("testScriptsMissingTimeout resolves flag precedence across NODE_OPTIONS and argv", () => {
	assert.deepEqual(
		testScriptsMissingTimeout({
			ok: "node --test --test-timeout=60000 --test-force-exit x",
			laterZero: "node --test --test-timeout=60000 --test-force-exit --test-timeout=0 x",
			laterInf: "node --test --test-timeout=60000 --test-force-exit --test-timeout=Infinity x",
			spacedZero: "node --test --test-timeout=60000 --test-timeout 0 --test-force-exit x",
			argvOverridesEnv: "NODE_OPTIONS='--test-timeout=60000' node --test --test-timeout=0 --test-force-exit x",
			envBoundedArgvOk: "NODE_OPTIONS='--test-timeout=0' node --test --test-timeout=60000 --test-force-exit x",
			envOnly: "NODE_OPTIONS='--test-timeout=60000 --test-force-exit' node --test x",
			negatedForce: "node --test --test-timeout=60000 --test-force-exit --no-test-force-exit x",
		}),
		["laterZero", "laterInf", "spacedZero", "argvOverridesEnv", "negatedForce"],
	);
});

test("shell redirections are not node argv and do not stop the option scan", () => {
	assert.deepEqual(
		testScriptsMissingTimeout({
			ok: "node --test --test-timeout=60000 --test-force-exit 2>/dev/null x",
			redirThenZero: "node --test --test-timeout=60000 --test-force-exit 2>/dev/null --test-timeout=0 x",
			spacedRedir: "node --test --test-timeout=60000 --test-force-exit > out.log --test-timeout=0 x",
			ampRedir: "node --test --test-timeout=60000 --test-force-exit &>/dev/null --no-test-force-exit x",
			dupRedir: "node --test --test-timeout=60000 --test-force-exit 2>&1 --test-timeout=0 x",
			spacedDup: "node --test --test-timeout=60000 --test-force-exit 2>& 1 --test-timeout=0 x",
			quotedDup: 'node --test --test-timeout=60000 --test-force-exit 2>&"1" --test-timeout=0 x',
			closeFd: "node --test --test-timeout=60000 --test-force-exit 2>&- --test-timeout=0 x",
			// A quoted '>' is a literal word (a positional), not a redirection.
			quotedLiteral: "node --test --test-timeout=60000 --test-force-exit '>' --test-timeout=0",
		}),
		["redirThenZero", "spacedRedir", "ampRedir", "dupRedir", "spacedDup", "quotedDup", "closeFd"],
	);
});

test("only the last NODE_OPTIONS assignment is in effect", () => {
	assert.deepEqual(
		testScriptsMissingTimeout({
			laterEmpty: "NODE_OPTIONS='--test-timeout=60000 --test-force-exit' NODE_OPTIONS='' node --test x",
			laterPartial: "NODE_OPTIONS='--test-timeout=60000 --test-force-exit' NODE_OPTIONS='--test-timeout=60000' node --test x",
			laterFull: "NODE_OPTIONS='' NODE_OPTIONS='--test-timeout=60000 --test-force-exit' node --test x",
		}),
		["laterEmpty", "laterPartial"],
	);
});

test("underscore option-name aliases are normalized to dashes", () => {
	assert.deepEqual(
		testScriptsMissingTimeout({
			underscoreOk: "node --test --test_timeout=60000 --test_force_exit x",
			underscoreInf: "node --test --test-timeout=60000 --test_timeout=Infinity --test-force-exit x",
			underscoreSpaced: "node --test --test-timeout=60000 --test_timeout 0 --test-force-exit x",
			underscoreNegated: "node --test --test-timeout=60000 --test-force-exit --no_test_force_exit x",
			envUnderscore: "NODE_OPTIONS='--test_timeout=0' node --test --test-force-exit --test-timeout=60000 x",
			valueKept: "node --test --test-name-pattern=a_b --test-timeout=60000 --test-force-exit x",
		}),
		["underscoreInf", "underscoreSpaced", "underscoreNegated"],
	);
});

test("NODE_OPTIONS is tokenized like Node, not the shell (no redirection stripping)", () => {
	assert.deepEqual(
		testScriptsMissingTimeout({
			envRedirText: "NODE_OPTIONS='--test-timeout=60000 --test-force-exit --title=a> --test-timeout=0' node --test x.test.mjs",
			envQuoted: "NODE_OPTIONS='--test-force-exit --title=\"a b\" --test-timeout=60000' node --test x",
		}),
		["envRedirText"],
	);
});

test(">| and <& redirections are not command separators", () => {
	assert.deepEqual(
		testScriptsMissingTimeout({
			clobber: "node --test --test-timeout=60000 --test-force-exit >| /dev/null --test-timeout=0 x",
			dupIn: "node --test --test-timeout=60000 --test-force-exit <&0 --test-timeout=0 x",
			escapedPipe: "echo \\> | node --test x",
		}),
		["clobber", "dupIn", "escapedPipe"],
	);
});

test("backslash-newline continuations do not stop the option scan", () => {
	assert.deepEqual(
		testScriptsMissingTimeout({
			continued: "node --test --test-timeout=60000 --test-force-exit \\\n --test-timeout=0 x",
			continuedOk: "node --test \\\n --test-timeout=60000 \\\n --test-force-exit x",
		}),
		["continued"],
	);
});

test("escaped > / < before | or & are literals, so the separator still splits (review r4733571447)", () => {
	const ok = "node --test --test-timeout=60000 --test-force-exit";
	for (const cmd of [`${ok} \\>| node --test x.test.mjs`, `${ok} \\<& node --test x.test.mjs`]) {
		assert.deepEqual(testScriptsMissingTimeout({ test: cmd }), ["test"], cmd);
	}
	// Unescaped forms remain redirections, not separators.
	assert.deepEqual(testScriptsMissingTimeout({ test: `${ok} >| /dev/null x.test.mjs` }), []);
	assert.deepEqual(testScriptsMissingTimeout({ test: `${ok} <&0 x.test.mjs` }), []);
});

test("NODE_OPTIONS splits on ASCII spaces only, like Node (review r4733584600)", () => {
	const cmd = "NODE_OPTIONS='--title=prefix\t--test-timeout=60000 --test-force-exit' node --test x.test.mjs";
	assert.deepEqual(testScriptsMissingTimeout({ test: cmd }), ["test"]);
});
