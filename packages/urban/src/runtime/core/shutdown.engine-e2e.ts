// Reentrant / overlapping app shutdown against the REAL nano SDK and a REAL engine (issue #735).
//
// The issue #449 unit tests (`modules/workers.test.ts`, `runtime.test.ts`) pin the shutdown
// ordering — worker unsubscribe → active-handler drain → engine settlement → data-layer close →
// transport close — over fake/WASM-backed clients. Only a real transport proves the same
// interleavings hold with real `unsubscribe()` timing and jobs still in flight while the Falcon
// transport closes. Here an app (sqlite data layer + two workers) runs on the oca-js client: one
// handler is parked mid-job, another handler calls `app.stop()` from inside itself, and an external
// `stop()` overlaps it. The parked handler is then released and must still see an open data layer
// and engine transport, and every `stop()` must settle.
//
// Run with `npm run test:engine-e2e -w packages/urban` (`NANO_ENGINE_BIN`, see
// `../engine/real-engine.test-utils.ts`).

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createNodeHost } from "../adapters/node.ts";
import { createOcaEngineClient } from "../engine/nanosdk.ts";
import { oneTaskBpmn, useRealEngine } from "../engine/real-engine.test-utils.ts";
import { createUrbanApp } from "./runtime.ts";

const realEngine = useRealEngine();

/** The cross-module seam the fixture handlers (loaded from a temp dir) call back into. */
interface ShutdownProbe {
  longStarted: () => void;
  longGate: Promise<void>;
  /** What the parked handler observed after release: `ok` or the error it hit. */
  longOutcome: (outcome: string) => void;
  selfStop: () => Promise<void>;
  selfStopOutcome: (outcome: string) => void;
}
const PROBE = "__issue735ShutdownProbe";

const HANDLERS = `
const probe = () => globalThis.${PROBE};
export const handlers = {
  "shutdown.long": async (job, app) => {
    probe().longStarted();
    await probe().longGate;
    try {
      app.data.repo("task").insert({ title: job.variables.title, status: "done" });
      const rows = app.data.repo("task").all().length;
      // A real round-trip over the engine transport while shutdown is in progress.
      await app.engine.searchProcessInstances({ processInstanceKeys: [String(job.processInstanceKey)] });
      probe().longOutcome("ok");
      return { rows };
    } catch (e) {
      probe().longOutcome(String(e && e.stack || e));
      throw e;
    }
  },
  "shutdown.self": async () => {
    try {
      await probe().selfStop();
      probe().selfStopOutcome("ok");
    } catch (e) {
      probe().selfStopOutcome(String(e && e.stack || e));
    }
    return {};
  },
};
`;

async function makeApp(dir: string, suffix: string): Promise<void> {
  await mkdir(join(dir, "processes"));
  await mkdir(join(dir, "db", "migrations"), { recursive: true });
  await mkdir(join(dir, "workers"));
  await writeFile(join(dir, "processes", "long.bpmn"), oneTaskBpmn(`shutdown_long_${suffix}`, "shutdown.long"));
  await writeFile(join(dir, "processes", "self.bpmn"), oneTaskBpmn(`shutdown_self_${suffix}`, "shutdown.self"));
  await writeFile(
    join(dir, "db", "migrations", "001_init.sql"),
    "CREATE TABLE tasks (id INTEGER PRIMARY KEY, title TEXT, status TEXT);",
  );
  await writeFile(join(dir, "workers", "handlers.ts"), HANDLERS);
  const manifest = {
    schemaVersion: 1,
    id: "shutdown-e2e",
    name: "Shutdown e2e",
    models: { processes: ["processes/*.bpmn"] },
    data: { default: "app", sources: { app: { driver: "sqlite", url: "file:./db/app.db", migrations: "db/migrations" } } },
    types: { task: { table: "tasks", fields: { title: { type: "string" }, status: { type: "string" } } } },
    workers: [
      { taskType: "shutdown.long", handler: "workers/handlers.ts" },
      { taskType: "shutdown.self", handler: "workers/handlers.ts" },
    ],
  };
  await writeFile(join(dir, "nano.app.json"), JSON.stringify(manifest, null, 2));
}

function deferred<T = void>(): { promise: Promise<T>; resolve: (v: T) => void } {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

/** Reject if `p` has not settled within `ms` — a hung shutdown fails the test, not the job. */
function within<T>(p: Promise<T>, ms: number, what: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${what} did not settle within ${ms}ms`)), ms);
  });
  return Promise.race([p, timeout]).finally(() => clearTimeout(timer));
}

/** Whether `p` has settled yet (without waiting for it). */
async function isSettled(p: Promise<unknown>): Promise<boolean> {
  const pending = Symbol("pending");
  const winner = await Promise.race([p.then(() => true, () => true), new Promise((r) => setImmediate(() => r(pending)))]);
  return winner !== pending;
}

for (const transport of ["falcon", "rest"] as const) {
  test(`${transport}: a self-stop overlapping an external stop drains the parked handler before closing data + transport (issue #735)`, async () => {
    const suffix = `${transport}_${Date.now()}`;
    const dir = await mkdtemp(join(tmpdir(), "urban-shutdown-e2e-"));
    await makeApp(dir, suffix);

    const longStarted = deferred();
    const gate = deferred();
    const longOutcome = deferred<string>();
    const selfStopOutcome = deferred<string>();
    // Boxed: resolving a deferred with the stop promise itself would adopt (await) it.
    const selfStopCalled = deferred<{ stopping: Promise<void> }>();

    const transportLogs: string[] = [];
    const engine = await createOcaEngineClient({
      restAddress: `http://127.0.0.1:${realEngine.port}/v2`,
      transport,
      log: (_level, msg) => {
        transportLogs.push(msg);
      },
    });
    const host = createNodeHost({ cwd: dir, log: () => {} });
    const app = await createUrbanApp({
      host,
      engine,
      root: ".",
      port: 0,
      mount: { surfaces: false, triggers: false, instanceTracking: false },
    });
    const probe: ShutdownProbe = {
      longStarted: () => longStarted.resolve(),
      longGate: gate.promise,
      longOutcome: (o) => longOutcome.resolve(o),
      selfStop: () => {
        const p = app.stop();
        selfStopCalled.resolve({ stopping: p });
        return p;
      },
      selfStopOutcome: (o) => selfStopOutcome.resolve(o),
    };
    Reflect.set(globalThis, PROBE, probe);
    // An independent client observes the engine after the app's own client is closed.
    const observer = await createOcaEngineClient({ restAddress: `http://127.0.0.1:${realEngine.port}/v2`, transport: "rest" });
    let externalStop: Promise<void> | undefined;
    try {
      await app.start();

      // 1. Park a long-running handler mid-job.
      const { processInstanceKey: longKey } = await engine.createInstance({
        processDefinitionId: `shutdown_long_${suffix}`,
        variables: { title: "parked" },
      });
      await within(longStarted.promise, 20_000, "the long handler's activation");

      // Both workers must have bound the requested transport (the SDK may otherwise fall back to
      // REST silently, and the Falcon case would not exercise Falcon unsubscribe/drain timing).
      // Collected BEFORE any stop begins: the SDK's transport report polls only live workers, so a
      // stop that unsubscribes a worker first would suppress its report.
      for (const jobType of ["shutdown.long", "shutdown.self"]) {
        const prefix = `worker ${jobType} transport: `;
        const reportDeadline = Date.now() + 5_000;
        let reported: string | undefined;
        while (reported === undefined && Date.now() < reportDeadline) {
          reported = transportLogs.find((l) => l.startsWith(prefix))?.slice(prefix.length);
          if (reported === undefined) await new Promise((r) => setTimeout(r, 50));
        }
        assert.equal(reported, transport, `worker ${jobType} must run over ${transport}`);
      }
      // 2. A second handler stops the app from inside itself (reentrant stop) …
      await engine.createInstance({ processDefinitionId: `shutdown_self_${suffix}`, variables: {} });
      const { stopping: selfStop } = await within(selfStopCalled.promise, 20_000, "the self-stopping handler's activation");
      // Retained so we can prove stop() actually closed SQLite, not merely dropped the reference.
      const dataBeforeStop = app.data;
      assert.ok(dataBeforeStop, "the data layer is open while the app runs");
      // 3. … and an external stop overlaps it.
      externalStop = app.stop();

      // Neither stop may complete while the parked handler is still in flight.
      await new Promise((r) => setTimeout(r, 300));
      assert.equal(await isSettled(externalStop), false, "the external stop must await the parked handler");
      assert.equal(await isSettled(selfStop), false, "the self-stop must await the parked handler");

      // 4. Release it: it must still see an open data layer and an open engine transport.
      gate.resolve();
      assert.equal(await within(longOutcome.promise, 20_000, "the parked handler"), "ok", "the parked handler must not observe a closed data layer/transport");

      // 5. Every stop settles; the self-stopper's own await of app.stop() resolves too.
      await within(externalStop, 30_000, "the external stop()");
      await within(selfStop, 30_000, "the self-stop");
      assert.equal(await within(selfStopOutcome.promise, 30_000, "the self-stopping handler"), "ok");
      assert.equal(app.data, undefined, "the data layer is released once stop() settles");
      assert.throws(() => dataBeforeStop.repo("task").all(), "the SQLite connection is closed once stop() settles");

      // The parked handler's completion reached the engine before the transport closed.
      const deadline = Date.now() + 20_000;
      let state: string | undefined;
      while (Date.now() < deadline) {
        const [snap] = await observer.searchProcessInstances({ processInstanceKeys: [longKey] });
        state = snap?.state;
        if (state === "COMPLETED") break;
        await new Promise((r) => setTimeout(r, 100));
      }
      assert.equal(state, "COMPLETED", `the parked job must complete (engine log:\n${realEngine.log})`);
    } finally {
      gate.resolve();
      // Bounded: a deadlocked shutdown must not hang cleanup past the targeted failure report.
      if (externalStop) await within(externalStop, 30_000, "cleanup: the external stop()").catch(() => {});
      await within(app.stop(), 30_000, "cleanup: stop()").catch(() => {});
      await observer.close();
      Reflect.deleteProperty(globalThis, PROBE);
      await rm(dir, { recursive: true, force: true });
    }
  });
}
