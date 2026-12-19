// workers — load each declared worker's handler module and register it as a push worker
// on the engine. Handlers are resolved by a small, documented contract and are injected
// with the app's runtime API (datasource + engine + host utils).

import type { AppApi, Mounted, RuntimeContext } from "../context.ts";
import { isRecord } from "../guards.ts";
import type { EngineJob, JobHandler, WorkerSubscription } from "../host.ts";
import { workerJobType, workerTimeoutMs, type Worker } from "../manifest.ts";
import { type DecisionEvaluator, type LlmRuntime, runLlmJob } from "./llm.ts";
import { runInJobContext } from "../execContext.ts";
import type { JobExecContext } from "../execContext.ts";
import { readLineage } from "../lineage.ts";
import { LineageStore } from "./lineage-store.ts";
import { readModelRegistry, rollupRegistry } from "../read-model.ts";
import { registerCanonicalProjections } from "./canonical-projections.ts";
import { InstanceStateStore } from "./instance-state-store.ts";
import { OpenUserTasksStore } from "./open-user-tasks-store.ts";
import { defaultScheduler, schedulerClock, type SchedulerDeps } from "./scheduler.ts";

/** The subset of the engine SDK the LLM decision-rails need: evaluate a DMN decision,
 *  whose `output` comes back as a JSON string (the orchestration-cluster contract). */
interface DecisionCapableSdk {
  evaluateDecision(input: {
    decisionDefinitionId: string;
    variables: Record<string, unknown>;
  }): Promise<{ output?: unknown }>;
}

/** Adapt an engine SDK client into the LLM module's `DecisionEvaluator`, parsing the
 *  decision's JSON-string `output` into the value fed back to the LLM job. Validates the
 *  SDK shape and adds decision context to a parse failure rather than surfacing a raw
 *  "is not a function" / `JSON.parse` error. */
export function sdkDecisionEvaluator(sdk: unknown): DecisionEvaluator {
  return async (decisionId, variables) => {
    if (!hasDecisionCapableSdk(sdk)) {
      throw new Error(
        `llm worker: the engine SDK does not support evaluateDecision ` +
          `(needed for decision rails "${decisionId}")`,
      );
    }
    const res = await sdk.evaluateDecision({ decisionDefinitionId: decisionId, variables });
    const out = res?.output;
    if (typeof out !== "string") return out;
    try {
      return JSON.parse(out);
    } catch {
      throw new Error(
        `llm worker: decision "${decisionId}" returned unparseable JSON output: ${out.slice(0, 300)}`,
      );
    }
  };
}

function hasDecisionCapableSdk(sdk: unknown): sdk is DecisionCapableSdk {
  return isRecord(sdk) && typeof sdk.evaluateDecision === "function";
}

/**
 * A handler as authored by an app: the job plus the injected app API.
 *
 * Both type parameters are optional:
 *   - `In`  types `job.variables` (the process variables the job carries).
 *   - `Out` types the completion **variables map** the handler returns to the engine.
 * Each defaults to an open `Record<string, unknown>`, so `AppJobHandler`,
 * `AppJobHandler<In>`, and `AppJobHandler<In, Out>` are all valid.
 *
 * The bound is `extends object` (not `Record<string, unknown>`) so a plain `interface In {…}`
 * / `interface Out {…}` can be supplied — interfaces have no implicit index signature and so
 * don't satisfy a `Record` bound. The looser bound means `Out` is not *forced* to be a plain
 * variables map at the type level; authors are expected to return a JSON-object of completion
 * variables (not a `Date`, `Map`, array, etc.), which is what the engine sends on job
 * completion. Both parameters are erased at runtime — they only shape authoring-time types.
 */
export type AppJobHandler<In extends object = Record<string, unknown>, Out extends object = Record<string, unknown>> = (
  job: EngineJob<In>,
  app: AppApi,
) => Promise<Out | void> | Out | void;

function isAppJobHandler(value: unknown): value is AppJobHandler {
  return typeof value === "function";
}

/**
 * Hand a handler an {@link AppApi} whose `log` is bound to the job's correlation context, so every
 * line the handler emits self-tags with `{ jobKey, jobType, processInstanceKey, elementId }` without
 * the author threading it. Undefined fields (e.g. a job dispatched without an instance) are omitted
 * so the bound context stays clean. The rest of the API is shared by reference — only `log` is
 * per-job.
 */
function withJobLog(app: AppApi, job: EngineJob): AppApi {
  const bindings: Record<string, unknown> = { jobKey: job.jobKey, jobType: job.jobType };
  if (job.processInstanceKey !== undefined) bindings.processInstanceKey = job.processInstanceKey;
  if (job.elementId !== undefined) bindings.elementId = job.elementId;
  return { ...app, log: app.log.child(bindings) };
}

/**
 * Build the ambient {@link JobExecContext} a worker runs its handler within. Beyond the
 * instance/element/jobType used for write-provenance, it resolves the lineage
 * `rootRequestKey` (issue #254): the job's own `_urban.lineage` envelope root when present,
 * else the instance's own key — so an instance with no envelope is treated as a root and any
 * instance/message its handler spawns inherits that root with `causedByInstanceKey` set.
 */
function jobExecContext(job: EngineJob, jobType: string): JobExecContext {
  return {
    instanceKey: job.processInstanceKey,
    elementId: job.elementId,
    jobType,
    rootRequestKey: readLineage(job.variables)?.rootRequestKey ?? job.processInstanceKey,
  };
}

/**
 * Build the framework lineage projection store over the app's DEFAULT data source, or `undefined`
 * when the app configures none. The store records the `_urban.lineage` edge every activated job
 * reveals (issue #254), so intent→progress lineage materialises for free — but it is a sidecar on
 * the app's own source (like write-provenance), so an app with no datasource simply records
 * nothing. Absent- and error-safe: any failure to provision degrades to no lineage recording, never
 * a failed worker mount.
 */
function tryLineageStore(app: AppApi, log: RuntimeContext["host"]["log"]): LineageStore | undefined {
  if (!app.data.hasDefaultSource()) {
    // No default data source configured at all — lineage is a sidecar on the app's own source, so
    // this is the expected absent case (like write-provenance): record nothing, silently.
    log("debug", "lineage: no default data source; lineage recording disabled");
    return undefined;
  }
  try {
    const source = app.data.source();
    const store = new LineageStore(source.db);
    store.ensureSchema();
    return store;
  } catch (err) {
    // A default IS configured but resolving or provisioning it failed — a missing named source
    // (`no such data source`) or a schema/DB error. That is a genuine fault, not the absent case,
    // so surface it at `warn` rather than disguising it as "no source".
    log("warn", "lineage: failed to provision projection store; lineage recording disabled", { error: String(err) });
    return undefined;
  }
}

/**
 * Apply every managed rollup VIEW registered in the process-wide `rollupRegistry` (ADR 0065, #468) to
 * the app's DEFAULT data source, in dependency order (a composed rollup after the rollup it reads).
 * Mirrors {@link tryProvisionReadModelViews}: empty until a sibling task registers a rollup, and
 * absent-/error-safe so a missing datasource or a VIEW-provisioning failure never breaks a worker mount.
 */
function tryProvisionRollupViews(app: AppApi, log: RuntimeContext["host"]["log"]): void {
  if (rollupRegistry.all().length === 0) return;
  if (!app.data.hasDefaultSource()) {
    log("debug", "rollups: no default data source; managed VIEW provisioning skipped");
    return;
  }
  try {
    rollupRegistry.ensureViews(app.data.source().db);
  } catch (err) {
    log("warn", "rollups: failed to provision managed VIEWs", { error: String(err) });
  }
}

/**
 * Apply every managed read-model VIEW registered in the process-wide `readModelRegistry` to the app's
 * DEFAULT data source (ADR 0065, surface #3). A `defineReadModel(...)` declaration compiles to a
 * managed SQLite VIEW; provisioning it here — the same per-source boot path `tryLineageStore` uses —
 * means an app (or a canonical-projection sidecar) that registers a read model gets its VIEW created
 * for free, with no hand-written migration. The registry is empty until a sibling task registers into
 * it, so this is a silent no-op in the base framework. Absent- and error-safe like lineage: an app
 * with no datasource provisions nothing, and a VIEW-provisioning failure never breaks a worker mount.
 */
function tryProvisionReadModelViews(app: AppApi, log: RuntimeContext["host"]["log"]): void {
  if (readModelRegistry.all().length === 0) return;
  if (!app.data.hasDefaultSource()) {
    log("debug", "read-models: no default data source; managed VIEW provisioning skipped");
    return;
  }
  try {
    readModelRegistry.ensureViews(app.data.source().db);
  } catch (err) {
    log("warn", "read-models: failed to provision managed VIEWs", { error: String(err) });
  }
}

/**
 * Provision the canonical engine-truth projection sidecars (ADR 0065, proposal point #1) on the app's
 * DEFAULT data source — `_urban_open_user_tasks` and `_urban_instance_state`, the sources a read model
 * `EXISTS`-derives its status edges from. Exactly the per-source boot path `tryLineageStore` uses: an
 * app with no datasource provisions nothing, and a schema failure degrades to no projection tables
 * rather than a failed worker mount. The DSL projection-name registration is done unconditionally by
 * the caller (so read models compile even without a datasource); this only creates the physical tables.
 */
function tryProvisionCanonicalProjections(app: AppApi, log: RuntimeContext["host"]["log"]): void {
  if (!app.data.hasDefaultSource()) {
    log("debug", "canonical-projections: no default data source; projection tables not provisioned");
    return;
  }
  try {
    const { db } = app.data.source();
    new OpenUserTasksStore(db).ensureSchema();
    new InstanceStateStore(db).ensureSchema();
  } catch (err) {
    log("warn", "canonical-projections: failed to provision projection tables", { error: String(err) });
  }
}

/** Record an activated job's lineage edge, never letting a projection write break the job. */
function recordJobLineage(store: LineageStore, job: EngineJob, log: RuntimeContext["host"]["log"]): void {
  try {
    store.recordFromJob(job);
  } catch (err) {
    log("warn", "lineage: failed to record job edge", { jobType: job.jobType, error: String(err) });
  }
}

/**
 * Resolve a handler for `jobType` from a loaded module, in priority order:
 *   1. `handlers[jobType]`            (a map keyed by job type — the multi-type module case)
 *   2. a named export matching jobType (or its last dotted segment)
 *   3. `default` (when it is a function)
 */
export function resolveHandler(
  mod: Record<string, unknown>,
  jobType: string,
): AppJobHandler | undefined {
  const map = isRecord(mod.handlers) ? mod.handlers : undefined;
  if (map && isAppJobHandler(map[jobType])) return map[jobType];
  const seg = jobType.includes(".") ? jobType.slice(jobType.lastIndexOf(".") + 1) : jobType;
  if (isAppJobHandler(mod[jobType])) return mod[jobType];
  if (map && isAppJobHandler(map[seg])) return map[seg];
  if (isAppJobHandler(mod[seg])) return mod[seg];
  if (isAppJobHandler(mod.default)) return mod.default;
  return undefined;
}

export interface WorkersHandle extends Mounted {
  readonly jobTypes: string[];
}

/** Default real-time bound on how long the workers module's `stop()` awaits in-flight handlers
 *  (issue #449). A handler stalled on a promise that ignores cancellation must not wedge app teardown
 *  forever. */
export const DEFAULT_WORKER_SETTLE_TIMEOUT_MS = 30_000;

/**
 * Raised by the workers module's `stop()` when in-flight handlers did not settle within the real-time
 * deadline (issue #449). Those handlers are still alive and may still use `app.data`/`app.engine`, so
 * the runtime must NOT close the data layer or the engine underneath them: it propagates this failure
 * from `app.stop()` and keeps its teardown state so the caller can retry.
 */
export class WorkerSettlementError extends Error {
  /** `options.message` overrides the default text so every settlement seam (the workers module, an
   *  engine client's bounded close) reports incomplete settlement through this ONE type — the runtime
   *  keys its fail-closed teardown on it, so any other error is treated as terminal. */
  constructor(timeoutMs: number, pending: number, options?: { message?: string }) {
    super(
      options?.message ??
        `workers stop() timed out after ${timeoutMs}ms with ${pending} handler(s) still in flight ` +
          "(a worker handler stalled on work that ignores cancellation?); resources were NOT released",
    );
    this.name = "WorkerSettlementError";
  }
}

export interface MountWorkersOptions {
  /** Real-time bound for `stop()`'s handler settlement. Defaults to {@link DEFAULT_WORKER_SETTLE_TIMEOUT_MS}. */
  settleTimeoutMs?: number;
}

/** Load handler modules and register a push worker per declared worker. */
export async function mountWorkers(
  ctx: RuntimeContext,
  app: AppApi,
  sched: SchedulerDeps = defaultScheduler(),
  opts: MountWorkersOptions = {},
): Promise<WorkersHandle> {
  const settleTimeoutMs = opts.settleTimeoutMs ?? DEFAULT_WORKER_SETTLE_TIMEOUT_MS;
  const decls = ctx.manifest.workers ?? [];
  const subs: WorkerSubscription[] = [];
  const jobTypes: string[] = [];

  // Bind the app clock/`wait` seam to the injected scheduler, so a handler's time-bounded
  // work (poll loops, backoff, budgets) sources `now`/`wait` from the same clock that drives
  // the engine's timers and the other background loops. Under the test kit that is the
  // virtual clock, so `advanceTime()` bounds the loop instead of it burning real wall-time;
  // in production it is the live scheduler (real timers) — no behavior change. Mirrors how
  // `mountTriggers`/`mountInstanceTracking` receive the same seam.
  //
  // Shutdown lifecycle (issue #449): `stop()` aborts `stopping`, and the app clock's `wait()` is
  // bound to it (composed with any scheduler shutdown signal) so a handler parked on a virtual-clock
  // wait unwinds at teardown instead of wedging `stop()` on a timer no one will advance.
  const stopping = new AbortController();
  // Delegate through the original object rather than spreading it: a class-based SchedulerDeps keeps
  // its methods on the prototype and relies on `this`, both of which a spread would lose.
  const clock = schedulerClock({
    setTimer: (fn, delayMs) => sched.setTimer(fn, delayMs),
    clearTimer: (handle) => sched.clearTimer(handle),
    now: () => sched.now(),
    signal: sched.signal ? AbortSignal.any([sched.signal, stopping.signal]) : stopping.signal,
  });
  const clockedApp: AppApi = { ...app, now: clock.now, wait: clock.wait };

  // Active handler invocations (issue #449). A worker subscription's `unsubscribe()` only stops
  // NEW deliveries; a handler already running keeps using `app.data`/`app.engine`. `stop()` awaits
  // every active handler to settlement so the app's teardown can only close the data layer and the
  // engine underneath a handler AFTER it finished — never while it is mid-flight. A handler that
  // itself triggers the app's teardown (and so awaits this `stop()`) is excluded via the host's async
  // store, otherwise `stop()` would dead-await the handler that is awaiting it. EVERY handler awaiting
  // `stop()` is recorded in `stopAwaiters` (not only the current caller), and a settle pass already
  // mid-await is woken to re-filter whenever one joins — so two handlers that each stop, or an
  // external stop whose wait includes a handler that later stops, never await each other.
  //
  // Hosts without `createAsyncStore` cannot tell a handler-initiated stop from an external one. Their
  // policy is the same real-time deadline every stop() has: the wait is bounded, and on expiry stop()
  // rejects with {@link WorkerSettlementError} (fail closed — the runtime keeps the data layer and the
  // engine open) instead of hanging.
  const active = new Set<Promise<unknown>>();
  // Unsubscribe drains, started once by the first stop() and shared by every retry.
  let drains: Promise<void>[] | undefined;
  const subDone: boolean[] = [];
  const stopAwaiters = new Set<Promise<unknown>>();
  // Self-stop exclusions added by stop(), each retired when ITS caller's enclosing teardown ends.
  const selfExcluded = new Set<Promise<unknown>>();
  const wakes = new Set<() => void>();
  const ownStore = ctx.host.createAsyncStore?.<{ own?: Promise<unknown> }>();
  // Which subscription (index into `subs`) each active handler was delivered by, so stop() exempts
  // only the unsubscribe drains that are blocked on a self-stopping handler of THAT subscription.
  const activeSub = new Map<Promise<unknown>, number>();
  const track = <R>(subIdx: number, run: () => R | Promise<R>): Promise<R> => {
    // A delivery that lands after stop() began is rejected (the job fails back to the engine for
    // redelivery) instead of running: stop() may exempt a self-stopping handler's still-draining
    // subscription, and the app tears down data/engine underneath anything started now.
    if (stopping.signal.aborted) return Promise.reject(new Error("workers stopping: delivery rejected"));
    const slot: { own?: Promise<unknown> } = {};
    // An async IIFE runs `run` synchronously (no extra tick before the handler starts) while
    // normalising a sync throw into a rejection.
    const p = (async () => (ownStore ? ownStore.run(slot, run) : run()))();
    slot.own = p;
    active.add(p);
    activeSub.set(p, subIdx);
    const forget = () => {
      active.delete(p);
      activeSub.delete(p);
      stopAwaiters.delete(p);
      selfExcluded.delete(p);
    };
    p.then(forget, forget);
    return p;
  };

  // The framework lineage projection (issue #254): each activated job records the `_urban.lineage`
  // edge its instance carries, so intent→progress lineage materialises for free. Absent when the
  // app configures no default data source.
  const lineageStore = tryLineageStore(app, ctx.host.log);

  // The framework read-model VIEWs (ADR 0065): apply every registered managed VIEW to the app's
  // default data source, the same per-source boot path lineage uses. A no-op until a sibling task
  // registers a read model into `readModelRegistry`.
  //
  // Register the canonical engine-truth projections (`urban_open_user_tasks`, `urban_instance_state`)
  // FIRST and unconditionally: a read model's managed VIEW resolves each projection name to its
  // physical `_urban_` table at DDL-compile time, so the name→table mapping must exist before
  // `tryProvisionReadModelViews` compiles any VIEW that `EXISTS`-references a projection. Then
  // provision the projection tables per source (absent-safe), and finally the read-model VIEWs.
  registerCanonicalProjections();
  tryProvisionCanonicalProjections(app, ctx.host.log);
  // Rollup VIEWs (ADR 0065, #468) BEFORE the read-model VIEWs: a read model's key-correlated rollup
  // lookup `LEFT JOIN`s a rollup's `*_counts` VIEW, and a composed rollup reads another rollup's VIEW,
  // so every rollup VIEW (in dependency order) must exist before any dependent VIEW compiles.
  tryProvisionRollupViews(app, ctx.host.log);
  tryProvisionReadModelViews(app, ctx.host.log);

  // Cache module loads so a multi-type handler module is imported once.
  const moduleCache = new Map<string, Record<string, unknown>>();
  const joinRoot = (p: string): string =>
    p.startsWith("/") ? p : `${ctx.root.replace(/\/+$/, "")}/${p.replace(/^\/+/, "")}`;
  const loadModule = async (path: string): Promise<Record<string, unknown>> => {
    const key = joinRoot(path);
    const cached = moduleCache.get(key);
    if (cached) return cached;
    const mod = await ctx.host.importModule(key);
    moduleCache.set(key, mod);
    return mod;
  };

  for (const decl of decls) {
    const jobType = workerJobType(decl);
    if (!jobType) continue;
    // Connector-backed workers (a `connector` field, no handler/llm) are mounted
    // separately by mountConnectors — skip them here silently so they don't trip
    // the "neither handler nor llm" warning below on every startup.
    if (decl.connector) continue;
    if (!decl.handler) {
      // LLM-backed worker (schema `oneOf` handler|llm): synthesise a handler that runs
      // the job through the bound LLM (and optional decision rails) instead of loading a
      // handler module. A declared-but-unknown binding is a manifest error → fail loudly.
      if (!decl.llm) {
        ctx.host.log("warn", "skipping worker: neither a handler nor an llm binding declared", {
          jobType,
        });
        continue;
      }
      const binding = (ctx.manifest.llm ?? {})[decl.llm];
      if (!binding) {
        throw new Error(
          `worker "${jobType}" references unknown llm binding "${decl.llm}" ` +
            `(no llm["${decl.llm}"] in the manifest)`,
        );
      }
      const rt: LlmRuntime = {
        env: (n) => app.env(n),
        evaluateDecision: app.sdk ? sdkDecisionEvaluator(app.sdk) : undefined,
      };
      const subIdx = subs.length;
      const wrapped: JobHandler = (job) =>
        track(subIdx, () => {
          if (lineageStore) recordJobLineage(lineageStore, job, ctx.host.log);
          return runInJobContext(
            jobExecContext(job, jobType),
            () => runLlmJob(job.variables, binding, rt),
          );
        });
      const sub = await ctx.engine.registerWorker(jobType, wrapped, {
        workerName: `${ctx.manifest.id}:${jobType}`,
        // The declared job lock timeout (issue #596) — absent ⇒ the engine/SDK default.
        timeoutMs: workerTimeoutMs(decl),
      });
      subs.push(sub);
      jobTypes.push(jobType);
      ctx.host.log("info", "llm worker registered", { jobType, llm: decl.llm });
      continue;
    }
    const mod = await loadModule(decl.handler);
    const handler = resolveHandler(mod, jobType);
    if (!handler) {
      throw new Error(
        `worker "${jobType}": ${decl.handler} exports no handler for it ` +
          `(expected handlers["${jobType}"], a named export, or a default function)`,
      );
    }
    const subIdx = subs.length;
    const wrapped: JobHandler = (job) =>
      track(subIdx, () => {
        if (lineageStore) recordJobLineage(lineageStore, job, ctx.host.log);
        return runInJobContext(
          jobExecContext(job, jobType),
          () => handler(job, withJobLog(clockedApp, job)),
        );
      });
    const sub = await ctx.engine.registerWorker(jobType, wrapped, {
      workerName: `${ctx.manifest.id}:${jobType}`,
      // The declared job lock timeout (issue #596) — absent ⇒ the engine/SDK default.
      timeoutMs: workerTimeoutMs(decl),
    });
    subs.push(sub);
    jobTypes.push(jobType);
    ctx.host.log("info", "worker registered", { jobType, handler: decl.handler });
  }

  return {
    name: "workers",
    jobTypes,
    async stop() {
      // Establish cancellation and self-stop bookkeeping BEFORE draining the subscriptions: an SDK
      // unsubscribe (`stopGracefully`) awaits its active handlers, so a handler waiting on this abort
      // or on this very stop would otherwise wedge the unsubscribe outside the settlement deadline.
      // Exclude the caller's own handler (a handler-initiated app stop) so this never dead-awaits
      // itself (issue #449).
      stopping.abort(new Error("workers stopping"));
      // A handler that calls stop() synchronously runs before `track` has published its promise
      // into the slot, so capture the slot now and read `own` after yielding one microtask.
      const ownSlot = ownStore?.current();
      await Promise.resolve();
      const own = ownSlot?.own;
      // The exclusion lives until this caller's ENCLOSING app teardown ends (`retire()`), not just this call:
      // after this stop() returns the self-stopper goes on to await the rest of teardown (e.g. an
      // engine close that awaits OTHER handlers), so re-awaiting it from a sibling self-stopper's
      // still-running stop() would form a cycle. retire() then drops it on success AND failure, so a
      // later external retry awaits a still-live handler instead of skipping it.
      if (own !== undefined && active.has(own) && !stopAwaiters.has(own)) {
        stopAwaiters.add(own);
        selfExcluded.add(own);
        for (const wake of [...wakes]) wake();
      }
      // Graceful unsubscribe on exit (defensive against the Falcon dead-subscriber stall), started
      // now and awaited inside the bounded wait below. Its drain is complete once every handler it
      // could be awaiting has settled; while a self-stopping handler is still running, the drain
      // necessarily awaits it, so it is not re-awaited here.
      // Memoised per subscription across stop() calls: a retry after a settlement timeout must keep
      // awaiting the ORIGINAL drain (a repeated `unsubscribe()` may return at once while the first
      // drain is still awaiting its handlers), never a fresh one that settles early.
      drains ??= subs.map((sub, i) => {
        const done = () => {
          subDone[i] = true;
        };
        // Started synchronously (as before); a sync throw becomes a settled drain, not a crash.
        return (async () => sub.unsubscribe())().then(done, done);
      });
      const unsubscribes = drains;
      // A subscription's drain may be skipped only while it awaits one of its OWN self-stopping
      // handlers; every other subscription's unsubscribe stays inside the settlement deadline.
      const exempt = (i: number) =>
        [...active].some((p) => stopAwaiters.has(p) && activeSub.get(p) === i);
      const outstanding = () => unsubscribes.filter((_, i) => !subDone[i] && !exempt(i));
      const unsettled = () => [...active].filter((p) => !stopAwaiters.has(p));
      let timer: ReturnType<typeof setTimeout> | undefined;
      let expired = false;
      const deadline = new Promise<void>((resolve) => {
        timer = setTimeout(() => {
          expired = true;
          resolve();
        }, settleTimeoutMs);
      });
      try {
        for (;;) {
          const pending = unsettled();
          const draining = outstanding();
          if (pending.length === 0 && draining.length === 0) return;
          if (expired) {
            throw new WorkerSettlementError(settleTimeoutMs, Math.max(pending.length, 1));
          }
          let wake!: () => void;
          const woken = new Promise<void>((resolve) => {
            wake = resolve;
          });
          wakes.add(wake);
          try {
            await Promise.race([
              pending.length > 0 ? Promise.allSettled(pending) : Promise.allSettled(draining),
              woken,
              deadline,
            ]);
          } finally {
            wakes.delete(wake);
          }
        }
      } finally {
        clearTimeout(timer);
      }
    },
    retire() {
      // Per caller: drop only the exclusion of the handler whose own app teardown just ended (read
      // from the async store, which follows that teardown's await chain). A sibling self-stopper or
      // an overlapping external stop still in flight must not keep this handler excluded once it
      // has caught its failure and resumed work.
      const own = ownStore?.current()?.own;
      if (own === undefined || !selfExcluded.has(own)) return;
      selfExcluded.delete(own);
      stopAwaiters.delete(own);
    },
    selfStopping() {
      const own = ownStore?.current()?.own;
      return own !== undefined && selfExcluded.has(own);
    },
    settled: () => active.size === 0,
    describe: () => ({ jobTypes }),
  };
}
