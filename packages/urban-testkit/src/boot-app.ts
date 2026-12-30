// `bootTestApp` — boot a whole Urban app in-process for e2e tests (issue #157, S2).
//
// It wires three test doubles into the runtime's dependency-injection seam and returns a
// harness with four surfaces (processes, SQLite, workers, HTTP/UI) plus a deterministic
// `settle`/`advanceTime` control over time:
//
//   • engine    → the WASM `EngineClient` (S1). In-memory, synchronous, no broker.
//   • host      → the real runtime host with only `serveHttp`/`now` overridden
//                 (`createTestHost`): routes mount in-process (no socket), and the app's
//                 clock reads a virtual clock.
//   • scheduler → a `ManualScheduler`: the cron-trigger and instance-tracking reconciler
//                 loops advance only when the test author calls `advanceTime`, never on
//                 wall-clock time.
//
// The whole point is determinism: no ports, no wall clock, no polling races — the exact
// class of flakiness that made "converging all day" reconcile bugs so hard to pin down.

import * as urbanRuntime from "@nanobpm/urban/runtime";
import { createUrbanApp, type UrbanApp } from "@nanobpm/urban/runtime";
import type { DataLayer, HttpResponse } from "@nanobpm/urban/runtime";
import { createHash, randomUUID } from "node:crypto";
import { constants as fsConstants, rmSync } from "node:fs";
import { copyFile, link, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { applyMigrations, openSqliteSource, resolveAppPath, resolveSqlitePath } from "@nanobpm/urban/runtime";
import type { AppManifest, HostContext } from "@nanobpm/urban/runtime";
import { createManualScheduler, type ManualScheduler } from "./manual-scheduler.ts";
import {
  type ApiDriver,
  type ApiOperation,
  type ApiResponse,
  collectOperations,
  createApiDriver,
  type DriverRouteRequest,
  parseOpenApi,
} from "./openapi-driver.ts";
import { createTestHost, type TestHost } from "./test-host.ts";
import { createWasmEngineClient, type WasmEngineClient } from "./wasm-engine.ts";
import { SurfaceCoverage } from "./coverage.ts";
import type { MockWorkerBuilder } from "./worker-mock.ts";

/** A route invocation against the in-process router (no socket is opened). */
export interface RouteRequest {
  method: string;
  /** Path portion of the URL, e.g. "/tasks" or "/hooks/order". */
  path: string;
  /** Query parameters, as a record or a prebuilt `URLSearchParams`. */
  query?: Record<string, string> | URLSearchParams;
  /** Request headers, as a record or a prebuilt `Headers`. */
  headers?: Record<string, string> | Headers;
  /** Raw request body text. */
  body?: string;
}

/** Drives the app's mounted routes in-process. */
export interface UiDriver {
  /** Invoke a mounted route directly and return its response. Throws if the app has not
   *  been started (no router mounted yet). */
  call(req: RouteRequest): Promise<HttpResponse>;
}

/** Options for {@link bootTestApp}. */
export interface BootTestAppOptions {
  /** Manifest filename relative to `root` (default "nano.app.json"). */
  manifestPath?: string;
  /** Environment overlaid on the real environment for the app under test. */
  env?: Record<string, string>;
  /** Capture the app's log output into {@link TestApp.logs} instead of the console. */
  captureLogs?: boolean;
  /** Seed the app's data layer after `start()` (before the first `settle`). Receives the
   *  provisioned {@link DataLayer}; may be async. */
  seed?: (db: DataLayer) => void | Promise<void>;
  /**
   * Enable the coverage-exhaustive gate (S4). When set, {@link TestApp.coverage} is a
   * {@link SurfaceCoverage} pre-declared with the app's surfaces derived from its manifest
   * + OpenAPI spec ("operations", "workers"), recording hits automatically as the test
   * drives the `api` operations and the engine runs jobs. Call
   * `app.coverage.assertFullCoverage()` at the end of a test to fail on any un-exercised
   * declared element. Off by default (zero overhead when unused).
   */
  coverage?: boolean;
  /**
   * Seed each SQLite data source from a per-process **migrated template** instead of replaying
   * every migration into a fresh database on each boot (issue #720). The template is built once
   * per distinct migration set (keyed by a hash of every `.sql` file's name and content, so editing
   * or adding a migration builds a new one) by running the runtime's own `applyMigrations` into a
   * scratch database, then copied to the source's file before the app starts. The runtime's
   * migration pass then finds every migration already recorded and applies nothing. A source whose
   * database file already exists is left untouched. Off by default.
   *
   * The key and the template are derived from ONE snapshot of the migration files (read once), so
   * a file edited mid-build can never leave a template that disagrees with its key. A template
   * carries only what is persisted in the database file, so a migration set containing a
   * connection-local statement (any `PRAGMA` other than `journal_mode`, `CREATE TEMP`/`TEMPORARY`,
   * or `ATTACH`/`DETACH`) is never templated: that source falls back to the runtime's normal replay
   * so the effect lands on the app's own connection.
   */
  migrationTemplate?: boolean;
}

/** The booted app harness returned by {@link bootTestApp}. */
export interface TestApp {
  /** The underlying runtime app (manifest, inspect, lifecycle). */
  readonly app: UrbanApp;
  /** The WASM engine backing the app — exposes `snapshot`, `now`, `advanceTime`. */
  readonly engine: WasmEngineClient;
  /** The provisioned data layer (seed/query the app's SQLite through this). */
  readonly db: DataLayer;
  /** Drive mounted HTTP routes in-process. */
  readonly ui: UiDriver;
  /**
   * Drive the app's OpenAPI operations by `operationId`, derived from the app's own spec (ADR 0059).
   * Undefined when the app declares no `api` binding — guard with `if (app.api)` for a generic
   * harness, or assert its presence in an app-specific e2e.
   */
  readonly api: ApiDriver | undefined;
  /**
   * Call a raw route (page action, hook, or any exact path) and get a response-parsed result — a
   * thin wrapper over {@link UiDriver.call}. Available whether or not the app has an `api` binding.
   */
  callRoute<T = unknown>(req: RouteRequest): Promise<ApiResponse<T>>;
  /** The virtual-clock scheduler driving the app's background loops. */
  readonly scheduler: ManualScheduler;
  /**
   * Register (or fetch) a job-worker mock for `taskType` (epic #296, S1). The returned
   * {@link MockWorkerBuilder} lets a test complete/fail/error a task type — optionally
   * conditionally via `when(...)` — instead of running the app's real worker handler, while
   * un-mocked types keep running real code. Opt-in and zero-cost when unused; call the
   * builder's `.reset()` (or `engine.clearWorkerMock(taskType)`) to restore real behaviour.
   * Delegates to {@link WasmEngineClient.mockWorker}.
   */
  mockWorker(taskType: string): MockWorkerBuilder;
  /**
   * The coverage-exhaustive gate (S4), present only when `bootTestApp` was called with
   * `{ coverage: true }`. Pre-declared with the app's "operations" (from its OpenAPI spec)
   * and "workers" (from its manifest) surfaces; hits are recorded automatically as the
   * test drives `api` operations and the engine runs jobs. Call
   * `coverage.assertFullCoverage()` to fail on any un-exercised declared element.
   */
  readonly coverage?: SurfaceCoverage;
  /** Captured log lines (empty unless `captureLogs` was set). */
  readonly logs: TestHost["logs"];
  /** Current virtual time (ms since epoch). */
  now(): number;
  /** The engine's parsed process snapshot. */
  snapshot(): Record<string, unknown>;
  /**
   * Drive the app to a quiescent fixpoint *at the current virtual time*: drain the engine's
   * workers and fire every scheduler timer already due, repeating until neither dispatches
   * more work. Does NOT advance the clock — time only moves via {@link advanceTime}, so a
   * self-rescheduling poll can never spin `settle` forever.
   */
  settle(): Promise<void>;
  /**
   * Advance the virtual clock by `ms`, moving the engine's timers and the scheduler's timers
   * in lockstep (engine BPMN timers first, then the due background-loop timers), then settle
   * to a fixpoint. This is the only way time moves — the explicit, deterministic replacement
   * for waiting on a 15s reconciler poll.
   */
  advanceTime(ms: number): Promise<void>;
  /** Tear down: stop the app (unsubscribe workers, close DB, close engine). */
  stop(): Promise<void>;
}

function toSearchParams(query: RouteRequest["query"]): URLSearchParams {
  if (query instanceof URLSearchParams) return query;
  return new URLSearchParams(query ?? {});
}

function toHeaders(headers: RouteRequest["headers"]): Headers {
  if (headers instanceof Headers) return headers;
  return new Headers(headers ?? {});
}

/** Per-process memo of built migration templates: migration-set hash → template database path.
 *  The promise is cached so concurrent boots of one app share a single build. */
const migrationTemplates = new Map<string, Promise<string>>();
/** Directories of successfully built templates, removed when the process exits so cached
 *  templates do not accumulate in the OS temp dir across test runs. */
const templateDirs = new Set<string>();
let templateCleanupRegistered = false;
function trackTemplateDir(dir: string): void {
  templateDirs.add(dir);
  if (templateCleanupRegistered) return;
  templateCleanupRegistered = true;
  process.once("exit", () => {
    for (const d of templateDirs) rmSync(d, { recursive: true, force: true });
  });
}

/** Copy a migrated template database into every SQLite source of `manifest` whose file does not
 *  exist yet (see {@link BootTestAppOptions.migrationTemplate}). */
async function seedFromMigrationTemplates(root: string, manifest: AppManifest, host: HostContext): Promise<void> {
  for (const src of Object.values(manifest.data?.sources ?? {})) {
    if (src.driver !== "sqlite" || !src.migrations || !src.url) continue;
    // The host is anchored at `root` (its cwd), so — exactly like the runtime, which runs with
    // root "." — app paths are resolved against "." for host calls and against `root` for the
    // direct filesystem copy.
    const target = resolveSqlitePath(".", src.url);
    if (await host.exists(target)) continue;
    const dir = resolveAppPath(".", src.migrations);
    if (!(await host.exists(dir))) continue;
    const snapshot = await snapshotMigrations(host, dir);
    // A template cannot carry connection-local effects: let the runtime replay this source.
    if (snapshot.some((m) => hasConnectionLocalEffect(m.sql))) continue;
    const hash = createHash("sha256");
    for (const m of snapshot) hash.update(`${m.name}\0${m.sql}\0`);
    const key = hash.digest("hex");
    let template = migrationTemplates.get(key);
    if (template === undefined) {
      template = buildMigrationTemplate(host, snapshot);
      migrationTemplates.set(key, template);
      // A failed build must not poison later boots: forget it so the next boot retries (and
      // surfaces the migration error itself).
      template.catch(() => migrationTemplates.delete(key));
    }
    await publishCopyExclusive(await template, resolve(root, target));
  }
}

/** Copy `src` to `dest` so `dest` only ever appears fully written, and never replaces an existing
 *  file: copy to a private sibling temp file, then publish it with an atomic, exclusive `link`.
 *  An existing `dest` (a concurrent boot won the race) means "skip". Exported for tests. */
export async function publishCopyExclusive(src: string, dest: string): Promise<void> {
  const tmp = `${dest}.${process.pid}.${randomUUID()}.tmp`;
  try {
    await copyFile(src, tmp, fsConstants.COPYFILE_EXCL);
    try {
      await link(tmp, dest);
    } catch (err) {
      if (!(err instanceof Error && Reflect.get(err, "code") === "EEXIST")) throw err;
    }
  } finally {
    await rm(tmp, { force: true });
  }
}

/** One migration file captured by {@link snapshotMigrations}. */
export interface MigrationFile {
  readonly name: string;
  readonly sql: string;
}

/** Read every `.sql` migration in `dir` once, in apply order. Both the template key and the
 *  template itself are derived from this single read, so they cannot disagree. */
async function snapshotMigrations(host: HostContext, dir: string): Promise<MigrationFile[]> {
  const names = (await host.listDir(dir)).filter((f) => f.endsWith(".sql")).sort();
  const out: MigrationFile[] = [];
  for (const name of names) out.push({ name, sql: await host.readTextFile(resolveAppPath(dir, name)) });
  return out;
}

/** True when `sql` has an effect scoped to the connection that runs it rather than persisted in
 *  the database file (so a copied template would silently drop it). Errs on the side of `true`:
 *  a false positive only costs the replay the template would have saved. Exported for tests. */
export function hasConnectionLocalEffect(sql: string): boolean {
  // Comments are token separators in SQL (`CREATE /* c */ TEMP`, `PRAGMA/* c */x`), so match
  // against the text with every comment replaced by a space.
  sql = stripSqlComments(sql);
  return (
    /\bPRAGMA\s+(?!\s|journal_mode\b)/i.test(sql) ||
    /\bCREATE\s+(?:TEMP|TEMPORARY)\b/i.test(sql) ||
    /\b(?:ATTACH|DETACH)\b/i.test(sql)
  );
}

/** Replace every SQL comment (`-- …` to end of line, `/* … *\/`, unterminated to end of input)
 *  with a single space, leaving quoted text (`'…'`, `"…"`, `` `…` ``, `[…]`) untouched so comment
 *  markers inside literals are not mistaken for comments. */
function stripSqlComments(sql: string): string {
  let out = "";
  let i = 0;
  const closers: Record<string, string> = { "'": "'", '"': '"', "`": "`", "[": "]" };
  while (i < sql.length) {
    const ch = sql[i] ?? "";
    const close = closers[ch];
    if (close !== undefined) {
      const end = sql.indexOf(close, i + 1);
      const stop = end === -1 ? sql.length : end + 1;
      out += sql.slice(i, stop);
      i = stop;
    } else if (sql.startsWith("--", i)) {
      const end = sql.indexOf("\n", i);
      i = end === -1 ? sql.length : end;
      out += " ";
    } else if (sql.startsWith("/*", i)) {
      const end = sql.indexOf("*/", i + 2);
      i = end === -1 ? sql.length : end + 2;
      out += " ";
    } else {
      out += ch;
      i++;
    }
  }
  return out;
}

/** Apply the snapshotted `migrations` to a scratch database with the runtime's own
 *  `applyMigrations` (one source of truth for migration semantics) and return its path. The
 *  snapshot is written to a private migrations directory first, so the build never re-reads the
 *  app's files. Exported for tests. */
export async function buildMigrationTemplate(host: HostContext, migrations: readonly MigrationFile[]): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "urban-testkit-migrated-"));
  const path = join(dir, "template.db");
  const migrationsDir = join(dir, "migrations");
  try {
    // Open exactly as runtime provisioning does (WAL journalling) so migrations behave identically.
    await mkdir(migrationsDir);
    for (const m of migrations) await writeFile(join(migrationsDir, m.name), m.sql);
    const db = await openSqliteSource(host, dir, "template.db");
    try {
      // `migrationsDir` is absolute, so the root argument is unused.
      await applyMigrations(host, db, ".", migrationsDir);
    } finally {
      db.close();
    }
  } catch (err) {
    // A failed build is never cached, so remove its partial database now.
    await rm(dir, { recursive: true, force: true });
    throw err;
  }
  trackTemplateDir(dirname(path));
  return path;
}

/** Per-process memo of the operations enumerated from a spec text (issue #720): a suite boots the
 *  same app many times, and YAML-parsing a large spec on every boot was a large share of the boot.
 *  The enumerated operations are immutable, so cached arrays are frozen and shared safely. */
const OPERATIONS_CACHE_LIMIT = 32;
const operationsBySpec = new Map<string, readonly ApiOperation[]>();

/** Recursively freeze plain objects/arrays so cached metadata shared across boots (including
 *  nested arrays such as `pathParams`) cannot be mutated by one boot and observed by the next. */
function deepFreeze<T>(value: T): T {
  if (value !== null && typeof value === "object" && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const key of Reflect.ownKeys(value)) deepFreeze(Reflect.get(value, key));
  }
  return value;
}

/** The operations of the spec `text`, parsed at most once per process for a given text. */
export function operationsForSpec(text: string): readonly ApiOperation[] {
  const cached = operationsBySpec.get(text);
  if (cached !== undefined) return cached;
  const ops = deepFreeze(collectOperations(parseOpenApi(text)));
  if (operationsBySpec.size >= OPERATIONS_CACHE_LIMIT) {
    const oldest = operationsBySpec.keys().next();
    if (!oldest.done) operationsBySpec.delete(oldest.value);
  }
  operationsBySpec.set(text, ops);
  return ops;
}

/** The `api` spec path for a manifest — read through urban's own `readApiBinding` (defaults
 *  included, e.g. `api: { enabled: true }` → `openapi.yaml`) so the testkit can't drift from the
 *  runtime. Returns undefined when the app declares no api surface. */
function readApiSpecPath(manifest: unknown): string | undefined {
  // Feature-detect: the testkit's peer range still admits urban releases that predate
  // `readApiBinding`. A namespace lookup (not a named import) keeps the testkit importable
  // against those; they only understand the explicit `api.spec` form, so mirror exactly that.
  // Remove the fallback once the peer range requires a release that ships `readApiBinding`.
  const read: unknown = Reflect.get(urbanRuntime, "readApiBinding");
  if (typeof read === "function") {
    const binding: unknown = read(manifest);
    const spec = binding && typeof binding === "object" ? Reflect.get(binding, "spec") : undefined;
    return typeof spec === "string" ? spec : undefined;
  }
  if (!manifest || typeof manifest !== "object") return undefined;
  const api = Reflect.get(manifest, "api");
  if (!api || typeof api !== "object") return undefined;
  const spec = Reflect.get(api, "spec");
  return typeof spec === "string" && spec.trim().length > 0 ? spec.trim() : undefined;
}

/** Derive the declared worker job types from a manifest — the `taskType` of each `workers[]`
 *  entry (schema key `taskType`, mirroring urban's `workerJobType`). Read guardedly rather than
 *  via the typed `AppManifest` so the testkit stays decoupled from a specific schema version
 *  (self-contained by design). Empty/duplicate/blank types are
 *  dropped; order of first appearance is preserved. */
function deriveWorkerJobTypes(manifest: unknown): string[] {
  if (!manifest || typeof manifest !== "object") return [];
  const workers = Reflect.get(manifest, "workers");
  if (!Array.isArray(workers)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const w of workers) {
    if (!w || typeof w !== "object") continue;
    const taskType = Reflect.get(w, "taskType");
    if (typeof taskType !== "string") continue;
    const jobType = taskType.trim();
    if (jobType.length === 0 || seen.has(jobType)) continue;
    seen.add(jobType);
    out.push(jobType);
  }
  return out;
}

/** Wrap an {@link ApiDriver} so every `call(operationId, …)` records that operation as exercised
 *  on the "operations" surface before delegating (so an operation that returns an error status —
 *  or throws — still counts as driven). `callRoute` and the read-only introspection methods pass
 *  straight through: a raw route is not an enumerated operation, so it is deliberately not recorded
 *  here. Kept as a thin wrapper so the S3 driver has zero coverage coupling. */
function instrumentApiCoverage(driver: ApiDriver, coverage: SurfaceCoverage): ApiDriver {
  return {
    call: (operationId, callOpts) => {
      coverage.record("operations", operationId);
      return driver.call(operationId, callOpts);
    },
    callRoute: (req) => driver.callRoute(req),
    operationIds: () => driver.operationIds(),
    operation: (operationId) => driver.operation(operationId),
  };
}

/** Join an app root and a spec path the way the runtime's `resolveAppPath` (+ `isAbsolutePath`) does:
 *  an absolute `spec` — POSIX root (`/`), a drive-letter root (`C:\` / `C:/`), or a Windows UNC/
 *  drive-root backslash (`\`) — is returned as-is; otherwise it joins onto `root` using `root`'s own
 *  separator (backslash if `root` contains one, else `/`), rewriting both segments to that separator
 *  so the result is never mixed (e.g. no `C:\app/openapi.yaml`). Kept in lockstep with the runtime's
 *  canonical resolver so spec loading behaves identically cross-platform (no gen/runtime drift). */
export function resolveSpecPath(root: string, spec: string): string {
  if (/^(\/|\\|[A-Za-z]:[/\\])/.test(spec)) return spec;
  const sep = root.includes("\\") ? "\\" : "/";
  const norm = (s: string): string => (sep === "\\" ? s.replace(/\//g, "\\") : s.replace(/\\/g, "/"));
  const base = norm(root).replace(/[/\\]+$/, "");
  return `${base}${sep}${norm(spec)}`;
}

/**
 * Boot the Urban app rooted at `root` in-process, against the WASM engine and a virtual
 * clock. `root` must contain the app's manifest and its referenced files (processes,
 * workers, migrations) on disk — typically a temporary fixture directory.
 */
export async function bootTestApp(root: string, opts: BootTestAppOptions = {}): Promise<TestApp> {
  const engine = await createWasmEngineClient();
  // Coverage (S4): when enabled, start capturing exercised job types the moment the engine
  // exists — before the app registers workers — so no dispatch is missed; these hits are
  // replayed into the SurfaceCoverage once the manifest is known (below). When coverage is off
  // no observer is attached and no recorder is built — the empty `jobHits` set stays unused.
  const coverageEnabled = opts.coverage === true;
  const jobHits = new Set<string>();
  // The live coverage job observer's unsubscribe, cleared on `stop()` so we neither retain the
  // recording closure past teardown nor record a stray dispatch during shutdown. Single-slot:
  // the boot-time capture below is superseded by the coverage observer once the manifest is known,
  // and this tracks whichever is currently attached.
  let unobserveJobs: (() => void) | undefined;
  if (coverageEnabled) unobserveJobs = engine.observeJobs((jobType) => jobHits.add(jobType));
  // Anchor the virtual clock at the engine's clock so DataLayer timestamps and the
  // engine's own timeline share an origin; `advanceTime` keeps them in lockstep thereafter.
  // Thread the engine's shutdown signal into the scheduler so a worker handler parked on
  // `app.wait()` (a virtual timer no `advanceTime` will fire during teardown) is cancelled when
  // `engine.close()` runs — otherwise its promise never settles and `close()`/`stop()` hangs
  // (the virtual-timer sibling of the issue #446 real-time use-after-free).
  const scheduler = createManualScheduler(engine.now, engine.shutdownSignal);
  const testHost = createTestHost({
    cwd: root,
    now: () => scheduler.now(),
    env: opts.env,
    captureLogs: opts.captureLogs,
  });

  const app = await createUrbanApp({
    host: testHost.host,
    engine,
    // The host is anchored at `root`, so the app's own root is the host's cwd.
    root: ".",
    manifestPath: opts.manifestPath,
    port: 0,
    scheduler,
  }).catch(async (err: unknown) => {
    // The engine is live before the app is built; if construction throws (e.g. a bad
    // manifest) close it so a failed boot doesn't leak the WASM instance across tests.
    await engine.close();
    throw err;
  });
  if (opts.migrationTemplate === true) {
    await seedFromMigrationTemplates(root, app.manifest, testHost.host).catch(async (err: unknown) => {
      await engine.close();
      throw err;
    });
  }
  // Mount every worker, then drain ONCE (issue #720): a drain per registration would cost
  // ~N²/2 `activateJobs` calls for N workers on an engine that has no jobs yet.
  // The owed drain runs inside `deferDrains`, AFTER `app.start()` resolved: if it rejects the app
  // is already running, so stop it (which closes the engine) before rethrowing.
  let started = false;
  await engine
    .deferDrains(async () => {
      await app.start();
      started = true;
    })
    .catch(async (err: unknown) => {
      if (started) await app.stop().catch(() => {});
      throw err;
    });

  // Past this point the app is running (workers subscribed, engine live, router captured),
  // so any failure must stop it before rethrowing or it leaks across tests. `app.stop()`
  // closes the engine too, so no separate engine.close() is needed here.
  try {
    const db = app.data;
    if (!db) throw new Error("bootTestApp: data layer not mounted (is a data source configured?)");

    if (opts.seed) await opts.seed(db);

    const ui: UiDriver = {
      call: async (req) => {
        const handler = testHost.handler();
        if (!handler) throw new Error("bootTestApp: no router mounted (did start() run?)");
        const body = req.body ?? "";
        return handler({
          method: req.method,
          path: req.path,
          query: toSearchParams(req.query),
          headers: toHeaders(req.headers),
          text: () => Promise.resolve(body),
        });
      },
    };

    // A route caller in the shape the OpenAPI driver expects (its `DriverRouteRequest` matches
    // `RouteRequest`), so `api` and `callRoute` reuse the single in-process `ui.call` primitive.
    const uiCall = (req: DriverRouteRequest): Promise<HttpResponse> => ui.call(req);

    // Build the OpenAPI driver from the app's OWN spec (ADR 0059's single HTTP surface). Reading the
    // spec through the same host the runtime used guarantees the driver enumerates exactly the
    // operations the app mounted — no second source of truth (AGENTS.md "Derivation Over Duplication").
    // With no `api` binding the driver still backs `callRoute` (which needs no operations), but
    // `api` itself is left undefined so a generic harness can detect the absence of an API surface.
    let operations: readonly ApiOperation[] = [];
    const specPath = readApiSpecPath(app.manifest);
    if (specPath) {
      const text = await testHost.host.readTextFile(resolveSpecPath(app.root, specPath));
      operations = operationsForSpec(text);
    }
    const driver = createApiDriver(operations, uiCall);

    // Coverage (S4): declare the app's surfaces from its own manifest + spec (single source),
    // replay job hits captured during boot, and record every future job dispatch. The `operations`
    // surface is declared only when the app actually binds an OpenAPI spec — mirroring how `api`
    // itself is left undefined for a spec-less app — so the gate never claims (and never silently
    // passes) an operations surface the app doesn't have. When present, the exposed `api` driver is
    // wrapped so each `api.call(operationId)` marks that operation exercised.
    let coverage: SurfaceCoverage | undefined;
    let apiDriver: ApiDriver = driver;
    if (coverageEnabled) {
      const declared: Record<string, Iterable<string>> = {
        workers: deriveWorkerJobTypes(app.manifest),
      };
      if (specPath) declared.operations = operations.map((op) => op.operationId);
      const cov = new SurfaceCoverage(declared);
      for (const jobType of jobHits) cov.record("workers", jobType);
      unobserveJobs = engine.observeJobs((jobType, mocked) => cov.record("workers", jobType, mocked));
      if (specPath) apiDriver = instrumentApiCoverage(driver, cov);
      coverage = cov;
    }
    const api: ApiDriver | undefined = specPath ? apiDriver : undefined;
    const callRoute = <T,>(req: RouteRequest): Promise<ApiResponse<T>> => driver.callRoute<T>(req);

    const settle = async (): Promise<void> => {
      // Fixpoint at the current instant: drain engine work, then fire any due background timer;
      // a fired timer can enqueue fresh engine work, so loop until nothing fires.
      for (;;) {
        await engine.drain();
        const fired = await scheduler.fireDue();
        if (fired === 0) break;
      }
    };

    const advanceTime = async (ms: number): Promise<void> => {
      // Engine timers first (a BPMN boundary timer may terminate an instance), then the
      // background-loop timers (so the reconciler poll observes that terminal state), then a
      // final settle to absorb any follow-on work.
      await engine.advanceTime(ms);
      await scheduler.advance(ms);
      await settle();
    };

    return {
      app,
      engine,
      db,
      ui,
      api,
      callRoute,
      scheduler,
      logs: testHost.logs,
      now: () => scheduler.now(),
      mockWorker: (taskType: string) => engine.mockWorker(taskType),
      snapshot: () => engine.snapshot(),
      settle,
      advanceTime,
      coverage,
      stop: () => {
        // Detach the coverage job observer before closing so no dispatch during shutdown is
        // recorded and the recording closure isn't retained past teardown. `app.stop()` closes
        // the engine too, so this is belt-and-braces, but keeps the observer's lifetime bounded.
        unobserveJobs?.();
        unobserveJobs = undefined;
        return app.stop();
      },
    };
  } catch (err) {
    // Roll back a partially-booted app so a failed seed (or a missing data layer) can't leave
    // the engine/workers/router alive across tests. `app.stop()` closes the engine too.
    unobserveJobs?.();
    await app.stop();
    throw err;
  }
}
