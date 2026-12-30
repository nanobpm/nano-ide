import { test } from "node:test";
import { createLogger } from "../logger.ts";
import assert from "node:assert/strict";
import type { AppApi, RuntimeContext } from "../context.ts";
import type { AsyncStore, EngineClient, EngineJob, HostContext, JobHandler, WorkerSubscription } from "../host.ts";
import type { AppManifest } from "../manifest.ts";
import { DataLayer, type ProvisionedSource } from "./datasource.ts";
import { mountWorkers, sdkDecisionEvaluator, WorkerSettlementError, type AppJobHandler } from "./workers.ts";
import { fakeScheduler } from "./scheduler.test-utils.ts";
import type { SchedulerDeps } from "./scheduler.ts";
import { makeGateway } from "./gateway.ts";
import { LineageStore } from "./lineage-store.ts";
import {
  __resetExecStoreForTests,
  currentJobContext,
  installExecStore,
  type JobExecContext,
} from "../execContext.ts";
import { createNodeHost } from "../../adapters/node.ts";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

/** A tiny engine that records registrations and can deliver a job to a handler. */
class MiniEngine implements EngineClient {
  workers = new Map<string, JobHandler>();
  /** The options each `registerWorker` call carried, keyed by job type. */
  workerOptions = new Map<
    string,
    { workerName?: string; maxParallelJobs?: number; timeoutMs?: number; fetchVariables?: string[] } | undefined
  >();
  async deployResources(): Promise<{ deployed: number }> { return { deployed: 0 }; }
  async createInstance(): Promise<{ processInstanceKey: string }> { return { processInstanceKey: "pi" }; }
  async cancelInstance(): Promise<void> {}
  async publishMessage(): Promise<void> {}
  async searchUserTasks(): Promise<[]> { return []; }
  async openUserTasks(): Promise<[]> { return []; }
  async getForm(): Promise<null> { return null; }
  async completeUserTask(): Promise<void> {}
  async searchProcessInstances(): Promise<[]> { return []; }
  async searchElementInstances(): Promise<[]> { return []; }
  async searchElementInstanceWaitStates(): Promise<[]> { return []; }
  async getElementInstance(): Promise<null> { return null; }
  async searchIncidents(): Promise<never[]> { return []; }
  async searchVariables(): Promise<never[]> { return []; }
  async searchJobs(): Promise<never[]> { return []; }
  async getProcessDefinitionXml(): Promise<null> { return null; }
  async searchAgentInstances(): Promise<never[]> { return []; }
  async searchAgentInstanceHistory(): Promise<never[]> { return []; }
  async searchAgentInstancesPage() { return { items: [], page: { totalItems: 0, hasMoreTotalItems: false, startCursor: null, endCursor: null } }; }
  async searchUserTasksPage() { return { items: [], page: { totalItems: 0, hasMoreTotalItems: false, startCursor: null, endCursor: null } }; }
  async searchProcessInstancesPage() { return { items: [], page: { totalItems: 0, hasMoreTotalItems: false, startCursor: null, endCursor: null } }; }
  async searchVariablesPage() { return { items: [], page: { totalItems: 0, hasMoreTotalItems: false, startCursor: null, endCursor: null } }; }
  async searchElementInstancesPage() { return { items: [], page: { totalItems: 0, hasMoreTotalItems: false, startCursor: null, endCursor: null } }; }
  async searchElementInstanceWaitStatesPage() { return { items: [], page: { totalItems: 0, hasMoreTotalItems: false, startCursor: null, endCursor: null } }; }
  async searchIncidentsPage() { return { items: [], page: { totalItems: 0, hasMoreTotalItems: false, startCursor: null, endCursor: null } }; }
  async searchJobsPage() { return { items: [], page: { totalItems: 0, hasMoreTotalItems: false, startCursor: null, endCursor: null } }; }
  async searchAgentInstanceHistoryPage() { return { items: [], page: { totalItems: 0, hasMoreTotalItems: false, startCursor: null, endCursor: null } }; }
  async getAgentInstance(): Promise<null> { return null; }
  async resolveIncident(): Promise<void> {}
  async updateJobRetries(): Promise<void> {}
  async setVariables(): Promise<void> {}
  async close(): Promise<void> {}
  async registerWorker(
    jobType: string,
    handler: JobHandler,
    options?: { workerName?: string; maxParallelJobs?: number; timeoutMs?: number; fetchVariables?: string[] },
  ): Promise<WorkerSubscription> {
    this.workers.set(jobType, handler);
    this.workerOptions.set(jobType, options);
    return { jobType, unsubscribe: async () => void this.workers.delete(jobType) };
  }
  deliver(jobType: string, job: EngineJob) {
    const h = this.workers.get(jobType);
    if (!h) throw new Error(`no worker for ${jobType}`);
    return h(job);
  }
}

function makeCtx(
  manifest: Partial<AppManifest>,
  engine: MiniEngine,
): { ctx: RuntimeContext; logs: Array<{ level: string; msg: string }> } {
  const logs: Array<{ level: string; msg: string }> = [];
  const host: HostContext = {
    runtime: "node",
    env: () => undefined,
    readTextFile: async () => "",
    listDir: async () => [],
    exists: async () => false,
    statFile: async () => null,
    openSqlite: () => {
      throw new Error("sqlite not used in this test");
    },
    importModule: () => Promise.reject(new Error("no modules in this test")),
    serveHttp: async () => ({ port: 0, stop: async () => {} }),
    now: () => 0,
    log: (level: string, msg: string) => logs.push({ level, msg }),
  };
  const ctx: RuntimeContext = {
    root: "/app",
    manifest: { schemaVersion: 1, id: "t", name: "T", ...manifest },
    engine,
    host,
  };
  return { ctx, logs };
}

function makeApp(over: Partial<AppApi> = {}): AppApi {
  const env: Record<string, string> = { NANO_APP_LLM_MODEL: "m" };
  return {
    manifest: { schemaVersion: 1, id: "t", name: "T" },
    data: new DataLayer(new Map(), undefined, {}),
    engine: new MiniEngine(),
    env: (n) => env[n],
    log: createLogger(() => {}),
    now: () => Date.now(),
    wait: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    ...over,
  };
}

function fakeFetch(content: string): typeof fetch {
  return async () => new Response(
    JSON.stringify({ choices: [{ message: { content } }] }),
    { status: 200, headers: { "content-type": "application/json" } },
  );
}

const orig = globalThis.fetch;
function withFetch(content: string, fn: () => Promise<void>): Promise<void> {
  globalThis.fetch = fakeFetch(content);
  return fn().finally(() => {
    globalThis.fetch = orig;
  });
}

test("mountWorkers registers an llm-bound worker and runs the job through the model", async () => {
  const engine = new MiniEngine();
  const { ctx, logs } = makeCtx(
    {
      workers: [{ taskType: "classify", llm: "classifier" }],
      llm: { classifier: { provider: "env", model: "" } },
    },
    engine,
  );
  const handle = await mountWorkers(ctx, makeApp());
  assert.deepEqual(handle.jobTypes, ["classify"]);
  assert.ok(logs.some((l) => l.msg === "llm worker registered"));

  await withFetch("hi there", async () => {
    const out = await engine.deliver("classify", {
      jobKey: "j1",
      jobType: "classify",
      variables: { prompt: "who are you" },
    });
    assert.deepEqual(out, { text: "hi there" });
  });
  await handle.stop();
});

test("mountWorkers throws when an llm worker references an unknown binding", async () => {
  const engine = new MiniEngine();
  const { ctx } = makeCtx(
    { workers: [{ taskType: "classify", llm: "missing" }], llm: {} },
    engine,
  );
  await assert.rejects(mountWorkers(ctx, makeApp()), /unknown llm binding "missing"/);
});

test("mountWorkers skips (with a warning) a worker with neither handler nor llm", async () => {
  const engine = new MiniEngine();
  const { ctx, logs } = makeCtx({ workers: [{ taskType: "orphan" }] }, engine);
  const handle = await mountWorkers(ctx, makeApp());
  assert.deepEqual(handle.jobTypes, []);
  assert.ok(logs.some((l) => l.level === "warn" && /neither a handler nor an llm/.test(l.msg)));
});

test("an llm worker with decision rails uses app.sdk to evaluate the decision", async () => {
  const engine = new MiniEngine();
  const evaluated: Array<{ id: string; vars: Record<string, unknown> }> = [];
  const sdk = {
    evaluateDecision: async (input: { decisionDefinitionId: string; variables: Record<string, unknown> }) => {
      evaluated.push({ id: input.decisionDefinitionId, vars: input.variables });
      return { output: JSON.stringify({ approved: true }) };
    },
  };
  const { ctx } = makeCtx(
    {
      workers: [{ taskType: "risk", llm: "risker" }],
      llm: { risker: { provider: "env", model: "", output: { decision: "risk-table" } } },
    },
    engine,
  );
  const app = makeApp();
  Object.defineProperty(app, "sdk", { value: sdk });
  await mountWorkers(ctx, app);

  await withFetch('{"amount":100}', async () => {
    const out = await engine.deliver("risk", {
      jobKey: "j1",
      jobType: "risk",
      variables: { prompt: "score it" },
    });
    assert.deepEqual(out, { approved: true });
  });
  assert.deepEqual(evaluated, [{ id: "risk-table", vars: { amount: 100 } }]);
});

test("sdkDecisionEvaluator parses the decision's JSON-string output", async () => {
  const evaluate = sdkDecisionEvaluator({
    evaluateDecision: async () => ({ output: JSON.stringify({ ok: 1 }) }),
  });
  assert.deepEqual(await evaluate("d", {}), { ok: 1 });
});

test("sdkDecisionEvaluator passes through a non-string output", async () => {
  const evaluate = sdkDecisionEvaluator({
    evaluateDecision: async () => ({ output: { ok: 2 } }),
  });
  assert.deepEqual(await evaluate("d", {}), { ok: 2 });
});

test("sdkDecisionEvaluator throws with decision context on unparseable output", async () => {
  const evaluate = sdkDecisionEvaluator({
    evaluateDecision: async () => ({ output: "not json" }),
  });
  await assert.rejects(evaluate("risk", {}), /decision "risk" returned unparseable JSON/);
});

test("sdkDecisionEvaluator throws a clear error when the SDK lacks evaluateDecision", async () => {
  const evaluate = sdkDecisionEvaluator({});
  await assert.rejects(evaluate("risk", {}), /does not support evaluateDecision.*"risk"/);
});

test("mountWorkers silently skips a connector-backed worker (mountConnectors owns it)", async () => {
  const engine = new MiniEngine();
  const { ctx, logs } = makeCtx(
    { workers: [{ taskType: "slack:send-message", connector: "nano-ide-connector-slack" }] },
    engine,
  );
  const handle = await mountWorkers(ctx, makeApp());
  assert.deepEqual(handle.jobTypes, []);
  assert.equal(engine.workers.size, 0);
  // No spurious "neither a handler nor an llm" warning for a connector worker.
  assert.ok(!logs.some((l) => l.msg.includes("neither a handler nor an llm")));
});

test("mountWorkers passes a worker's declared job lock timeout (timeoutMs) to registerWorker (issue #596)", async () => {
  const engine = new MiniEngine();
  const { ctx } = makeCtx(
    {
      workers: [
        { taskType: "transcribe", handler: "workers/transcribe.ts", timeoutMs: 600_000 },
        { taskType: "quick", handler: "workers/quick.ts" },
      ],
      llm: { fast: { provider: "env", model: "${NANO_APP_LLM_MODEL}" } },
    },
    engine,
  );
  ctx.host.importModule = async () => ({ default: () => ({}) });
  await mountWorkers(ctx, makeApp());
  assert.equal(engine.workerOptions.get("transcribe")?.timeoutMs, 600_000);
  // A worker with no declared timeout leaves the engine/SDK default lock in place.
  assert.equal(engine.workerOptions.get("quick")?.timeoutMs, undefined);
});

test("mountWorkers passes an llm worker's declared timeoutMs to registerWorker (issue #596)", async () => {
  const engine = new MiniEngine();
  const { ctx } = makeCtx(
    {
      workers: [{ taskType: "summarize", llm: "fast", timeoutMs: 300_000 }],
      llm: { fast: { provider: "env", model: "${NANO_APP_LLM_MODEL}" } },
    },
    engine,
  );
  await withFetch("{}", async () => {
    await mountWorkers(ctx, makeApp());
  });
  assert.equal(engine.workerOptions.get("summarize")?.timeoutMs, 300_000);
});

test("mountWorkers binds the job's correlation context onto the handler's app.log", async () => {
  const engine = new MiniEngine();
  const { ctx } = makeCtx({ workers: [{ taskType: "charge", handler: "workers/charge.ts" }] }, engine);
  const captured: Array<{ level: string; msg: string; fields?: Record<string, unknown> }> = [];
  // The handler logs through the injected app; assert the runtime pre-bound the job context.
  const handler: AppJobHandler = (_job, app) => {
    app.log.info("charging", { amount: 100 });
    return { ok: true };
  };
  ctx.host.importModule = async () => ({ default: handler });
  const app = makeApp({
    log: createLogger((level, msg, fields) => {
      captured.push({ level, msg, fields });
    }),
  });
  await mountWorkers(ctx, app);
  await engine.deliver("charge", {
    jobKey: "j-7",
    jobType: "charge",
    processInstanceKey: "pi-42",
    elementId: "Task_Charge",
    variables: {},
  });
  assert.equal(captured.length, 1);
  assert.equal(captured[0].level, "info");
  assert.equal(captured[0].msg, "charging");
  assert.deepEqual(
    { ...captured[0].fields },
    {
      jobKey: "j-7",
      jobType: "charge",
      processInstanceKey: "pi-42",
      elementId: "Task_Charge",
      amount: 100,
    },
  );
});

test("mountWorkers omits absent instance/element from the bound log context", async () => {
  const engine = new MiniEngine();
  const { ctx } = makeCtx({ workers: [{ taskType: "ping", handler: "workers/ping.ts" }] }, engine);
  const captured: Array<Record<string, unknown> | undefined> = [];
  const handler: AppJobHandler = (_job, app) => {
    app.log.warn("no instance");
  };
  ctx.host.importModule = async () => ({ default: handler });
  const app = makeApp({
    log: createLogger((_level, _msg, fields) => {
      captured.push(fields);
    }),
  });
  await mountWorkers(ctx, app);
  await engine.deliver("ping", { jobKey: "j-1", jobType: "ping", variables: {} });
  assert.equal(captured.length, 1);
  assert.deepEqual({ ...captured[0] }, { jobKey: "j-1", jobType: "ping" });
});

// These are primarily compile-time assertions (the suite is typechecked by `tsc --noEmit`),
// with a runtime smoke that a typed handler still returns its output when delivered a job.
test("AppJobHandler carries optional In/Out variable types", async () => {
  // `In` is a plain interface — the `object` bound (not `Record<string, unknown>`) makes this
  // work, since interfaces have no implicit index signature.
  interface In {
    prKey: string;
    round: number;
    summary?: string;
  }
  interface Out {
    ok: boolean;
  }

  // In + Out: job.variables is typed as In, the return must be Out (or void).
  const typed: AppJobHandler<In, Out> = async (job) => {
    const key: string = job.variables.prKey; // typed access compiles
    const n: number = job.variables.round;
    return { ok: key.length > 0 && n >= 0 };
  };

  // In only: Out defaults to an open variables map, so any plain object of completion
  // variables may be returned.
  const inOnly: AppJobHandler<In> = (job) => ({ echoed: job.variables.prKey });

  // No parameters: fully open — the pre-generics behaviour.
  const open: AppJobHandler = (job) => ({ count: Object.keys(job.variables).length });

  // Returning nothing (void) is allowed under any parameterisation.
  const voidReturn: AppJobHandler<In> = () => {};

  const job: EngineJob<In> = {
    jobKey: "1",
    jobType: "pr.finalize",
    variables: { prKey: "p1", round: 2 },
  };
  // The open handler defaults `In` to a record; interface-typed jobs aren't assignable to it,
  // so hand it a plainly-typed job (the pre-generics shape).
  const openJob: EngineJob = {
    jobKey: "2",
    jobType: "pr.finalize",
    variables: { prKey: "p1", round: 2 },
  };
  const app = makeApp();

  assert.deepEqual(await typed(job, app), { ok: true });
  assert.deepEqual(await inOnly(job, app), { echoed: "p1" });
  assert.deepEqual(await open(openJob, app), { count: 2 });
  assert.equal(await voidReturn(job, app), undefined);
});

// --- Lineage threading + projection recording (issue #254) ---------------------

/** A DataLayer with a single default sqlite source, so `tryLineageStore` can record into it. */
async function dataLayerWithSqlite(): Promise<{ data: DataLayer; db: ProvisionedSource["db"]; cleanup: () => Promise<void> }> {
  const dir = await mkdtemp(join(tmpdir(), "urban-workers-lineage-"));
  const host = createNodeHost({ cwd: dir, log: () => {} });
  const db = host.openSqlite(join(dir, "app.db"));
  const src: ProvisionedSource = {
    name: "main",
    driver: "sqlite",
    db,
    source: makeGateway(db),
    migrationsApplied: [],
    close: () => db.close(),
  };
  const data = new DataLayer(new Map([["main", src]]), "main", {});
  return { data, db, cleanup: async () => { try { db.close(); } catch { /* already closed */ } await rm(dir, { recursive: true, force: true }); } };
}

test("mountWorkers threads the lineage rootRequestKey into the ambient job context", async () => {
  __resetExecStoreForTests();
  const host = createNodeHost({ cwd: process.cwd(), log: () => {} });
  installExecStore(() => host.createAsyncStore?.<JobExecContext>());
  const engine = new MiniEngine();
  const { ctx } = makeCtx({ workers: [{ taskType: "spawn", handler: "workers/spawn.ts" }] }, engine);
  const seen: Array<JobExecContext | undefined> = [];
  const handler: AppJobHandler = () => {
    seen.push(currentJobContext());
  };
  ctx.host.importModule = async () => ({ default: handler });
  try {
    await mountWorkers(ctx, makeApp());
    // An instance carrying an envelope propagates its root.
    await engine.deliver("spawn", {
      jobKey: "j1",
      jobType: "spawn",
      processInstanceKey: "pi-child",
      variables: { _urban: { lineage: { rootRequestKey: "ROOT", causedByInstanceKey: "pi-parent" } } },
    });
    // An instance with no envelope is treated as its own root.
    await engine.deliver("spawn", { jobKey: "j2", jobType: "spawn", processInstanceKey: "pi-solo", variables: {} });
    assert.equal(seen[0]?.rootRequestKey, "ROOT");
    assert.equal(seen[1]?.rootRequestKey, "pi-solo");
  } finally {
    __resetExecStoreForTests();
  }
});

test("mountWorkers records each activated job's lineage edge into the projection (idempotently)", async () => {
  const engine = new MiniEngine();
  const { ctx } = makeCtx({ workers: [{ taskType: "work", handler: "workers/work.ts" }] }, engine);
  const handler: AppJobHandler = () => ({ ok: true });
  ctx.host.importModule = async () => ({ default: handler });
  const { data, db, cleanup } = await dataLayerWithSqlite();
  try {
    await mountWorkers(ctx, makeApp({ data }));
    const job = {
      jobKey: "j1",
      jobType: "work",
      processInstanceKey: "pi-child",
      variables: { _urban: { lineage: { rootRequestKey: "ROOT", causedByInstanceKey: "pi-root" } } },
    };
    await engine.deliver("work", job);
    await engine.deliver("work", { ...job, jobKey: "j2" }); // re-activation → idempotent

    const tree = new LineageStore(db).getLineage("ROOT");
    const child = tree.nodes.find((n) => n.instanceKey === "pi-child");
    assert.equal(child?.causedByInstanceKey, "pi-root");
    assert.equal(child?.edgeType, "weak");
    assert.equal(new LineageStore(db).edges("ROOT").length, 1, "re-activation does not duplicate the edge");
  } finally {
    await cleanup();
  }
});

test("mountWorkers records nothing when the app has no default data source (absent-safe)", async () => {
  const engine = new MiniEngine();
  const { ctx, logs } = makeCtx({ workers: [{ taskType: "work", handler: "workers/work.ts" }] }, engine);
  const handler: AppJobHandler = () => ({ ok: true });
  ctx.host.importModule = async () => ({ default: handler });
  // makeApp's DataLayer has no default source; mounting + delivering must not throw.
  await mountWorkers(ctx, makeApp());
  await engine.deliver("work", { jobKey: "j1", jobType: "work", processInstanceKey: "pi", variables: {} });
  assert.ok(!logs.some((l) => l.level === "error"));
});

test("mountWorkers surfaces a real provisioning failure as a warn (not the silent absent case)", async () => {
  const engine = new MiniEngine();
  const { ctx, logs } = makeCtx({ workers: [{ taskType: "work", handler: "workers/work.ts" }] }, engine);
  const handler: AppJobHandler = () => ({ ok: true });
  ctx.host.importModule = async () => ({ default: handler });
  const { data, db, cleanup } = await dataLayerWithSqlite();
  try {
    // A default source IS configured, but provisioning the projection fails (closed db). This is a
    // genuine fault, not the absent case, so it must be logged at `warn` with the error — never
    // disguised as an expected "no default data source" debug, and never a failed worker mount.
    db.close();
    await mountWorkers(ctx, makeApp({ data }));
    await engine.deliver("work", { jobKey: "j1", jobType: "work", processInstanceKey: "pi", variables: {} });
    const warned = logs.find((l) => l.level === "warn" && l.msg.includes("failed to provision"));
    assert.ok(warned, "a configured-but-broken datasource must warn, not silently degrade");
    assert.ok(!logs.some((l) => l.msg.includes("no default data source")), "must not claim the datasource is absent");
  } finally {
    await cleanup();
  }
});

test("mountWorkers surfaces a configured-but-missing default source as a warn (not the silent absent case)", async () => {
  const engine = new MiniEngine();
  const { ctx, logs } = makeCtx({ workers: [{ taskType: "work", handler: "workers/work.ts" }] }, engine);
  const handler: AppJobHandler = () => ({ ok: true });
  ctx.host.importModule = async () => ({ default: handler });
  // A default source is NAMED but no such source is provisioned, so `data.source()` throws
  // `no such data source "main"`. That is a genuine misconfiguration — it must warn, never be
  // disguised as the expected "no default data source" absent case.
  const data = new DataLayer(new Map(), "main", {});
  await mountWorkers(ctx, makeApp({ data }));
  await engine.deliver("work", { jobKey: "j1", jobType: "work", processInstanceKey: "pi", variables: {} });
  const warned = logs.find((l) => l.level === "warn" && l.msg.includes("failed to provision"));
  assert.ok(warned, "a configured-but-missing default source must warn, not silently degrade");
  assert.ok(!logs.some((l) => l.msg.includes("no default data source")), "must not claim the datasource is absent");
});
test("mountWorkers threads the injected scheduler: a worker's time-bounded loop is bounded by advanceTime, not real wall-time", async () => {
  // The regression this guards (#408): before the scheduler was threaded into mountWorkers,
  // a handler doing time-bounded work had to hardwire `Date.now()`/`setTimeout`, so under the
  // test kit it burned the FULL real budget while virtual time had already moved on. Now the
  // handler sources `now`/`wait` from `app`, so the loop advances only when the virtual clock
  // does — and a whole-app `advanceTime` bounds it.
  const BUDGET_MS = 60_000; // a real PT1M budget, like the readiness-probe symptom in the issue
  const INTERVAL_MS = 10_000;
  const sched = fakeScheduler(0);

  let attempts = 0;
  // A never-ready poll loop bound to the APP clock (deps-injected `now`/`wait` are the point).
  const probe: AppJobHandler = async (_job, appApi) => {
    const deadline = appApi.now() + BUDGET_MS;
    while (appApi.now() < deadline) {
      attempts += 1;
      await appApi.wait(INTERVAL_MS); // never becomes ready; only the budget stops it
    }
    return { readied: false, attempts };
  };

  const engine = new MiniEngine();
  const { ctx } = makeCtx({ workers: [{ taskType: "probe", handler: "workers/probe.ts" }] }, engine);
  ctx.host.importModule = async () => ({ default: probe });

  const handle = await mountWorkers(ctx, makeApp(), sched);
  assert.deepEqual(handle.jobTypes, ["probe"]);

  const wallStart = Date.now();
  // Deliver the job: the handler runs up to its first `app.wait` and parks on the virtual timer.
  const done = engine.deliver("probe", { jobKey: "j1", jobType: "probe", processInstanceKey: "pi", variables: {} });

  // Nothing has advanced the clock yet, so the loop is parked — not spinning on real time.
  assert.equal(sched.pending(), 1, "the handler must be parked on the virtual-clock wait, not a real timer");

  // Advance the virtual clock across the whole budget; this is what bounds the loop.
  await sched.advance(BUDGET_MS);
  const out = await done;

  const wallElapsed = Date.now() - wallStart;
  assert.deepEqual(out, { readied: false, attempts: 6 }, "the loop must run exactly over its virtual budget");
  assert.equal(sched.pending(), 0, "no virtual timers may leak past the budget");
  assert.ok(
    wallElapsed < 5_000,
    `the loop must settle in virtual time, not burn the real ${BUDGET_MS}ms budget (took ${wallElapsed}ms real)`,
  );

  await handle.stop();
});

test("mountWorkers defaults the app clock to real timers when no scheduler is injected", async () => {
  // Production parity: with no injected scheduler the handler's `app.now()`/`app.wait()` must fall
  // through to the default seam — `Date.now()` + `globalThis.setTimeout`. Assert that seam directly
  // by stubbing both globals, so the test is deterministic (no real 5ms sleep, no timer-jitter/clock-
  // resolution race) and proves the exact wiring rather than an observable side effect of it.
  const realSetTimeout = globalThis.setTimeout;
  const realDateNow = Date.now;
  const armedDelays: number[] = [];
  let clock = 1_000;
  try {
    Date.now = () => clock;
    // Object.assign carries realSetTimeout's full type (incl. `__promisify__`), so the merged value
    // stays assignable to `typeof globalThis.setTimeout` without a cast; the spy fires ASAP and
    // advances the fake clock by the armed delay, so no real wall-time elapses.
    globalThis.setTimeout = Object.assign((fn: () => void, ms?: number) => {
      armedDelays.push(ms ?? 0);
      clock += ms ?? 0;
      return realSetTimeout(fn, 0);
    }, realSetTimeout);

    let observed = -1;
    const handler: AppJobHandler = async (_job, appApi) => {
      const before = appApi.now();
      await appApi.wait(5); // must arm the default (stubbed) setTimeout with delay 5
      observed = appApi.now() - before;
      return { ok: true };
    };
    const engine = new MiniEngine();
    const { ctx } = makeCtx({ workers: [{ taskType: "tick", handler: "workers/tick.ts" }] }, engine);
    ctx.host.importModule = async () => ({ default: handler });

    const handle = await mountWorkers(ctx, makeApp()); // no scheduler → defaultScheduler()
    const out = await engine.deliver("tick", { jobKey: "j1", jobType: "tick", processInstanceKey: "pi", variables: {} });
    assert.deepEqual(out, { ok: true });
    assert.ok(armedDelays.includes(5), "app.wait(5) must arm the default globalThis.setTimeout seam with delay 5");
    assert.equal(observed, 5, "app.now must read the default Date.now clock (advanced by the armed 5ms timer)");
    await handle.stop();
  } finally {
    globalThis.setTimeout = realSetTimeout;
    Date.now = realDateNow;
  }
});

// --- Shutdown lifecycle (issue #449): stop() must not return while a handler is mid-flight. ---

test("stop() awaits a handler parked on real-time work before resolving (issue #449)", async () => {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  let finished = false;
  const slow: AppJobHandler = async () => {
    await gate; // real-time async work (e.g. an HTTP call) the teardown cannot cancel
    finished = true;
    return {};
  };
  const engine = new MiniEngine();
  const { ctx } = makeCtx({ workers: [{ taskType: "slow", handler: "workers/slow.ts" }] }, engine);
  ctx.host.importModule = async () => ({ default: slow });
  const handle = await mountWorkers(ctx, makeApp(), fakeScheduler(0));
  const done = engine.deliver("slow", { jobKey: "j1", jobType: "slow", processInstanceKey: "pi", variables: {} });

  let stopped = false;
  const stopping = handle.stop().then(() => {
    stopped = true;
  });
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(stopped, false, "stop() must not resolve while a handler is still running");
  release();
  await stopping;
  assert.equal(finished, true, "the handler ran to completion before stop() resolved");
  await done;
});

test("stop() cancels a handler parked on a virtual-clock wait instead of hanging (issue #449)", async () => {
  const parked: AppJobHandler = async (_job, appApi) => {
    await appApi.wait(60_000); // nothing will advance the virtual clock during teardown
    return {};
  };
  const engine = new MiniEngine();
  const { ctx } = makeCtx({ workers: [{ taskType: "parked", handler: "workers/parked.ts" }] }, engine);
  ctx.host.importModule = async () => ({ default: parked });
  const sched = fakeScheduler(0);
  const handle = await mountWorkers(ctx, makeApp(), sched);
  const done = engine.deliver("parked", { jobKey: "j1", jobType: "parked", processInstanceKey: "pi", variables: {} });
  assert.equal(sched.pending(), 1);
  await handle.stop();
  await assert.rejects(Promise.resolve(done), "the parked wait is cancelled, unwinding the handler");
  assert.equal(sched.pending(), 0, "the cancelled wait disarms its virtual timer");
});

test("mountWorkers keeps a class-based SchedulerDeps' prototype methods and receiver (issue #449)", async () => {
  // A valid SchedulerDeps may be a class instance whose methods live on the prototype and use
  // `this`; spreading it would drop those methods and rebind the receiver.
  class ClassScheduler implements SchedulerDeps {
    private t = 1_000;
    private timers = new Map<number, () => void>();
    private seq = 0;
    setTimer(fn: () => void, _delayMs: number): unknown {
      const id = ++this.seq;
      this.timers.set(id, fn);
      return id;
    }
    clearTimer(handle: unknown): void {
      if (typeof handle === "number") this.timers.delete(handle);
    }
    now(): number {
      return this.t;
    }
    pending(): number {
      return this.timers.size;
    }
  }
  let observedNow = -1;
  const parked: AppJobHandler = async (_job, appApi) => {
    observedNow = appApi.now();
    await appApi.wait(60_000);
    return {};
  };
  const engine = new MiniEngine();
  const { ctx } = makeCtx({ workers: [{ taskType: "parked", handler: "workers/parked.ts" }] }, engine);
  ctx.host.importModule = async () => ({ default: parked });
  const sched = new ClassScheduler();
  const handle = await mountWorkers(ctx, makeApp(), sched);
  const done = engine.deliver("parked", { jobKey: "j1", jobType: "parked", processInstanceKey: "pi", variables: {} });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(observedNow, 1_000, "app.now() reads the class scheduler's clock via its receiver");
  assert.equal(sched.pending(), 1, "app.wait() arms a timer on the class scheduler");
  await handle.stop();
  await assert.rejects(Promise.resolve(done), "stop() cancels the parked wait");
  assert.equal(sched.pending(), 0, "the cancelled wait disarms its timer via the class scheduler");
});

test("stop() called from inside a handler does not dead-await that handler (issue #449)", async () => {
  const { AsyncLocalStorage } = await import("node:async_hooks");
  let handle!: Awaited<ReturnType<typeof mountWorkers>>;
  const selfStopping: AppJobHandler = async () => {
    await handle.stop();
    return { stopped: true };
  };
  const engine = new MiniEngine();
  const { ctx } = makeCtx({ workers: [{ taskType: "self", handler: "workers/self.ts" }] }, engine);
  ctx.host.importModule = async () => ({ default: selfStopping });
  ctx.host.createAsyncStore = <T>(): AsyncStore<T> => {
    const als = new AsyncLocalStorage<T>();
    return {
      run<R>(value: T, fn: () => R): R {
        return als.run(value, fn);
      },
      current: () => als.getStore(),
    };
  };
  handle = await mountWorkers(ctx, makeApp(), fakeScheduler(0));
  const out = await engine.deliver("self", { jobKey: "j1", jobType: "self", processInstanceKey: "pi", variables: {} });
  assert.deepEqual(out, { stopped: true });
});

/** A Node AsyncLocalStorage-backed {@link AsyncStore}, the store a real Node host provides. */
async function alsStoreFactory(): Promise<<T>() => AsyncStore<T>> {
  const { AsyncLocalStorage } = await import("node:async_hooks");
  return <T>(): AsyncStore<T> => {
    const als = new AsyncLocalStorage<T>();
    return {
      run<R>(value: T, fn: () => R): R {
        return als.run(value, fn);
      },
      current: () => als.getStore(),
    };
  };
}

test("two handlers that each call stop() do not deadlock awaiting each other (issue #449)", async () => {
  let handle!: Awaited<ReturnType<typeof mountWorkers>>;
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const selfStopping: AppJobHandler = async () => {
    await gate; // both handlers are in flight before either stops
    await handle.stop();
    return { stopped: true };
  };
  const engine = new MiniEngine();
  const { ctx } = makeCtx({ workers: [{ taskType: "self", handler: "workers/self.ts" }] }, engine);
  ctx.host.importModule = async () => ({ default: selfStopping });
  ctx.host.createAsyncStore = await alsStoreFactory();
  handle = await mountWorkers(ctx, makeApp(), fakeScheduler(0), { settleTimeoutMs: 5_000 });
  const a = engine.deliver("self", { jobKey: "a", jobType: "self", processInstanceKey: "pi", variables: {} });
  const b = engine.deliver("self", { jobKey: "b", jobType: "self", processInstanceKey: "pi", variables: {} });
  release();
  assert.deepEqual(await Promise.all([a, b]), [{ stopped: true }, { stopped: true }]);
});

test("an external stop() already awaiting a handler that then calls stop() does not deadlock (issue #449)", async () => {
  let handle!: Awaited<ReturnType<typeof mountWorkers>>;
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const lateStopper: AppJobHandler = async () => {
    await gate;
    await handle.stop();
    return { stopped: true };
  };
  const engine = new MiniEngine();
  const { ctx } = makeCtx({ workers: [{ taskType: "late", handler: "workers/late.ts" }] }, engine);
  ctx.host.importModule = async () => ({ default: lateStopper });
  ctx.host.createAsyncStore = await alsStoreFactory();
  handle = await mountWorkers(ctx, makeApp(), fakeScheduler(0), { settleTimeoutMs: 5_000 });
  const job = engine.deliver("late", { jobKey: "j1", jobType: "late", processInstanceKey: "pi", variables: {} });
  const external = handle.stop();
  await new Promise((resolve) => setTimeout(resolve, 10));
  release();
  await external;
  assert.deepEqual(await job, { stopped: true });
});

test("stop() is bounded in real time for a handler that ignores cancellation (issue #449)", async () => {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const stalled: AppJobHandler = async () => {
    await gate; // a stalled dependency that ignores the shutdown signal
    return {};
  };
  const engine = new MiniEngine();
  const { ctx } = makeCtx({ workers: [{ taskType: "stalled", handler: "workers/stalled.ts" }] }, engine);
  ctx.host.importModule = async () => ({ default: stalled });
  const handle = await mountWorkers(ctx, makeApp(), fakeScheduler(0), { settleTimeoutMs: 20 });
  const job = engine.deliver("stalled", { jobKey: "j1", jobType: "stalled", processInstanceKey: "pi", variables: {} });
  await assert.rejects(handle.stop(), WorkerSettlementError);
  release();
  await job;
  await handle.stop(); // a retry after the handler settled completes
});

test("without an async store, a self-stopping handler gets a bounded rejection instead of a deadlock (issue #449)", async () => {
  let handle!: Awaited<ReturnType<typeof mountWorkers>>;
  let stopError: unknown;
  const selfStopping: AppJobHandler = async () => {
    try {
      await handle.stop();
    } catch (e) {
      stopError = e;
    }
    return { done: true };
  };
  const engine = new MiniEngine();
  const { ctx } = makeCtx({ workers: [{ taskType: "self", handler: "workers/self.ts" }] }, engine);
  ctx.host.importModule = async () => ({ default: selfStopping });
  ctx.host.createAsyncStore = undefined;
  handle = await mountWorkers(ctx, makeApp(), fakeScheduler(0), { settleTimeoutMs: 20 });
  const out = await engine.deliver("self", { jobKey: "j1", jobType: "self", processInstanceKey: "pi", variables: {} });
  assert.deepEqual(out, { done: true });
  assert.ok(stopError instanceof WorkerSettlementError, `expected a WorkerSettlementError, got ${String(stopError)}`);
});

test("a self-stopper that catches a settlement timeout and keeps working is awaited by an external retry (issue #449)", async () => {
  let handle!: Awaited<ReturnType<typeof mountWorkers>>;
  let releasePeer!: () => void;
  const peerGate = new Promise<void>((resolve) => {
    releasePeer = resolve;
  });
  let releaseTail!: () => void;
  const tailGate = new Promise<void>((resolve) => {
    releaseTail = resolve;
  });
  let selfDone = false;
  let caught: unknown;
  const handlers: Record<string, AppJobHandler> = {
    peer: async () => {
      await peerGate; // ignores cancellation, outlives the settle deadline
      return {};
    },
    self: async () => {
      try {
        await handle.stop();
      } catch (e) {
        caught = e;
      } finally {
        handle.retire?.(); // this handler's enclosing (failed) app teardown ended
      }
      await tailGate; // keeps working after catching the timeout
      selfDone = true;
      return {};
    },
  };
  const engine = new MiniEngine();
  const { ctx } = makeCtx(
    {
      workers: [
        { taskType: "peer", handler: "workers/peer.ts" },
        { taskType: "self", handler: "workers/self.ts" },
      ],
    },
    engine,
  );
  ctx.host.importModule = async (spec: string) => ({ default: spec.includes("peer") ? handlers.peer : handlers.self });
  ctx.host.createAsyncStore = await alsStoreFactory();
  handle = await mountWorkers(ctx, makeApp(), fakeScheduler(0), { settleTimeoutMs: 20 });
  const peer = engine.deliver("peer", { jobKey: "p", jobType: "peer", processInstanceKey: "pi", variables: {} });
  const self = engine.deliver("self", { jobKey: "s", jobType: "self", processInstanceKey: "pi", variables: {} });
  while (caught === undefined) await new Promise((resolve) => setTimeout(resolve, 5));
  assert.ok(caught instanceof WorkerSettlementError, `expected a WorkerSettlementError, got ${String(caught)}`);
  releasePeer();
  await peer;
  // Pre-fix the retry skipped the still-live former self-stopper and resolved at once.
  await assert.rejects(handle.stop(), WorkerSettlementError, "the retry must await the still-live former self-stopper");
  releaseTail();
  await self;
  await handle.stop();
  assert.ok(selfDone);
});

/** An engine whose unsubscribe drains (awaits) its in-flight deliveries, like the SDK's
 *  `stopGracefully()`; `hang` makes the drain never finish (a wedged transport). */
class DrainingEngine extends MiniEngine {
  inFlight = new Set<Promise<unknown>>();
  hang = false;
  override async registerWorker(
    jobType: string,
    handler: JobHandler,
    options?: { workerName?: string; maxParallelJobs?: number; timeoutMs?: number; fetchVariables?: string[] },
  ): Promise<WorkerSubscription> {
    const tracked: JobHandler = (job) => {
      const p = Promise.resolve().then(() => handler(job));
      this.inFlight.add(p);
      void p.finally(() => this.inFlight.delete(p)).catch(() => {});
      return p;
    };
    await super.registerWorker(jobType, tracked, options);
    return {
      jobType,
      unsubscribe: async () => {
        if (this.hang) await new Promise<never>(() => {});
        await Promise.allSettled([...this.inFlight]);
        this.workers.delete(jobType);
      },
    };
  }
}

test("stop() cancels before a draining unsubscribe, so a cancellation-awaiting handler cannot wedge it (issue #449)", async () => {
  const parked: AppJobHandler = async (_job, appApi) => {
    await appApi.wait(60_000); // only the stop abort can unwind this
    return {};
  };
  const engine = new DrainingEngine();
  const { ctx } = makeCtx({ workers: [{ taskType: "parked", handler: "workers/parked.ts" }] }, engine);
  ctx.host.importModule = async () => ({ default: parked });
  const handle = await mountWorkers(ctx, makeApp(), fakeScheduler(0), { settleTimeoutMs: 5_000 });
  const done = engine.deliver("parked", { jobKey: "j1", jobType: "parked", processInstanceKey: "pi", variables: {} });
  await handle.stop();
  await assert.rejects(Promise.resolve(done));
});

test("a self-stopping handler under a draining unsubscribe does not deadlock (issue #449)", async () => {
  let handle!: Awaited<ReturnType<typeof mountWorkers>>;
  const selfStopping: AppJobHandler = async () => {
    await handle.stop();
    return { stopped: true };
  };
  const engine = new DrainingEngine();
  const { ctx } = makeCtx({ workers: [{ taskType: "self", handler: "workers/self.ts" }] }, engine);
  ctx.host.importModule = async () => ({ default: selfStopping });
  ctx.host.createAsyncStore = await alsStoreFactory();
  handle = await mountWorkers(ctx, makeApp(), fakeScheduler(0), { settleTimeoutMs: 5_000 });
  const out = await engine.deliver("self", { jobKey: "j1", jobType: "self", processInstanceKey: "pi", variables: {} });
  assert.deepEqual(out, { stopped: true });
});

test("a wedged unsubscribe is bounded by the settlement deadline (issue #449)", async () => {
  const engine = new DrainingEngine();
  engine.hang = true;
  const { ctx } = makeCtx({ workers: [{ taskType: "idle", handler: "workers/idle.ts" }] }, engine);
  ctx.host.importModule = async () => ({ default: async () => ({}) });
  const handle = await mountWorkers(ctx, makeApp(), fakeScheduler(0), { settleTimeoutMs: 20 });
  await assert.rejects(handle.stop(), WorkerSettlementError);
});

/** Per-subscription draining engine: each unsubscribe drains only its OWN job type's deliveries,
 *  and a job type in `hangTypes` never finishes draining (a wedged transport for that subscription). */
class PerTypeDrainingEngine extends MiniEngine {
  inFlight = new Map<string, Set<Promise<unknown>>>();
  hangTypes = new Set<string>();
  override async registerWorker(
    jobType: string,
    handler: JobHandler,
    options?: { workerName?: string; maxParallelJobs?: number; timeoutMs?: number; fetchVariables?: string[] },
  ): Promise<WorkerSubscription> {
    const mine = new Set<Promise<unknown>>();
    this.inFlight.set(jobType, mine);
    const tracked: JobHandler = (job) => {
      const p = Promise.resolve().then(() => handler(job));
      mine.add(p);
      void p.finally(() => mine.delete(p)).catch(() => {});
      return p;
    };
    await super.registerWorker(jobType, tracked, options);
    return {
      jobType,
      unsubscribe: async () => {
        if (this.hangTypes.has(jobType)) await new Promise<never>(() => {});
        await Promise.allSettled([...mine]);
        this.workers.delete(jobType);
      },
    };
  }
}

test("a self-stopping handler does not exempt an unrelated wedged unsubscribe from the deadline (issue #449)", async () => {
  let handle!: Awaited<ReturnType<typeof mountWorkers>>;
  let stopErr: unknown;
  const selfStopping: AppJobHandler = async () => {
    try {
      await handle.stop();
    } catch (err) {
      stopErr = err;
    }
    return {};
  };
  const engine = new PerTypeDrainingEngine();
  engine.hangTypes.add("idle");
  const { ctx } = makeCtx(
    {
      workers: [
        { taskType: "self", handler: "workers/self.ts" },
        { taskType: "idle", handler: "workers/idle.ts" },
      ],
    },
    engine,
  );
  ctx.host.importModule = async (p: string) => ({ default: p.includes("self") ? selfStopping : async () => ({}) });
  ctx.host.createAsyncStore = await alsStoreFactory();
  handle = await mountWorkers(ctx, makeApp(), fakeScheduler(0), { settleTimeoutMs: 30 });
  await engine.deliver("self", { jobKey: "j1", jobType: "self", processInstanceKey: "pi", variables: {} });
  // Pre-fix the self-stop returned at once, leaving the unrelated "idle" subscription live.
  assert.ok(stopErr instanceof WorkerSettlementError, "the unrelated wedged drain must stay inside the deadline");
});

test("a self-stopping handler's own draining subscription is still exempt alongside healthy peers (issue #449)", async () => {
  let handle!: Awaited<ReturnType<typeof mountWorkers>>;
  const selfStopping: AppJobHandler = async () => {
    await handle.stop();
    return { stopped: true };
  };
  const engine = new PerTypeDrainingEngine();
  const { ctx } = makeCtx(
    {
      workers: [
        { taskType: "self", handler: "workers/self.ts" },
        { taskType: "idle", handler: "workers/idle.ts" },
      ],
    },
    engine,
  );
  ctx.host.importModule = async (p: string) => ({ default: p.includes("self") ? selfStopping : async () => ({}) });
  ctx.host.createAsyncStore = await alsStoreFactory();
  handle = await mountWorkers(ctx, makeApp(), fakeScheduler(0), { settleTimeoutMs: 5_000 });
  const out = await engine.deliver("self", { jobKey: "j1", jobType: "self", processInstanceKey: "pi", variables: {} });
  assert.deepEqual(out, { stopped: true });
});

test("a delivery arriving after stop() began is rejected, not run against torn-down resources (issue #449)", async () => {
  let handle!: Awaited<ReturnType<typeof mountWorkers>>;
  let lateRan = false;
  const selfStopping: AppJobHandler = async (job) => {
    if (job.jobKey === "late") {
      lateRan = true;
      return {};
    }
    await handle.stop();
    return { stopped: true };
  };
  // The self-stopping handler's own subscription wedges before it stops deliveries.
  const engine = new PerTypeDrainingEngine();
  engine.hangTypes.add("self");
  const { ctx } = makeCtx({ workers: [{ taskType: "self", handler: "workers/self.ts" }] }, engine);
  ctx.host.importModule = async () => ({ default: selfStopping });
  ctx.host.createAsyncStore = await alsStoreFactory();
  handle = await mountWorkers(ctx, makeApp(), fakeScheduler(0), { settleTimeoutMs: 5_000 });
  await engine.deliver("self", { jobKey: "j1", jobType: "self", processInstanceKey: "pi", variables: {} });
  const late = engine.deliver("self", { jobKey: "late", jobType: "self", processInstanceKey: "pi", variables: {} });
  await assert.rejects(Promise.resolve(late));
  assert.equal(lateRan, false, "a late delivery must not run its handler after stop() began");
});

test("a stop() retry keeps awaiting the original unsubscribe drain, not a fresh early-settling one (issue #449)", async () => {
  let releaseDrain!: () => void;
  const drainGate = new Promise<void>((resolve) => {
    releaseDrain = resolve;
  });
  let calls = 0;
  const engine = new (class extends MiniEngine {
    override async registerWorker(
      jobType: string,
      handler: JobHandler,
      options?: { workerName?: string; maxParallelJobs?: number; timeoutMs?: number; fetchVariables?: string[] },
    ): Promise<WorkerSubscription> {
      await super.registerWorker(jobType, handler, options);
      return {
        jobType,
        // The first call drains (awaits the gate); a repeated call returns at once.
        unsubscribe: async () => {
          calls++;
          if (calls === 1) await drainGate;
        },
      };
    }
  })();
  const { ctx } = makeCtx({ workers: [{ taskType: "idle", handler: "workers/idle.ts" }] }, engine);
  ctx.host.importModule = async () => ({ default: async () => ({}) });
  const handle = await mountWorkers(ctx, makeApp(), fakeScheduler(0), { settleTimeoutMs: 20 });
  await assert.rejects(handle.stop(), WorkerSettlementError);
  await assert.rejects(handle.stop(), WorkerSettlementError, "the retry must await the original, still-pending drain");
  assert.equal(calls, 1, "unsubscribe is started once and shared across retries");
  releaseDrain();
  await handle.stop();
});

test("a self-stop exclusion survives its stop() returning and is retired by retire(), so a later external stop() awaits the live handler (issue #449)", async () => {
  let handle!: Awaited<ReturnType<typeof mountWorkers>>;
  let releaseTail!: () => void;
  const tailGate = new Promise<void>((resolve) => {
    releaseTail = resolve;
  });
  let stopped = false;
  let retired = false;
  let releaseRetire!: () => void;
  const retireGate = new Promise<void>((resolve) => {
    releaseRetire = resolve;
  });
  const self: AppJobHandler = async () => {
    await handle.stop(); // succeeds: only this (excluded) handler is live
    stopped = true;
    await retireGate; // its enclosing app teardown is still running (e.g. engine close)
    handle.retire?.(); // retired in the caller's own context when its teardown ends
    retired = true;
    await tailGate; // keeps working, e.g. after a sibling module's teardown failed
    return {};
  };
  const engine = new MiniEngine();
  const { ctx } = makeCtx({ workers: [{ taskType: "self", handler: "workers/self.ts" }] }, engine);
  ctx.host.importModule = async () => ({ default: self });
  ctx.host.createAsyncStore = await alsStoreFactory();
  handle = await mountWorkers(ctx, makeApp(), fakeScheduler(0), { settleTimeoutMs: 20 });
  const job = engine.deliver("self", { jobKey: "s", jobType: "self", processInstanceKey: "pi", variables: {} });
  while (!stopped) await new Promise((resolve) => setTimeout(resolve, 5));
  assert.equal(handle.settled?.(), false, "a live handler leaves the module unsettled");
  // Until the enclosing teardown retires it, the exclusion stays (a sibling self-stopper's stop()
  // must not re-await this handler while it goes on into engine close).
  await handle.stop();
  handle.retire?.(); // an external caller's retire() must not drop another handler's exclusion
  await handle.stop();
  releaseRetire();
  while (!retired) await new Promise((resolve) => setTimeout(resolve, 5));
  await assert.rejects(handle.stop(), WorkerSettlementError, "an external retry must await the still-live handler");
  releaseTail();
  await job;
  assert.equal(handle.settled?.(), true);
  await handle.stop();
});
