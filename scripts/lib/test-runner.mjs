// Shared test runner core (see scripts/run-tests.mjs and nano-ide#730).
//
// Every workspace's `test` script goes through ONE runner so the test
// concurrency cap, the per-file timeout and the build-order guard have a single
// implementation. Node rejects `--test-concurrency` in NODE_OPTIONS, so a host
// cannot cap parallelism from outside: the cap must live here.

import { spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { existsSync, linkSync, mkdirSync, readdirSync, readFileSync, rmdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { availableParallelism } from "node:os";
import { join, relative, sep } from "node:path";
import { topologicalBuildOrder } from "./build-order.mjs";

/** Default per-test timeout handed to `node --test --test-timeout`. */
export const DEFAULT_TEST_TIMEOUT_MS = 60_000;
/** Default per-FILE wall-clock budget before the runner kills a hung file. */
export const DEFAULT_FILE_TIMEOUT_MS = 300_000;

/**
 * Parse a positive integer env value, falling back to `fallback` when unset.
 * A set-but-invalid value is an error, never silently ignored.
 *
 * @param {string | undefined} raw
 * @param {number} fallback
 * @param {string} name
 */
export function positiveIntEnv(raw, fallback, name) {
	if (raw === undefined || raw.trim() === "") return fallback;
	const n = Number(raw);
	if (!Number.isInteger(n) || n < 1) {
		throw new Error(`${name} must be a positive integer, got ${JSON.stringify(raw)}`);
	}
	return n;
}

/**
 * The number of test files run at once: `TEST_CONCURRENCY`, else half the
 * cores (at least 1), so a shared host keeps headroom for other work.
 *
 * @param {Record<string, string | undefined>} env
 * @param {number} [cores]
 */
export function resolveConcurrency(env, cores = availableParallelism()) {
	return positiveIntEnv(
		env.TEST_CONCURRENCY,
		Math.max(1, Math.floor(cores / 2)),
		"TEST_CONCURRENCY",
	);
}

/**
 * Translate a test glob (`*` within a segment, `**` across segments) into an
 * anchored RegExp over `/`-separated relative paths.
 *
 * @param {string} glob
 */
export function globToRegExp(glob) {
	let re = "";
	for (let i = 0; i < glob.length; i++) {
		const c = glob[i];
		if (c === "*" && glob[i + 1] === "*") {
			i++;
			if (glob[i + 1] === "/") {
				i++;
				re += "(?:.*/)?";
			} else {
				re += ".*";
			}
		} else if (c === "*") {
			re += "[^/]*";
		} else if (c === "?") {
			re += "[^/]";
		} else {
			re += c.replace(/[.+^${}()|[\]\\]/g, "\\$&");
		}
	}
	return new RegExp(`^${re}$`);
}

/** Node's own default when `node --test` is given no pattern. */
export const DEFAULT_TEST_GLOBS = ["js", "mjs", "cjs", "ts", "mts", "cts"].map(
	(ext) => `**/*.test.${ext}`,
);

const SKIP_DIRS = new Set(["node_modules", "dist", ".git"]);

/**
 * List every file under `root` matching any of `globs`, sorted, as
 * `/`-separated paths relative to `root`.
 *
 * @param {string} root
 * @param {string[]} globs
 */
export function findTestFiles(root, globs) {
	const patterns = (globs.length > 0 ? globs : DEFAULT_TEST_GLOBS).map(globToRegExp);
	/** @type {string[]} */
	const out = [];
	/** @param {string} dir */
	const walk = (dir) => {
		for (const entry of readdirSync(dir, { withFileTypes: true })) {
			if (entry.isDirectory()) {
				if (!SKIP_DIRS.has(entry.name)) walk(join(dir, entry.name));
			} else if (entry.isFile()) {
				const rel = relative(root, join(dir, entry.name)).split(sep).join("/");
				if (patterns.some((p) => p.test(rel))) out.push(rel);
			}
		}
	};
	walk(root);
	return out.sort();
}

/**
 * The argv for running one test file under `node --test`.
 *
 * @param {string} file
 * @param {number} testTimeoutMs
 */
export function nodeTestArgs(file, testTimeoutMs) {
	const ts = /\.[mc]?ts$/.test(file);
	return [
		"--test",
		`--test-timeout=${testTimeoutMs}`,
		"--test-force-exit",
		// Pin the reporter: with stdout piped Node 22 defaults to TAP, whose
		// summary lines the runner's aggregate counts would not parse.
		"--test-reporter=spec",
		...(ts ? ["--experimental-strip-types"] : []),
		file,
	];
}

/**
 * Run `tasks` with at most `limit` in flight. Results keep input order.
 *
 * @template T, R
 * @param {T[]} tasks
 * @param {number} limit
 * @param {(task: T) => Promise<R>} run
 * @param {() => boolean} [shouldStop] checked before dispatching each task
 * @returns {Promise<R[]>}
 */
export async function runPool(tasks, limit, run, shouldStop = () => false) {
	/** @type {R[]} */
	const results = new Array(tasks.length);
	let next = 0;
	const worker = async () => {
		while (next < tasks.length && !shouldStop()) {
			const i = next++;
			results[i] = await run(tasks[i]);
		}
	};
	await Promise.all(Array.from({ length: Math.min(limit, tasks.length) }, worker));
	return results;
}

/**
 * @typedef {{ file: string, code: number | null, timedOut: boolean, ms: number, output: string }} FileResult
 */

/** Process-group leaders of the test files currently running. */
const activeGroups = new Set();

/**
 * Kill a child's whole process group (it was spawned detached), falling back
 * to the child alone.
 *
 * @param {import("node:child_process").ChildProcess} child
 * @param {NodeJS.Signals} signal
 */
function killGroup(child, signal) {
	try {
		if (child.pid !== undefined) process.kill(-child.pid, signal);
	} catch {
		child.kill(signal);
	}
}

/**
 * Kill every active test file's process group. Test files run detached (so a
 * timeout can kill their whole tree), which also means a terminal Ctrl-C does
 * not reach them: the runner must forward cancellation itself.
 *
 * @param {NodeJS.Signals} [signal]
 */
export function killActiveTestGroups(signal = "SIGKILL") {
	for (const child of activeGroups) killGroup(child, signal);
}

/**
 * Run one test file in its own process group, killing the whole group if it
 * outlives `fileTimeoutMs`.
 *
 * @param {{ cwd: string, file: string, testTimeoutMs: number, fileTimeoutMs: number, env?: NodeJS.ProcessEnv }} opts
 * @returns {Promise<FileResult>}
 */
export function runTestFile({ cwd, file, testTimeoutMs, fileTimeoutMs, env }) {
	const started = performance.now();
	// A runner launched from inside `node --test` inherits NODE_TEST_CONTEXT,
	// which would make each child report to a parent that is not listening.
	const { NODE_TEST_CONTEXT: _ignored, ...childEnv } = env ?? process.env;
	return new Promise((resolve) => {
		const child = spawn(process.execPath, nodeTestArgs(file, testTimeoutMs), {
			cwd,
			env: childEnv,
			detached: true,
			stdio: ["ignore", "pipe", "pipe"],
		});
		activeGroups.add(child);
		let output = "";
		child.stdout.on("data", (d) => {
			output += d;
		});
		child.stderr.on("data", (d) => {
			output += d;
		});
		let timedOut = false;
		const timer = setTimeout(() => {
			timedOut = true;
			killGroup(child, "SIGKILL");
		}, fileTimeoutMs);
		let settled = false;
		/** @param {number | null} code */
		const finish = (code) => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			activeGroups.delete(child);
			resolve({ file, code, timedOut, ms: performance.now() - started, output });
		};
		// A spawn failure (bad cwd, EAGAIN/ENOMEM) emits 'error' rather than
		// 'close'; report it as a failed file instead of crashing the runner.
		child.on("error", (err) => {
			output += `\nrun-tests: failed to run ${file}: ${err.message}\n`;
			finish(1);
		});
		child.on("close", (code) => finish(code));
	});
}

/**
 * @typedef {{ name: string, dir: string, hasBuild: boolean, deps: string[], output: string | undefined }} Workspace
 */

/**
 * Read every workspace package under `<repoRoot>/packages`.
 *
 * @param {string} repoRoot
 * @returns {Workspace[]}
 */
export function readWorkspaces(repoRoot) {
	const packagesDir = join(repoRoot, "packages");
	/** @type {Workspace[]} */
	const out = [];
	for (const entry of readdirSync(packagesDir, { withFileTypes: true })) {
		if (!entry.isDirectory()) continue;
		const dir = join(packagesDir, entry.name);
		let pkg;
		try {
			pkg = JSON.parse(readFileSync(join(dir, "package.json"), "utf8"));
		} catch {
			continue;
		}
		if (!pkg.name) continue;
		out.push({
			name: pkg.name,
			dir,
			hasBuild: Boolean(pkg.scripts?.build),
			deps: Object.keys({ ...pkg.dependencies, ...pkg.devDependencies, ...pkg.peerDependencies }),
			output: buildOutput(pkg),
		});
	}
	return out;
}

/**
 * The file a package's build emits for its main entry point.
 *
 * @param {{ main?: string, exports?: unknown }} pkg
 */
export function buildOutput(pkg) {
	if (typeof pkg.main === "string") return pkg.main;
	const dot =
		pkg.exports && typeof pkg.exports === "object" && "." in pkg.exports
			? pkg.exports["."]
			: pkg.exports;
	if (typeof dot === "string") return dot;
	if (dot && typeof dot === "object") {
		const target = dot.import ?? dot.default;
		if (typeof target === "string") return target;
	}
	return undefined;
}

/**
 * The workspaces `name`'s tests need built — itself and every transitive
 * intra-repo dependency that has a build script — in build order.
 *
 * @param {string} name
 * @param {Workspace[]} workspaces
 */
export function buildClosure(name, workspaces) {
	const byName = new Map(workspaces.map((w) => [w.name, w]));
	const seen = new Set();
	/** @param {string} n */
	const visit = (n) => {
		if (seen.has(n) || !byName.has(n)) return;
		seen.add(n);
		for (const d of byName.get(n)?.deps ?? []) visit(d);
	};
	visit(name);
	const closure = workspaces.filter((w) => seen.has(w.name));
	return topologicalBuildOrder(closure).map((n) => byName.get(n)).filter((w) => w !== undefined);
}

/**
 * Newest mtime of the non-test inputs a build reads (`src/`, `scripts/` —
 * e.g. code generators a build script runs — package.json, tsconfig*.json).
 * Directory mtimes count too: deleting or renaming a file updates its parent
 * directory's mtime, so a removed source invalidates the build.
 *
 * @param {string} dir
 */
function newestSourceMtime(dir) {
	let newest = 0;
	/** @param {string} p */
	const note = (p) => {
		newest = Math.max(newest, statSync(p).mtimeMs);
	};
	for (const f of readdirSync(dir)) {
		if (f === "package.json" || /^tsconfig.*\.json$/.test(f)) note(join(dir, f));
	}
	/** @param {string} d */
	const walk = (d) => {
		note(d);
		for (const entry of readdirSync(d, { withFileTypes: true })) {
			const p = join(d, entry.name);
			if (entry.isDirectory()) walk(p);
			else if (entry.isFile() && !/\.test\.[mc]?[jt]s$/.test(entry.name)) note(p);
		}
	};
	for (const sub of ["src", "scripts"]) {
		if (existsSync(join(dir, sub))) walk(join(dir, sub));
	}
	return newest;
}

/**
 * True when a workspace's build output exists and is newer than its sources.
 *
 * @param {Workspace} ws
 */
export function isBuildFresh(ws) {
	if (!ws.hasBuild || !ws.output) return true;
	const out = join(ws.dir, ws.output);
	if (!existsSync(out)) return false;
	const outMtime = statSync(out).mtimeMs;
	// A failed build may still have emitted output (tsc without noEmitOnError),
	// so output timestamps never prove success. Every build entry point records
	// its outcome via `recordedBuild`; only a recorded success clears the marker.
	if (existsSync(buildFailedMarker(ws))) return false;
	// Strictly newer: on a coarse-mtime filesystem a source edited in the same
	// tick as the output was written must count as stale (rebuilding is cheap,
	// trusting stale output is not).
	return outMtime > newestSourceMtime(ws.dir);
}

/**
 * True when any of the test files (relative to `dir`) imports the package's own
 * build output — a `…/dist/…` path or the package's own name — so the package
 * itself must be built before its tests run. Packages whose tests import only
 * their sources skip the self-build, keeping the edit/test loop cheap.
 *
 * @param {string} dir
 * @param {string} name
 * @param {string[]} files
 */
export function testsNeedOwnBuild(dir, name, files) {
	const escaped = name.replace(/[.*+?^$()|[\]{}\\/]/g, "\\$&");
	const own = new RegExp(`["'\`](?:[^"'\`]*/)?dist/|["']${escaped}(?:/[^"']*)?["']`);
	return files.some((f) => own.test(readFileSync(join(dir, f), "utf8")));
}

/**
 * The workspaces that must be built before `self`'s tests run, in build order:
 * its transitive intra-repo dependencies, plus itself when its tests import its
 * own build output.
 *
 * @param {Workspace} self
 * @param {Workspace[]} workspaces
 * @param {boolean} includeSelf
 */
export function requiredBuilds(self, workspaces, includeSelf) {
	return buildClosure(self.name, workspaces).filter((w) => includeSelf || w.name !== self.name);
}

/**
 * Marker recording that the runner's last build of `ws` failed. It lives under
 * the package's (gitignored) node_modules cache, never next to the output.
 *
 * @param {Workspace} ws
 */
export function buildFailedMarker(ws) {
	return join(ws.dir, "node_modules", ".cache", "run-tests", "build-failed");
}

/**
 * Run `build(ws)` and record its outcome: the failed-build marker is written
 * before the build and cleared only on success, so a failed or interrupted
 * build leaves it in place. Every build entry point — the
 * runner and the root `npm run build` — goes through this, so success is
 * recorded explicitly rather than inferred from output timestamps.
 *
 * @param {Workspace} ws
 * @param {(ws: Workspace) => void} build
 * @param {(ws: Workspace) => boolean} [isFresh] re-checked under the lock; skip the build when true
 */
export function recordedBuild(ws, build, isFresh) {
	const marker = buildFailedMarker(ws);
	mkdirSync(join(marker, ".."), { recursive: true });
	// Serialise builds of one workspace across processes: two concurrent test
	// commands must not interleave marker writes (A's success clearing B's
	// pessimistic marker while B is still emitting output that then fails).
	const release = acquireBuildLock(ws);
	try {
		// Another process may have built it while we waited for the lock.
		if (isFresh?.(ws)) return;
		// Pessimistic: the marker is written before the build starts and removed
		// only after it succeeds, so an interrupted build (SIGKILL, Ctrl-C, CI
		// cancel) that emitted partial output is never trusted as fresh.
		writeFileSync(marker, `${new Date().toISOString()}\n`);
		build(ws);
		rmSync(marker, { force: true });
	} finally {
		release();
	}
}

/**
 * Per-workspace build lock file, beside the marker. Its content is the
 * holder's token (`<pid>:<nonce>`); it is created atomically *with* that
 * content (hard-link of a fully written temp file), so it is never ownerless.
 *
 * @param {Workspace} ws
 */
export function buildLockDir(ws) {
	return join(ws.dir, "node_modules", ".cache", "run-tests", "build.lock");
}

/** @param {number} pid */
function pidAlive(pid) {
	try {
		process.kill(pid, 0);
		return true;
	} catch (err) {
		return err instanceof Error && "code" in err && err.code === "EPERM";
	}
}

/** @param {unknown} err @param {string} code */
function isCode(err, code) {
	return err instanceof Error && "code" in err && err.code === code;
}

/** @param {string} path @returns {string | undefined} */
function readToken(path) {
	try {
		return readFileSync(path, "utf8");
	} catch (err) {
		if (isCode(err, "ENOENT")) return undefined;
		throw err;
	}
}

/**
 * Whether a lock token names a live holder. A malformed token (corrupt or
 * legacy lock) has no live owner and is breakable.
 *
 * @param {string} token
 */
function tokenAlive(token) {
	const m = /^(\d+):[0-9a-f]+$/.exec(token);
	return m !== null && pidAlive(Number(m[1]));
}

/**
 * Break the build lock iff it still holds the stale `token`. Competing
 * recoverers of the same token are serialised by an exclusive per-token
 * breaker (`mkdir`), and the lock can only leave state `token` through that
 * breaker, so a recoverer can never delete a lock a different owner acquired.
 *
 * @param {Workspace} ws
 * @param {string} token the stale content observed in the lock
 * @returns {boolean} whether this call removed the lock
 */
export function breakStaleLock(ws, token) {
	const lock = buildLockDir(ws);
	const breaker = `${lock}.break-${createHash("sha256").update(token).digest("hex").slice(0, 16)}`;
	try {
		mkdirSync(breaker);
	} catch (err) {
		if (!isCode(err, "EEXIST")) throw err;
		// Another recoverer owns this token. Its critical section is two fs ops,
		// so a breaker older than that is abandoned (recoverer died): clear it.
		try {
			if (Date.now() - statSync(breaker).mtimeMs > 10_000) rmSync(breaker, { recursive: true, force: true });
		} catch {
			// Removed concurrently: nothing to clear.
		}
		return false;
	}
	try {
		if (readToken(lock) !== token) return false;
		rmSync(lock, { force: true });
		return true;
	} finally {
		rmSync(breaker, { recursive: true, force: true });
	}
}

/**
 * Remove a legacy lock *directory* without ever touching a file lock that a
 * competing process put in its place: entries are removed by path *inside*
 * the directory (a no-op once `lock` is a file), and the final `rmdirSync`
 * refuses a non-directory (ENOTDIR) atomically.
 *
 * @param {string} lock
 */
export function removeLegacyLockDir(lock) {
	let entries;
	try {
		entries = readdirSync(lock);
	} catch (err) {
		if (isCode(err, "ENOENT") || isCode(err, "ENOTDIR")) return;
		throw err;
	}
	for (const e of entries) {
		try {
			rmSync(join(lock, e), { recursive: true, force: true });
		} catch (err) {
			if (!isCode(err, "ENOTDIR")) throw err;
		}
	}
	try {
		rmdirSync(lock);
	} catch (err) {
		if (!["ENOENT", "ENOTDIR", "ENOTEMPTY", "EEXIST"].some((c) => isCode(err, c))) throw err;
	}
}

/**
 * Acquire the workspace build lock, blocking (synchronously) while a live
 * process holds it. A lock left by a dead (or unidentifiable) owner is broken.
 *
 * @param {Workspace} ws
 * @returns {() => void} release (removes the lock only while it is still ours)
 */
export function acquireBuildLock(ws) {
	const lock = buildLockDir(ws);
	const token = `${process.pid}:${randomBytes(8).toString("hex")}`;
	const tmp = `${lock}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
	const sleeper = new Int32Array(new SharedArrayBuffer(4));
	writeFileSync(tmp, token);
	try {
		for (;;) {
			try {
				linkSync(tmp, lock);
				return () => {
					if (readToken(lock) === token) rmSync(lock, { force: true });
				};
			} catch (err) {
				if (!isCode(err, "EEXIST")) throw err;
			}
			let held;
			try {
				held = readToken(lock);
			} catch (err) {
				// A pre-existing lock *directory* (older runner layout) is ownerless.
				if (!isCode(err, "EISDIR")) throw err;
				removeLegacyLockDir(lock);
				continue;
			}
			if (held === undefined) continue; // released meanwhile
			if (!tokenAlive(held) && breakStaleLock(ws, held)) continue;
			Atomics.wait(sleeper, 0, 0, 50);
		}
	} finally {
		rmSync(tmp, { force: true });
	}
}

/**
 * Build `workspaces` in dependency order through `recordedBuild` (the root
 * `npm run build`). Stops at the first failure, which is rethrown.
 *
 * @param {Workspace[]} workspaces
 * @param {(ws: Workspace) => void} build
 * @param {(msg: string) => void} [log]
 */
export function buildWorkspaces(workspaces, build, log = () => {}) {
	const byName = new Map(workspaces.map((w) => [w.name, w]));
	const order = topologicalBuildOrder(workspaces);
	log(`Building ${order.length} workspace(s) in dependency order:`);
	for (const name of order) log(`  - ${name}`);
	for (const name of order) {
		const w = byName.get(name);
		if (w) recordedBuild(w, build);
	}
}

/**
 * Build every stale workspace `self`'s tests need, in build order. A failed
 * build leaves a marker so its (possibly emitted) output is never trusted as
 * fresh; a successful one clears it. With `env.TEST_BUILD === "0"` nothing is
 * built and a stale set is an error.
 *
 * @param {{
 *   self: Workspace,
 *   workspaces: Workspace[],
 *   includeSelf: boolean,
 *   env: Record<string, string | undefined>,
 *   build: (ws: Workspace) => void,
 *   log?: (msg: string) => void,
 * }} opts
 * @returns {{ ok: true, built: string[] } | { ok: false, message: string }}
 */
export function ensureBuilds({ self, workspaces, includeSelf, env, build, log = () => {} }) {
	const stale = requiredBuilds(self, workspaces, includeSelf).filter((w) => !isBuildFresh(w));
	if (stale.length === 0) return { ok: true, built: [] };
	const names = stale.map((w) => w.name).join(", ");
	if (env.TEST_BUILD === "0") {
		return {
			ok: false,
			message: `${self.name}'s tests need built workspace outputs that are missing or stale (${names}).\nRun \`npm run build\` first.`,
		};
	}
	log(`building ${names} (output missing, older than sources, or last build failed)`);
	/** @type {string[]} */
	const built = [];
	for (const w of stale) {
		try {
			recordedBuild(w, build, isBuildFresh);
		} catch {
			return { ok: false, message: `building ${w.name} failed; fix the build (\`npm run build\`) before testing.` };
		}
		built.push(w.name);
	}
	return { ok: true, built };
}
