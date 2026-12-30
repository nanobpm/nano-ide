import { test } from "node:test";
import assert from "node:assert/strict";
import type { WaitStateTypeFilterProperty } from "@nanobpm/engine-wasm/readmodel-types";
import { type AgentInstanceMetrics, type CompleteFailure, ENGINE_CLIENT_METHODS, paginate, PROCESS_INSTANCE_STATES } from "../core/host.ts";
import { isRecord } from "../core/guards.ts";
import { measuringFetch } from "./transport-metrics.ts";
import type { HttpResponseMetrics } from "./transport-metrics.ts";
import {
  agentHistorySearchRequest,
  agentInstanceSearchRequest,
  createOcaEngineClient,
  jobSearchRequest,
  normalizeProcessInstanceState,
  normalizeElementInstanceState,
  normalizeWaitStateType,
  processInstanceSearchRequest,
  requireProcessInstanceKey,
  SdkEngineClient,
  splitUserTaskVariableFilter,
  userTaskSearchRequest,
  variableSearchRequest,
  type OcaActivatedJob,
  type OcaClient,
  type OcaJobWorker,
  type OcaJobWorkerConfig,
} from "./nanosdk.ts";
import { BpmnError } from "../core/host.ts";
import { requireVar } from "../core/required-vars.ts";
import { WorkerSettlementError } from "../core/modules/workers.ts";
import { RETRY_LATER_UNTIL_VARIABLE, RetryLaterError } from "../core/retry-later.ts";
import { SearchFilterValidationError } from "../core/search-filter-error.ts";
import {
  assertDeployedWaitStateType,
  DEPLOYED_WAIT_STATE_TYPES,
  UnsupportedWaitStateTypeError,
} from "../core/host.ts";
import { __resetExecStoreForTests, installExecStore, runInJobContext } from "../core/execContext.ts";
import { readLineage } from "../core/lineage.ts";
import { createNodeHost } from "../adapters/node.ts";

/** A fake oca-js client that records calls and lets a test drive its job worker. */
function fakeSdkClient(overrides: Partial<OcaClient> = {}): OcaClient & {
  calls: string[];
  deployments: File[][];
  workers: {
    cfg: OcaJobWorkerConfig;
    started: number;
    stopped: number;
    dispatch: (job: OcaActivatedJob) => Promise<unknown> | unknown;
  }[];
  closed: number;
} {
  const calls: string[] = [];
  const deployments: File[][] = [];
  const workers: {
    cfg: OcaJobWorkerConfig;
    started: number;
    stopped: number;
    dispatch: (job: OcaActivatedJob) => Promise<unknown> | unknown;
  }[] = [];
  let closed = 0;

  const client: OcaClient & {
    calls: string[];
    deployments: File[][];
    workers: typeof workers;
    closed: number;
  } = {
    calls,
    deployments,
    workers,
    get closed() {
      return closed;
    },
    async createDeployment(input) {
      calls.push("createDeployment");
      deployments.push(input.resources);
      return { deployments: input.resources.map((_, i) => ({ i })) };
    },
    async createProcessInstance(input) {
      calls.push("createProcessInstance");
      return { processInstanceKey: 99, variables: input.variables };
    },
    async cancelProcessInstance(input) {
      calls.push("cancelProcessInstance");
      return { ...input };
    },
    async publishMessage(input) {
      calls.push("publishMessage");
      return { key: 1, ...input };
    },
    async searchUserTasks() {
      calls.push("searchUserTasks");
      return { items: [] };
    },
    async searchProcessInstances() {
      calls.push("searchProcessInstances");
      return { items: [] };
    },
    async searchElementInstances() {
      calls.push("searchElementInstances");
      return { items: [] };
    },
    async searchElementInstanceWaitStates() {
      calls.push("searchElementInstanceWaitStates");
      return { items: [] };
    },
    async getElementInstance() {
      calls.push("getElementInstance");
      return {};
    },
    async searchIncidents() {
      calls.push("searchIncidents");
      return { items: [] };
    },
    async searchVariables() {
      calls.push("searchVariables");
      return { items: [] };
    },
    async searchUserTaskEffectiveVariables() {
      calls.push("searchUserTaskEffectiveVariables");
      return { items: [] };
    },
    async searchJobs() {
      calls.push("searchJobs");
      return { items: [] };
    },
    async getProcessDefinitionXml() {
      calls.push("getProcessDefinitionXml");
      return "";
    },
    async searchAgentInstances() {
      calls.push("searchAgentInstances");
      return { items: [] };
    },
    async searchAgentInstanceHistory() {
      calls.push("searchAgentInstanceHistory");
      return { items: [] };
    },
    async getAgentInstance() {
      calls.push("getAgentInstance");
      return {};
    },
    async resolveIncident(input) {
      calls.push("resolveIncident");
      return { ...input };
    },
    async updateJob(input) {
      calls.push("updateJob");
      return { ...input };
    },
    async createElementInstanceVariables(input) {
      calls.push("createElementInstanceVariables");
      return { ...input };
    },
    async completeUserTask() {
      calls.push("completeUserTask");
      return {};
    },
    async getFormByKey() {
      calls.push("getFormByKey");
      return {};
    },
    createJobWorker(cfg) {
      calls.push("createJobWorker");
      const rec = { cfg, started: 0, stopped: 0, dispatch: cfg.jobHandler };
      workers.push(rec);
      const worker: OcaJobWorker = {
        start() {
          rec.started++;
        },
        stop() {
          rec.stopped++;
        },
      };
      // The real nano-sdk starts the worker itself after async transport detection
      // (autoStart defaults on). Model that here so the adapter must NOT call start().
      if (cfg.autoStart !== false) worker.start();
      return worker;
    },
    close() {
      closed++;
    },
    ...overrides,
  };
  return client;
}

test("requireProcessInstanceKey coerces and rejects empties", () => {
  assert.equal(requireProcessInstanceKey(42), "42");
  assert.equal(requireProcessInstanceKey("k"), "k");
  assert.throws(() => requireProcessInstanceKey(null), /missing processInstanceKey/);
  assert.throws(() => requireProcessInstanceKey(""), /missing processInstanceKey/);
});

test("deployResources builds web Files and calls createDeployment", async () => {
  const client = fakeSdkClient();
  const engine = new SdkEngineClient(client);
  const res = await engine.deployResources([
    { name: "a.bpmn", content: "<x/>", contentType: "text/xml" },
    { name: "b.form", content: "{}", contentType: "application/json" },
  ]);
  assert.deepEqual(res, { deployed: 2 });
  assert.equal(client.deployments.length, 1);
  const [f0, f1] = client.deployments[0];
  assert.ok(f0 instanceof File);
  assert.equal(f0.name, "a.bpmn");
  assert.equal(f0.type, "text/xml");
  assert.equal(await f0.text(), "<x/>");
  assert.equal(f1.name, "b.form");
});

test("createInstance routes through the SDK and coerces the key", async () => {
  const client = fakeSdkClient();
  const engine = new SdkEngineClient(client);
  const res = await engine.createInstance({ processDefinitionId: "p", variables: { a: 1 } });
  assert.equal(res.processInstanceKey, "99");
  // Caller variables are preserved (the SDK also auto-threads a `_urban.lineage` envelope, tested below).
  assert.equal(res.variables?.a, 1);
  assert.ok(client.calls.includes("createProcessInstance"));
});

test("createInstance returns the started definition's identity (key, id, version)", async () => {
  // The create response names exactly which deployed definition version the instance runs; the
  // seam must surface it (normalized through the same presence rule as the search snapshot) so a
  // caller need not race an eventually consistent search to learn it.
  const client = fakeSdkClient({
    createProcessInstance: async () => ({
      processInstanceKey: 99,
      processDefinitionKey: 2251799813685249,
      processDefinitionId: " order ",
      processDefinitionVersion: 3,
    }),
  });
  const engine = new SdkEngineClient(client);
  const res = await engine.createInstance({ processDefinitionId: "order" });
  assert.deepEqual(res, {
    processInstanceKey: "99",
    processDefinitionKey: "2251799813685249",
    processDefinitionId: "order",
    processDefinitionVersion: 3,
    variables: undefined,
  });
});

test("createInstance omits definition identity fields the engine leaves blank or malformed", async () => {
  const client = fakeSdkClient({
    createProcessInstance: async () => ({
      processInstanceKey: "99",
      processDefinitionKey: "  ",
      processDefinitionId: "",
      processDefinitionVersion: "3", // not a number → omitted, never coerced
    }),
  });
  const engine = new SdkEngineClient(client);
  const res = await engine.createInstance({ processDefinitionId: "order" });
  assert.deepEqual(res, { processInstanceKey: "99", variables: undefined });
});

test("createInstance throws when the SDK response omits the instance key", async () => {
  const client = fakeSdkClient({
    createProcessInstance: async () => ({ variables: { ok: true } }),
  });
  const engine = new SdkEngineClient(client);
  await assert.rejects(
    () => engine.createInstance({ processDefinitionId: "p" }),
    /missing processInstanceKey/,
  );
});

test("cancelInstance routes through the SDK", async () => {
  let seen: { processInstanceKey: string | number } | undefined;
  const client = fakeSdkClient({
    cancelProcessInstance: async (input) => {
      seen = input;
      return {};
    },
  });
  const engine = new SdkEngineClient(client);
  await engine.cancelInstance({ processInstanceKey: "pi-7" });
  assert.deepEqual(seen, { processInstanceKey: "pi-7" });
  assert.ok(client.calls.includes("cancelProcessInstance") || seen !== undefined);
});

test("publishMessage defaults correlationKey and auto-threads lineage onto variables", async () => {
  let seen: Record<string, unknown> | undefined;
  const client = fakeSdkClient({
    publishMessage: async (input) => {
      seen = input;
      return {};
    },
  });
  const engine = new SdkEngineClient(client);
  await engine.publishMessage({ name: "m" });
  assert.equal(seen?.name, "m");
  assert.equal(seen?.correlationKey, "");
  // With no ambient job context this is a top-level publish: a fresh root envelope is minted.
  const env = readLineage(seen?.variables);
  assert.ok(env, "a lineage envelope is threaded onto the message variables");
  assert.equal(env?.causedByInstanceKey, undefined);
});

test("searchUserTasks passes zero-wait consistency and maps items", async () => {
  let consistency: unknown;
  let input: { filter?: Record<string, unknown> } | undefined;
  const client = fakeSdkClient({
    searchUserTasks: async (i, c) => {
      input = i;
      consistency = c;
      return {
        items: [
          { userTaskKey: 7, elementId: "task_a", variables: { x: 1 } },
          { key: "" }, // keyless → skipped
          { userTaskKey: "8" },
        ],
      };
    },
  });
  const engine = new SdkEngineClient(client);
  const tasks = await engine.searchUserTasks({ processInstanceKey: "pi" });
  assert.deepEqual(consistency, { consistency: { waitUpToMs: 0 } });
  // The adapter forwards the caller's filter verbatim and no longer injects a lifecycle
  // state (#252): the search is unfiltered by state unless the caller opts in, so the
  // taskInbox surface — not the adapter — owns the open-only (CREATED) policy. Assert
  // individual fields so the check is independent of key insertion order.
  assert.equal(input?.filter?.state, undefined, "no state is injected when the caller passes none");
  assert.equal(input?.filter?.processInstanceKey, "pi");
  assert.deepEqual(tasks, [
    { userTaskKey: "7", elementId: "task_a", variables: { x: 1 } },
    { userTaskKey: "8", elementId: undefined },
  ]);
});

test("searchUserTasks forwards a caller-provided lifecycle state filter", async () => {
  let input: { filter?: Record<string, unknown> } | undefined;
  const client = fakeSdkClient({
    searchUserTasks: async (i) => {
      input = i;
      return { items: [] };
    },
  });
  const engine = new SdkEngineClient(client);
  await engine.searchUserTasks({ state: "CREATED", processInstanceKey: "pi" });
  // The caller's `state` reaches the engine unchanged — the adapter neither drops nor
  // overrides it (the taskInbox surface passes `state: "CREATED"` to constrain the inbox).
  assert.equal(input?.filter?.state, "CREATED");
  assert.equal(input?.filter?.processInstanceKey, "pi");
});

test("openUserTasks pins state=CREATED onto the underlying search", async () => {
  let input: { filter?: Record<string, unknown> } | undefined;
  const client = fakeSdkClient({
    searchUserTasks: async (i) => {
      input = i;
      return { items: [{ userTaskKey: 9, elementId: "approve" }] };
    },
  });
  const engine = new SdkEngineClient(client);
  const tasks = await engine.openUserTasks({ processInstanceKey: "pi" });
  // openUserTasks is the safe accessor: it derives from searchUserTasks with state pinned to
  // CREATED, so a completed/canceled task can never surface through it. The caller's other
  // selectors pass through unchanged.
  assert.equal(input?.filter?.state, "CREATED", "openUserTasks pins state=CREATED");
  assert.equal(input?.filter?.processInstanceKey, "pi");
  assert.deepEqual(tasks, [{ userTaskKey: "9", elementId: "approve" }]);
});

test("searchUserTasks surfaces the resolved form linkage", async () => {
  const client = fakeSdkClient({
    searchUserTasks: async () => ({
      items: [
        { userTaskKey: 5, elementId: "approve", formKey: 42 },
        { userTaskKey: 6, elementId: "review", externalFormReference: "https://x/form" },
        { userTaskKey: 7, elementId: "plain", formKey: null, externalFormReference: null },
      ],
    }),
  });
  const engine = new SdkEngineClient(client);
  const tasks = await engine.searchUserTasks();
  assert.deepEqual(tasks, [
    { userTaskKey: "5", elementId: "approve", formKey: "42" },
    { userTaskKey: "6", elementId: "review", externalFormReference: "https://x/form" },
    { userTaskKey: "7", elementId: "plain" },
  ]);
});

test("searchUserTasks normalizes the process-instance key selectors and rejects blank ones", async () => {
  // Guards the selector-normalization defect class: a padded selector (`" 42 "`) must reach the
  // engine trimmed (so it matches the normalized keys the adapter surfaces), a blank/whitespace-only
  // selector must be *rejected* (fail closed, #725 — never dropped into a widened "no filter"),
  // and unrelated selectors must pass through untouched — mirroring `searchProcessInstances`.
  let input: { filter?: Record<string, unknown> } | undefined;
  const client = fakeSdkClient({
    searchUserTasks: async (i) => {
      input = i;
      return { items: [] };
    },
  });
  const engine = new SdkEngineClient(client);
  await engine.searchUserTasks({
    processInstanceKey: " 42 ", // padded → trimmed to "42"
    assignee: "alice", // unrelated selector passes through unchanged
  });
  const filter = input?.filter ?? {};
  assert.equal(filter.processInstanceKey, "42", "padded key selector is trimmed");
  for (const blank of [{ parentProcessInstanceKey: "   " }, { rootProcessInstanceKey: "" }]) {
    await assert.rejects(engine.searchUserTasks({ processInstanceKey: "42", ...blank }), SearchFilterValidationError);
  }
  assert.equal(filter.assignee, "alice", "unrelated selectors pass through unchanged");
});

test("searchUserTasks surfaces the process-instance linkage keys and drops blank ones", async () => {
  // Guards the linkage-output defect class: the three linkage keys the engine reports on a task
  // (processInstanceKey/parentProcessInstanceKey/rootProcessInstanceKey) must be surfaced on the
  // returned `UserTaskSummary`, normalized through the same presence rule — a padded value trimmed,
  // a blank/whitespace-only value omitted rather than surfaced as an empty string.
  const client = fakeSdkClient({
    searchUserTasks: async () => ({
      items: [
        {
          userTaskKey: 1,
          elementId: "a",
          processInstanceKey: 10,
          parentProcessInstanceKey: 20,
          rootProcessInstanceKey: 30,
        },
        {
          userTaskKey: 2,
          elementId: "b",
          processInstanceKey: " 11 ", // padded → trimmed
          parentProcessInstanceKey: "  ", // whitespace-only → omitted
          rootProcessInstanceKey: "", // blank → omitted
        },
      ],
    }),
  });
  const engine = new SdkEngineClient(client);
  const tasks = await engine.searchUserTasks();
  assert.deepEqual(tasks, [
    {
      userTaskKey: "1",
      elementId: "a",
      processInstanceKey: "10",
      parentProcessInstanceKey: "20",
      rootProcessInstanceKey: "30",
    },
    { userTaskKey: "2", elementId: "b", processInstanceKey: "11" },
  ]);
});

test("getForm resolves by formKey and parses the serialized schema", async () => {
  let seen: unknown;
  const schema = { type: "default", schemaVersion: 18, components: [{ type: "textfield", key: "name" }] };
  const client = fakeSdkClient({
    getFormByKey: async (input, c) => {
      seen = { input, c };
      return { formKey: "42", formId: "myForm", version: 3, schema: JSON.stringify(schema) };
    },
  });
  const engine = new SdkEngineClient(client);
  const form = await engine.getForm({ formKey: "42" });
  assert.deepEqual(seen, { input: { formKey: "42" }, c: { consistency: { waitUpToMs: 0 } } });
  assert.deepEqual(form, { formKey: "42", formId: "myForm", version: 3, schema });
});

test("getForm falls back to formId as the key when no formKey is given", async () => {
  let seen: unknown;
  const client = fakeSdkClient({
    getFormByKey: async (input) => {
      seen = input;
      return { schema: JSON.stringify({ type: "default", components: [] }) };
    },
  });
  const engine = new SdkEngineClient(client);
  const form = await engine.getForm({ formId: "myForm" });
  assert.deepEqual(seen, { formKey: "myForm" });
  assert.deepEqual(form?.schema, { type: "default", components: [] });
});

test("getForm falls back to formId when formKey is empty/whitespace, not just absent", async () => {
  // Regression: `formKey ?? formId` treated an empty-string key as present and short-
  // circuited to null, ignoring a valid formId fallback (→ a spurious 204). An empty or
  // whitespace-only identifier must be resolved as *missing*.
  for (const formKey of ["", "   "]) {
    let seen: unknown;
    const client = fakeSdkClient({
      getFormByKey: async (input) => {
        seen = input;
        return { schema: JSON.stringify({ type: "default", components: [] }) };
      },
    });
    const engine = new SdkEngineClient(client);
    const form = await engine.getForm({ formKey, formId: "myForm" });
    assert.deepEqual(seen, { formKey: "myForm" }, `formKey=${JSON.stringify(formKey)} must fall through to formId`);
    assert.deepEqual(form?.schema, { type: "default", components: [] });
  }
});

test("getForm trims a padded identifier before the engine lookup", async () => {
  // Regression: the presence check trimmed only for the emptiness test but forwarded the
  // *untrimmed* value, so a padded `" 42 "` was fetched with the spaces and 404'd.
  let seen: unknown;
  const client = fakeSdkClient({
    getFormByKey: async (input) => {
      seen = input;
      return { schema: JSON.stringify({ type: "default", components: [] }) };
    },
  });
  const engine = new SdkEngineClient(client);
  const form = await engine.getForm({ formKey: "  42  " });
  assert.deepEqual(seen, { formKey: "42" }, "the padded formKey is trimmed before lookup");
  assert.deepEqual(form?.schema, { type: "default", components: [] });
});

test("getForm returns null when no identifier is given or the fetch fails", async () => {
  const throwing = fakeSdkClient({
    getFormByKey: async () => {
      throw new Error("404 not found");
    },
  });
  const engine = new SdkEngineClient(throwing);
  assert.equal(await engine.getForm({}), null);
  assert.equal(await engine.getForm({ formKey: "missing" }), null);
});

test("getForm returns null when the schema is not valid JSON", async () => {
  const client = fakeSdkClient({
    getFormByKey: async () => ({ formKey: "42", schema: "not json" }),
  });
  const engine = new SdkEngineClient(client);
  assert.equal(await engine.getForm({ formKey: "42" }), null);
});

test("getForm's invalid-JSON warning records the formId when only formId is given", async () => {
  const logs: { level: string; message: string; details?: unknown }[] = [];
  const client = fakeSdkClient({
    getFormByKey: async () => ({ formKey: "42", schema: "not json" }),
  });
  const engine = new SdkEngineClient(client, (level, message, details) => {
    logs.push({ level, message, details });
  });
  assert.equal(await engine.getForm({ formId: "myForm" }), null);
  const warn = logs.find((l) => l.message === "getForm: form schema is not valid JSON");
  assert.ok(warn, "invalid-JSON schema is warned");
  // A formId-only caller must not be logged as { formKey: undefined } — the
  // resolved identifier that was actually used (`key`) has to be traceable.
  assert.deepEqual(warn.details, { key: "myForm", formKey: undefined, formId: "myForm" });
});

test("completeUserTask routes through the SDK", async () => {
  let seen: unknown;
  const client = fakeSdkClient({
    completeUserTask: async (input) => {
      seen = input;
      return {};
    },
  });
  const engine = new SdkEngineClient(client);
  await engine.completeUserTask("utk", { done: true });
  assert.deepEqual(seen, { userTaskKey: "utk", variables: { done: true } });
});

test("searchProcessInstances filters by keys ($in) + state with a matching page cap", async () => {
  let seenInput: unknown;
  let seenConsistency: unknown;
  const client = fakeSdkClient({
    searchProcessInstances: async (input, c) => {
      seenInput = input;
      seenConsistency = c;
      return {
        items: [
          { processInstanceKey: 7, state: "TERMINATED" },
          { processInstanceKey: "8", state: "ACTIVE" },
        ],
      };
    },
  });
  const engine = new SdkEngineClient(client);
  const out = await engine.searchProcessInstances({
    processInstanceKeys: ["7", " 8 "], // padded key trimmed in the $in
    state: "TERMINATED",
  });
  assert.deepEqual(seenInput, {
    filter: { state: "TERMINATED", processInstanceKey: { $in: ["7", "8"] } },
    page: { limit: 2 },
  });
  assert.deepEqual(seenConsistency, { consistency: { waitUpToMs: 0 } });
  assert.deepEqual(out, [
    { processInstanceKey: "7", state: "TERMINATED" },
    { processInstanceKey: "8", state: "ACTIVE" },
  ]);
});

test("searchProcessInstances forwards every PROCESS_INSTANCE_STATES value as the engine state filter (issue #747)", async () => {
  const seen: unknown[] = [];
  const client = fakeSdkClient({
    searchProcessInstances: async (input) => {
      seen.push(input);
      return { items: [] };
    },
  });
  const engine = new SdkEngineClient(client);
  for (const state of PROCESS_INSTANCE_STATES) {
    await engine.searchProcessInstances({ state });
  }
  assert.deepEqual(
    seen,
    PROCESS_INSTANCE_STATES.map((state) => ({ filter: { state } })),
  );
});

test("searchProcessInstances with no keys sends no key filter and no page cap", async () => {
  let seenInput: unknown;
  const client = fakeSdkClient({
    searchProcessInstances: async (input) => {
      seenInput = input;
      return { items: [] };
    },
  });
  const engine = new SdkEngineClient(client);
  await engine.searchProcessInstances();
  assert.deepEqual(seenInput, { filter: {} });
});

test("searchProcessInstances skips keyless and unrecognized-state rows", async () => {
  const client = fakeSdkClient({
    searchProcessInstances: async () => ({
      items: [
        { processInstanceKey: "", state: "TERMINATED" }, // keyless → skipped
        { processInstanceKey: 9, state: "MIGRATING" }, // unknown state → skipped
        { processInstanceKey: 10, state: "completed" }, // case-insensitive → mapped
        { processInstanceKey: 11, state: "SUSPENDED" }, // suspended is a real state → mapped (issue #723)
      ],
    }),
  });
  const engine = new SdkEngineClient(client);
  const out = await engine.searchProcessInstances();
  assert.deepEqual(out, [
    { processInstanceKey: "10", state: "COMPLETED" },
    { processInstanceKey: "11", state: "SUSPENDED" },
  ]);
});

test("searchProcessInstancesPage filtered to SUSPENDED keeps the suspended rows and the engine's count (issue #723)", async () => {
  // The #723 regression: a SUSPENDED-filtered paged search returned empty `items` while the
  // engine's `totalItems` was positive, because the row mapper dropped SUSPENDED rows.
  let seenInput: unknown;
  const page = { totalItems: 2, hasMoreTotalItems: false, startCursor: "s", endCursor: "e" };
  const engine = new SdkEngineClient(
    fakeSdkClient({
      searchProcessInstances: async (input) => {
        seenInput = input;
        return {
          items: [
            { processInstanceKey: 21, state: "SUSPENDED" },
            { processInstanceKey: "22", state: "suspended" },
          ],
          page,
        };
      },
    }),
  );
  const out = await engine.searchProcessInstancesPage({ filter: { state: "SUSPENDED" }, page: { limit: 10 } });
  assert.deepEqual(seenInput, { filter: { state: "SUSPENDED" }, page: { limit: 10 } });
  assert.deepEqual(out.items, [
    { processInstanceKey: "21", state: "SUSPENDED" },
    { processInstanceKey: "22", state: "SUSPENDED" },
  ]);
  assert.deepEqual(out.page, page);
  assert.equal(out.items.length, out.page.totalItems, "items agree with the engine's count");
});

test("searchProcessInstances normalizes the parent/root key selectors and rejects blank ones", async () => {
  // Guards the request-mapping defect class for the reduced path's parent/root selectors: a padded
  // selector must be trimmed, a blank/whitespace-only selector must be REJECTED (fail closed, #725)
  // rather than dropped into "no filter" — mirroring `searchUserTasks` (No Drift Surfaces).
  let seenInput: { filter?: Record<string, unknown> } | undefined;
  const client = fakeSdkClient({
    searchProcessInstances: async (input) => {
      seenInput = input;
      return { items: [] };
    },
  });
  const engine = new SdkEngineClient(client);
  await engine.searchProcessInstances({
    parentProcessInstanceKey: " 42 ", // padded → trimmed to "42"
  });
  const filter = seenInput?.filter ?? {};
  assert.equal(filter.parentProcessInstanceKey, "42", "padded parent selector is trimmed");
  await assert.rejects(
    engine.searchProcessInstances({ parentProcessInstanceKey: "42", rootProcessInstanceKey: "   " }),
    SearchFilterValidationError,
  );
  // A selector-only search carries no key `$in` and no page cap.
  assert.deepEqual(seenInput, { filter: { parentProcessInstanceKey: "42" } });
});

test("searchProcessInstances surfaces the parent/root linkage keys and drops blank ones", async () => {
  // Guards the linkage-output defect class: the parent/root keys the engine reports on an instance
  // must be surfaced on the returned `ProcessInstanceSnapshot`, normalized through the same presence
  // rule — a padded value trimmed, a blank/whitespace-only value omitted rather than an empty string.
  const client = fakeSdkClient({
    searchProcessInstances: async () => ({
      items: [
        {
          processInstanceKey: 10,
          state: "ACTIVE",
          parentProcessInstanceKey: 20,
          rootProcessInstanceKey: 30,
        },
        {
          processInstanceKey: " 11 ", // padded → trimmed
          state: "COMPLETED",
          parentProcessInstanceKey: "  ", // whitespace-only → omitted
          rootProcessInstanceKey: "", // blank → omitted
        },
      ],
    }),
  });
  const engine = new SdkEngineClient(client);
  const out = await engine.searchProcessInstances();
  assert.deepEqual(out, [
    {
      processInstanceKey: "10",
      state: "ACTIVE",
      parentProcessInstanceKey: "20",
      rootProcessInstanceKey: "30",
    },
    { processInstanceKey: "11", state: "COMPLETED" },
  ]);
});

test("searchProcessInstances forwards a processDefinitionId selector (trimmed, blank rejected #725)", async () => {
  const seen: unknown[] = [];
  const client = fakeSdkClient({
    searchProcessInstances: async (input) => {
      seen.push(input);
      return { items: [] };
    },
  });
  const engine = new SdkEngineClient(client);
  await engine.searchProcessInstances({ processDefinitionId: " order ", state: "ACTIVE" });
  await assert.rejects(engine.searchProcessInstances({ processDefinitionId: "   " }), SearchFilterValidationError);
  assert.deepEqual(seen, [{ filter: { state: "ACTIVE", processDefinitionId: "order" } }]);
});

test("searchProcessInstances surfaces each instance's definition identity", async () => {
  const client = fakeSdkClient({
    searchProcessInstances: async () => ({
      items: [
        {
          processInstanceKey: 10,
          state: "ACTIVE",
          processDefinitionKey: 5,
          processDefinitionId: "order",
          processDefinitionVersion: 2,
        },
        { processInstanceKey: 11, state: "ACTIVE", processDefinitionId: " ", processDefinitionVersion: null },
      ],
    }),
  });
  const engine = new SdkEngineClient(client);
  assert.deepEqual(await engine.searchProcessInstances(), [
    {
      processInstanceKey: "10",
      state: "ACTIVE",
      processDefinitionKey: "5",
      processDefinitionId: "order",
      processDefinitionVersion: 2,
    },
    { processInstanceKey: "11", state: "ACTIVE" },
  ]);
});

test("normalizeProcessInstanceState maps every PROCESS_INSTANCE_STATES member and rejects others", () => {
  // Derived from the canonical tuple: a new member is covered (case-insensitively) without editing this test.
  for (const state of PROCESS_INSTANCE_STATES) {
    assert.equal(normalizeProcessInstanceState(state), state);
    assert.equal(normalizeProcessInstanceState(state.toLowerCase()), state);
  }
  assert.equal(normalizeProcessInstanceState("SUSPENDED"), "SUSPENDED"); // issue #723
  assert.equal(normalizeProcessInstanceState("MIGRATING"), undefined);
  assert.equal(normalizeProcessInstanceState(42), undefined);
  assert.equal(normalizeProcessInstanceState(undefined), undefined);
});

test("normalizeElementInstanceState maps the recognized states (case-insensitive) and rejects others", () => {
  assert.equal(normalizeElementInstanceState("ACTIVE"), "ACTIVE");
  assert.equal(normalizeElementInstanceState("completed"), "COMPLETED");
  assert.equal(normalizeElementInstanceState("Terminated"), "TERMINATED");
  assert.equal(normalizeElementInstanceState("SKIPPED"), undefined);
  assert.equal(normalizeElementInstanceState(7), undefined);
  assert.equal(normalizeElementInstanceState(undefined), undefined);
});

test("normalizeWaitStateType maps the wait-state kinds (case-insensitive) and rejects others", () => {
  assert.equal(normalizeWaitStateType("JOB"), "JOB");
  assert.equal(normalizeWaitStateType("message"), "MESSAGE");
  assert.equal(normalizeWaitStateType("User_Task"), "USER_TASK");
  assert.equal(normalizeWaitStateType("TIMER"), "TIMER");
  assert.equal(normalizeWaitStateType("signal"), "SIGNAL");
  assert.equal(normalizeWaitStateType("CONDITION"), "CONDITION");
  assert.equal(normalizeWaitStateType("ESCALATION"), undefined);
  assert.equal(normalizeWaitStateType(3), undefined);
});

test("assertDeployedWaitStateType: allows the floor and an absent selector, rejects the rest", () => {
  // The deployed floor is exactly JOB|MESSAGE|USER_TASK — the single source of truth both
  // adapters gate on (USER_TASK shipped in Magikcraft/nano-bpm#1042).
  assert.deepEqual([...DEPLOYED_WAIT_STATE_TYPES], ["JOB", "MESSAGE", "USER_TASK"]);
  // In-floor and absent selectors are no-ops (no throw).
  assert.doesNotThrow(() => assertDeployedWaitStateType(undefined));
  assert.doesNotThrow(() => assertDeployedWaitStateType("JOB"));
  assert.doesNotThrow(() => assertDeployedWaitStateType("MESSAGE"));
  assert.doesNotThrow(() => assertDeployedWaitStateType("USER_TASK"));
  // Every canonical type still outside the floor is rejected with a typed, descriptive error.
  for (const waitStateType of ["TIMER", "SIGNAL", "CONDITION"] as const) {
    assert.throws(
      () => assertDeployedWaitStateType(waitStateType),
      (err: unknown) => {
        assert.ok(err instanceof UnsupportedWaitStateTypeError);
        assert.equal(err.waitStateType, waitStateType);
        assert.match(err.message, /HTTP 422/);
        return true;
      },
    );
  }
});

test("searchElementInstances passes zero-wait consistency, maps rows, and forwards selectors", async () => {
  let seenInput: unknown;
  let seenConsistency: unknown;
  const client = fakeSdkClient({
    searchElementInstances: async (input, c) => {
      seenInput = input;
      seenConsistency = c;
      return {
        items: [
          {
            elementInstanceKey: 5,
            processInstanceKey: 3,
            elementId: "task",
            type: "SERVICE_TASK",
            state: "active",
          },
          // elementType may arrive as `elementType` on a plain REST body.
          {
            elementInstanceKey: "6",
            processInstanceKey: "3",
            elementId: "gw",
            elementType: "PARALLEL_GATEWAY",
            state: "COMPLETED",
          },
        ],
      };
    },
  });
  const engine = new SdkEngineClient(client);
  const out = await engine.searchElementInstances({
    processInstanceKey: "3",
    elementId: "task",
    state: "ACTIVE",
  });
  assert.deepEqual(seenInput, {
    filter: { processInstanceKey: "3", elementId: "task", state: "ACTIVE" },
  });
  assert.deepEqual(seenConsistency, { consistency: { waitUpToMs: 0 } });
  assert.deepEqual(out, [
    {
      elementInstanceKey: "5",
      processInstanceKey: "3",
      elementId: "task",
      elementType: "SERVICE_TASK",
      state: "ACTIVE",
    },
    {
      elementInstanceKey: "6",
      processInstanceKey: "3",
      elementId: "gw",
      elementType: "PARALLEL_GATEWAY",
      state: "COMPLETED",
    },
  ]);
});

test("element-instance reads map startDate/endDate when the engine serves them and omit them when it does not (#803)", async () => {
  const base = { processInstanceKey: "3", elementId: "task" };
  const startDate = "2026-01-02T03:04:05.000Z";
  const endDate = "2026-01-02T03:05:00.000Z";
  const rows = [
    { ...base, elementInstanceKey: "5", state: "COMPLETED", startDate, endDate },
    // Still running: the engine reports `endDate: null`.
    { ...base, elementInstanceKey: "6", state: "ACTIVE", startDate, endDate: null },
    // An older engine serves neither field.
    { ...base, elementInstanceKey: "7", state: "ACTIVE" },
    // Unusable values are not surfaced as dates.
    { ...base, elementInstanceKey: "8", state: "ACTIVE", startDate: "", endDate: 12 },
  ];
  const expected = [
    { ...base, elementInstanceKey: "5", state: "COMPLETED", startDate, endDate },
    { ...base, elementInstanceKey: "6", state: "ACTIVE", startDate },
    { ...base, elementInstanceKey: "7", state: "ACTIVE" },
    { ...base, elementInstanceKey: "8", state: "ACTIVE" },
  ];
  const engine = new SdkEngineClient(
    fakeSdkClient({
      searchElementInstances: async () => ({ items: rows }),
      getElementInstance: async (input) => rows.find((r) => r.elementInstanceKey === input.elementInstanceKey) ?? {},
    }),
  );
  assert.deepEqual(await engine.searchElementInstances(), expected);
  assert.deepEqual((await engine.searchElementInstancesPage()).items, expected);
  for (const e of expected) assert.deepEqual(await engine.getElementInstance(e.elementInstanceKey), e);
});

test("searchElementInstances with no filter sends an empty filter", async () => {
  let seenInput: unknown;
  const client = fakeSdkClient({
    searchElementInstances: async (input) => {
      seenInput = input;
      return { items: [] };
    },
  });
  const engine = new SdkEngineClient(client);
  await engine.searchElementInstances();
  assert.deepEqual(seenInput, { filter: {} });
});

test("searchElementInstances skips malformed rows (missing key/elementId/state)", async () => {
  const client = fakeSdkClient({
    searchElementInstances: async () => ({
      items: [
        { elementInstanceKey: "", processInstanceKey: "3", elementId: "a", state: "ACTIVE" }, // keyless
        { elementInstanceKey: "   ", processInstanceKey: "3", elementId: "a", state: "ACTIVE" }, // whitespace key
        { elementInstanceKey: "5", processInstanceKey: "", elementId: "a", state: "ACTIVE" }, // no PI key
        { elementInstanceKey: "6", processInstanceKey: "3", elementId: "", state: "ACTIVE" }, // no elementId
        { elementInstanceKey: "9", processInstanceKey: "3", elementId: "  ", state: "ACTIVE" }, // whitespace elementId
        { elementInstanceKey: "7", processInstanceKey: "3", elementId: "a", state: "SKIPPED" }, // bad state
        { elementInstanceKey: "8", processInstanceKey: "3", elementId: "ok", state: "ACTIVE" }, // kept
      ],
    }),
  });
  const engine = new SdkEngineClient(client);
  const out = await engine.searchElementInstances();
  assert.deepEqual(out, [
    { elementInstanceKey: "8", processInstanceKey: "3", elementId: "ok", state: "ACTIVE" },
  ]);
});

test("searchElementInstanceWaitStates maps JOB/MESSAGE parks and unwraps SDK `details`", async () => {
  let seenInput: unknown;
  let seenConsistency: unknown;
  const client = fakeSdkClient({
    searchElementInstanceWaitStates: async (input, c) => {
      seenInput = input;
      seenConsistency = c;
      return {
        items: [
          {
            elementInstanceKey: 5,
            processInstanceKey: 3,
            elementId: "svc",
            type: "SERVICE_TASK",
            details: { waitStateType: "JOB", jobType: "work", jobKey: 6 },
          },
          {
            elementInstanceKey: 8,
            processInstanceKey: 3,
            elementId: "catch",
            details: { waitStateType: "MESSAGE", messageName: "Go", correlationKey: "K1" },
          },
        ],
      };
    },
  });
  const engine = new SdkEngineClient(client);
  const out = await engine.searchElementInstanceWaitStates({ processInstanceKey: "3" });
  assert.deepEqual(seenInput, { filter: { processInstanceKey: "3" } });
  assert.deepEqual(seenConsistency, { consistency: { waitUpToMs: 0 } });
  assert.deepEqual(out, [
    {
      elementInstanceKey: "5",
      processInstanceKey: "3",
      elementId: "svc",
      elementType: "SERVICE_TASK",
      waitStateType: "JOB",
      jobType: "work",
      jobKey: "6",
    },
    {
      elementInstanceKey: "8",
      processInstanceKey: "3",
      elementId: "catch",
      waitStateType: "MESSAGE",
      messageName: "Go",
      correlationKey: "K1",
    },
  ]);
});

test("searchElementInstanceWaitStates forwards a waitStateType selector and reads inlined details", async () => {
  let seenInput: unknown;
  const client = fakeSdkClient({
    searchElementInstanceWaitStates: async (input) => {
      seenInput = input;
      // A plain REST body may inline the park fields rather than nesting them under `details`.
      return {
        items: [
          {
            elementInstanceKey: "9",
            processInstanceKey: "3",
            elementId: "catch",
            waitStateType: "MESSAGE",
            messageName: "Go",
            correlationKey: "K1",
          },
          {
            elementInstanceKey: "11",
            processInstanceKey: "3",
            elementId: "catch2",
            waitStateType: "MESSAGE",
          }, // MESSAGE with no messageName → dropped (invalid identity)
          { elementInstanceKey: "10", processInstanceKey: "3", elementId: "?" }, // no waitStateType → dropped
        ],
      };
    },
  });
  const engine = new SdkEngineClient(client);
  const out = await engine.searchElementInstanceWaitStates({ waitStateType: "MESSAGE" });
  assert.deepEqual(seenInput, { filter: { waitStateType: "MESSAGE" } });
  assert.deepEqual(out, [
    {
      elementInstanceKey: "9",
      processInstanceKey: "3",
      elementId: "catch",
      waitStateType: "MESSAGE",
      messageName: "Go",
      correlationKey: "K1",
    },
  ]);
});

test("searchElementInstanceWaitStates maps a USER_TASK park, unwrapping details.taskKey → userTaskKey (mock SDK client, not a live gateway)", async () => {
  // MOCK-ONLY LEG: this exercises the SDK adapter's row mapping against a `fakeSdkClient`, not
  // a live gateway — the canonical parity assertion against a real engine lives in the
  // adapter-agnostic `runEngineClientContract` USER_TASK leg (contract.ts), run against the
  // live `SdkEngineClient` in the integration lane. Here we only pin the shape the engine's
  // wait-state read model returns for a USER_TASK park (Magikcraft/nano-bpm#1042): the park's
  // `taskKey` under `details` unwraps to the seam's `userTaskKey`.
  let seenInput: unknown;
  const client = fakeSdkClient({
    searchElementInstanceWaitStates: async (input) => {
      seenInput = input;
      return {
        items: [
          {
            elementInstanceKey: 7,
            processInstanceKey: 3,
            elementId: "review",
            type: "USER_TASK",
            details: { waitStateType: "USER_TASK", taskKey: 90 },
          },
          {
            elementInstanceKey: 8,
            processInstanceKey: 3,
            elementId: "review2",
            details: { waitStateType: "USER_TASK" },
          }, // USER_TASK with no taskKey → dropped (missing required identity)
        ],
      };
    },
  });
  const engine = new SdkEngineClient(client);
  const out = await engine.searchElementInstanceWaitStates({ processInstanceKey: "3", waitStateType: "USER_TASK" });
  assert.deepEqual(seenInput, { filter: { processInstanceKey: "3", waitStateType: "USER_TASK" } });
  assert.deepEqual(out, [
    {
      elementInstanceKey: "7",
      processInstanceKey: "3",
      elementId: "review",
      elementType: "USER_TASK",
      waitStateType: "USER_TASK",
      userTaskKey: "90",
    },
  ]);
});

test("searchElementInstanceWaitStates rejects a waitStateType outside the deployed floor without calling the gateway", async () => {
  // The deployed gateway's read model implements JOB|MESSAGE|USER_TASK and 422s any other
  // filter value. The SDK adapter must fail fast client-side (not issue the call), so an app
  // authoring `waitStateType: "TIMER"` cannot ship green then blow up at runtime (issues
  // nanobpm/nano-ide#497, #498).
  let called = false;
  const client = fakeSdkClient({
    searchElementInstanceWaitStates: async () => {
      called = true;
      return { items: [] };
    },
  });
  const engine = new SdkEngineClient(client);
  for (const waitStateType of ["TIMER", "SIGNAL", "CONDITION"] as const) {
    await assert.rejects(
      engine.searchElementInstanceWaitStates({ waitStateType }),
      (err: unknown) => {
        assert.ok(err instanceof Error);
        assert.match(err.message, /unsupported waitStateType/);
        assert.match(err.message, new RegExp(waitStateType));
        return true;
      },
    );
  }
  assert.equal(called, false, "the gateway must not be called for an out-of-floor filter");
  // Every in-floor filter still reaches the gateway.
  await engine.searchElementInstanceWaitStates({ waitStateType: "JOB" });
  await engine.searchElementInstanceWaitStates({ waitStateType: "USER_TASK" });
  assert.equal(called, true);
});

test("searchElementInstanceWaitStates drops parks missing their required discriminator field", async () => {
  const client = fakeSdkClient({
    searchElementInstanceWaitStates: async () => ({
      items: [
        { elementInstanceKey: "5", processInstanceKey: "3", elementId: "j", waitStateType: "JOB" }, // no jobType
        { elementInstanceKey: "6", processInstanceKey: "3", elementId: "m", waitStateType: "MESSAGE" }, // no messageName
        { elementInstanceKey: "7", processInstanceKey: "3", elementId: "s", waitStateType: "SIGNAL" }, // no signalName
        {
          elementInstanceKey: "8",
          processInstanceKey: "3",
          elementId: "j2",
          waitStateType: "JOB",
          jobType: "   ",
        }, // blank jobType → dropped
        {
          elementInstanceKey: "9",
          processInstanceKey: "3",
          elementId: "t",
          waitStateType: "TIMER",
        }, // TIMER has no required field → kept
      ],
    }),
  });
  const engine = new SdkEngineClient(client);
  const out = await engine.searchElementInstanceWaitStates();
  assert.deepEqual(out, [
    { elementInstanceKey: "9", processInstanceKey: "3", elementId: "t", waitStateType: "TIMER" },
  ]);
});

test("getElementInstance returns a mapped summary, and null for a blank key or a 404", async () => {
  const client = fakeSdkClient({
    getElementInstance: async (input) => {
      if (input.elementInstanceKey === "5") {
        return {
          elementInstanceKey: 5,
          processInstanceKey: 3,
          elementId: "task",
          type: "SERVICE_TASK",
          state: "ACTIVE",
        };
      }
      throw new Error("404 not found");
    },
  });
  const engine = new SdkEngineClient(client);
  assert.deepEqual(await engine.getElementInstance("5"), {
    elementInstanceKey: "5",
    processInstanceKey: "3",
    elementId: "task",
    elementType: "SERVICE_TASK",
    state: "ACTIVE",
  });
  // A padded-but-valid key is normalized before the fetch, so it addresses the same instance.
  assert.deepEqual(await engine.getElementInstance("  5  "), {
    elementInstanceKey: "5",
    processInstanceKey: "3",
    elementId: "task",
    elementType: "SERVICE_TASK",
    state: "ACTIVE",
  });
  // A blank key short-circuits without hitting the engine; a 404 is treated as absence.
  assert.equal(await engine.getElementInstance("   "), null);
  assert.equal(await engine.getElementInstance("missing"), null);
});

test("searchIncidents normalizes the processInstanceKey selector (trims, rejects blank — #725)", async () => {
  let seenInput: { filter?: Record<string, unknown> } | undefined;
  const client = fakeSdkClient({
    async searchIncidents(input) {
      seenInput = input;
      return { items: [] };
    },
  });
  const engine = new SdkEngineClient(client);

  // A padded key is trimmed before it reaches the engine filter.
  await engine.searchIncidents({ processInstanceKey: "  7  " });
  assert.deepEqual(seenInput?.filter, { processInstanceKey: "7" });

  // A whitespace-only key is rejected (fail closed, #725) — never widened into "every incident".
  const before = seenInput;
  await assert.rejects(engine.searchIncidents({ processInstanceKey: "   " }), SearchFilterValidationError);
  assert.equal(seenInput, before, "a rejected selector never reaches the engine");

  // The state selector still passes through untouched.
  await engine.searchIncidents({ state: "ACTIVE" });
  assert.deepEqual(seenInput?.filter, { state: "ACTIVE" });
});

test("resolveIncident normalizes the incidentKey and rejects a blank one", async () => {
  let seen: { incidentKey: string } | undefined;
  const client = fakeSdkClient({
    async resolveIncident(input) {
      seen = input;
      return { ...input };
    },
  });
  const engine = new SdkEngineClient(client);

  await engine.resolveIncident({ incidentKey: "  inc-1  " });
  assert.deepEqual(seen, { incidentKey: "inc-1" });

  await assert.rejects(
    engine.resolveIncident({ incidentKey: "   " }),
    /incidentKey must be a non-empty key/,
  );
});

test("setVariables normalizes the scopeKey and rejects a blank one", async () => {
  let seen: Record<string, unknown> | undefined;
  const client = fakeSdkClient({
    async createElementInstanceVariables(input) {
      seen = input;
      return { ...input };
    },
  });
  const engine = new SdkEngineClient(client);

  await engine.setVariables({ scopeKey: "  ei-9  ", variables: { fixed: true } });
  assert.deepEqual(seen, { elementInstanceKey: "ei-9", variables: { fixed: true } });

  await assert.rejects(
    engine.setVariables({ scopeKey: "  ", variables: { fixed: true } }),
    /scopeKey must be a non-empty key/,
  );
});

test("updateJobRetries normalizes the jobKey and rejects a blank key or an invalid retry count", async () => {
  let seen: { jobKey: string; changeset: Record<string, unknown> } | undefined;
  const client = fakeSdkClient({
    async updateJob(input) {
      seen = input;
      return { ...input };
    },
  });
  const engine = new SdkEngineClient(client);

  await engine.updateJobRetries({ jobKey: "  j-1  ", retries: 3 });
  assert.deepEqual(seen, { jobKey: "j-1", changeset: { retries: 3 } });

  await assert.rejects(
    engine.updateJobRetries({ jobKey: "   ", retries: 3 }),
    /jobKey must be a non-empty key/,
  );
  for (const retries of [-1, 1.5, Number.NaN]) {
    await assert.rejects(
      engine.updateJobRetries({ jobKey: "j-1", retries }),
      /retries must be a non-negative integer/,
      `retries=${retries} must be rejected`,
    );
  }
});

test("registerWorker creates a worker the SDK auto-starts, and dispatches + completes", async () => {
  const client = fakeSdkClient();
  const engine = new SdkEngineClient(client);
  const handled: Record<string, unknown>[] = [];
  const sub = await engine.registerWorker(
    "svc",
    (job) => {
      handled.push(job.variables);
      return { out: job.variables.n };
    },
    { maxParallelJobs: 4 },
  );
  assert.equal(sub.jobType, "svc");
  const rec = client.workers[0];
  // The adapter must not force autoStart off or call start() itself (that races the
  // SDK's async transport detection); the SDK owns the start lifecycle.
  assert.equal(rec.cfg.autoStart, undefined);
  assert.equal(rec.cfg.workerName, "urban:svc");
  assert.equal(rec.cfg.maxParallelJobs, 4);
  assert.equal(rec.started, 1);

  let completedWith: Record<string, unknown> | undefined;
  const job: OcaActivatedJob = {
    jobKey: 12,
    processInstanceKey: 34,
    elementId: "e1",
    variables: { n: 5 },
    async complete(v?: Record<string, unknown>) {
      completedWith = v;
      return "receipt";
    },
    async fail() {
      throw new Error("should not fail");
    },
  };
  await rec.dispatch(job);
  assert.deepEqual(handled, [{ n: 5 }]);
  assert.deepEqual(completedWith, { out: 5 });

  await sub.unsubscribe();
  assert.equal(rec.stopped, 1);
});

test("registerWorker passes the job lock timeout through to createJobWorker (issue #596)", async () => {
  const client = fakeSdkClient();
  const engine = new SdkEngineClient(client);
  await engine.registerWorker("svc", () => ({}), { timeoutMs: 600_000 });
  const rec = client.workers[0];
  assert.equal(rec.cfg.jobTimeoutMs, 600_000);
});

test("registerWorker leaves jobTimeoutMs unset (SDK default lock) when no timeoutMs is given", async () => {
  const client = fakeSdkClient();
  const engine = new SdkEngineClient(client);
  await engine.registerWorker("svc", () => ({}));
  const rec = client.workers[0];
  assert.equal(rec.cfg.jobTimeoutMs, undefined);
  assert.equal("jobTimeoutMs" in rec.cfg, false);
});

test("registerWorker fails the job when the handler throws", async () => {
  const client = fakeSdkClient();
  const engine = new SdkEngineClient(client);
  await engine.registerWorker("svc", () => {
    throw new Error("boom");
  });
  const rec = client.workers[0];
  let failBody: { errorMessage: string; retries?: number } | undefined;
  const job: OcaActivatedJob = {
    jobKey: "j1",
    variables: {},
    async complete() {
      throw new Error("should not complete");
    },
    async fail(body: { errorMessage: string; retries?: number }) {
      failBody = body;
      return "failed";
    },
  };
  await rec.dispatch(job);
  assert.equal(failBody?.errorMessage, "boom");
  // No retry count is pinned: the SDK decrements the job's remaining retries
  // (`job.retries - 1`), so a transient handler failure self-heals on redelivery and
  // only parks as an incident once the budget is exhausted.
  assert.equal(failBody?.retries, undefined);
  assert.equal("retries" in (failBody ?? {}), false);
});

test("registerWorker leaves a job for redelivery when complete() fails (transport error, not a handler bug)", async () => {
  const client = fakeSdkClient();
  const engine = new SdkEngineClient(client);
  let handlerRan = false;
  await engine.registerWorker("svc", () => {
    handlerRan = true;
    return { ok: true };
  });
  const rec = client.workers[0];
  let failCalled = false;
  const job: OcaActivatedJob = {
    jobKey: "j1",
    variables: {},
    // The handler succeeded, but reporting the result to the engine fails transiently.
    async complete() {
      throw new Error("FOREIGN KEY constraint failed");
    },
    async fail() {
      failCalled = true;
      throw new Error("must not hard-park a job whose handler succeeded");
    },
  };
  // Must not throw, and must NOT call fail(retries:0) — the job is left locked for the
  // engine to redeliver on lock timeout.
  const result = await rec.dispatch(job);
  assert.equal(handlerRan, true);
  assert.equal(failCalled, false);
  assert.equal(result, undefined);
});

test("registerWorker hands a complete() failure (job, HTTP status, cause) to onCompleteFailure (#769)", async () => {
  const client = fakeSdkClient();
  const engine = new SdkEngineClient(client);
  const seen: CompleteFailure[] = [];
  await engine.registerWorker("svc", () => ({ ok: true }), {
    onCompleteFailure: (f) => {
      seen.push(f);
    },
  });
  const cause = Object.assign(new Error("Not Found"), { response: { status: 404 } });
  let failCalled = false;
  const job: OcaActivatedJob = {
    jobKey: "j404",
    processInstanceKey: "p1",
    elementId: "task",
    variables: { a: 1 },
    async complete() {
      throw cause;
    },
    async fail() {
      failCalled = true;
    },
  };
  assert.equal(await client.workers[0].dispatch(job), undefined);
  assert.equal(failCalled, false);
  assert.equal(seen.length, 1);
  assert.equal(seen[0].status, 404);
  assert.equal(seen[0].cause, cause);
  assert.equal(seen[0].job.jobKey, "j404");
  assert.equal(seen[0].job.processInstanceKey, "p1");
  assert.equal(seen[0].job.jobType, "svc");
});

test("onCompleteFailure: status is undefined for a status-less error, and a throwing hook is swallowed", async () => {
  const client = fakeSdkClient();
  const logs: string[] = [];
  const engine = new SdkEngineClient(client, (_lvl, msg) => logs.push(msg));
  const seen: CompleteFailure[] = [];
  await engine.registerWorker("svc", () => ({}), {
    onCompleteFailure: async (f) => {
      seen.push(f);
      throw new Error("hook boom");
    },
  });
  const job: OcaActivatedJob = {
    jobKey: "j1",
    variables: {},
    async complete() {
      throw new Error("socket hang up");
    },
    async fail() {},
  };
  assert.equal(await client.workers[0].dispatch(job), undefined);
  assert.equal(seen.length, 1);
  assert.equal(seen[0].status, undefined);
  assert.ok(logs.some((m) => m.includes("onCompleteFailure hook threw")));
});

test("onCompleteFailure is not called when complete() succeeds", async () => {
  const client = fakeSdkClient();
  const engine = new SdkEngineClient(client);
  let called = false;
  await engine.registerWorker("svc", () => ({}), { onCompleteFailure: () => { called = true; } });
  await client.workers[0].dispatch({ jobKey: "j1", variables: {}, async complete() { return "ok"; }, async fail() {} });
  assert.equal(called, false);
});

test("registerWorker routes a thrown BpmnError to the engine's error()", async () => {
  const client = fakeSdkClient();
  const engine = new SdkEngineClient(client);
  await engine.registerWorker("svc", () => {
    throw new BpmnError("NOT_FOUND", "no such record");
  });
  const rec = client.workers[0];
  let errorBody: { errorCode: string; errorMessage?: string } | undefined;
  const job: OcaActivatedJob = {
    jobKey: "j1",
    variables: {},
    async complete() {
      throw new Error("should not complete");
    },
    async fail() {
      throw new Error("should not fail — a BPMN error is not a job failure");
    },
    async error(body: { errorCode: string; errorMessage?: string }) {
      errorBody = body;
      return "raised";
    },
  };
  await rec.dispatch(job);
  assert.equal(errorBody?.errorCode, "NOT_FOUND");
  assert.equal(errorBody?.errorMessage, "no such record");
});

test("registerWorker falls back to fail() for a BpmnError when the SDK has no error()", async () => {
  const client = fakeSdkClient();
  const engine = new SdkEngineClient(client);
  await engine.registerWorker("svc", () => {
    throw new BpmnError("NOT_FOUND", "no such record");
  });
  const rec = client.workers[0];
  let failBody: { errorMessage: string; retries?: number } | undefined;
  const job: OcaActivatedJob = {
    jobKey: "j1",
    variables: {},
    async complete() {
      throw new Error("should not complete");
    },
    async fail(body: { errorMessage: string; retries?: number }) {
      failBody = body;
      return "failed";
    },
    // no error() — older transport
  };
  await rec.dispatch(job);
  assert.equal(failBody?.errorMessage, "no such record");
  // A BpmnError is a modelled, deterministic outcome: pin retries:0 so it does NOT consume the
  // retry budget (unlike a generic handler failure, which omits retries to self-heal).
  assert.equal(failBody?.retries, 0);
});

test("registerWorker falls back to fail() when the BPMN error report itself throws", async () => {
  const client = fakeSdkClient();
  const engine = new SdkEngineClient(client);
  await engine.registerWorker("svc", () => {
    throw new BpmnError("NOT_FOUND", "no such record");
  });
  const rec = client.workers[0];
  let failBody: { errorMessage: string; retries?: number } | undefined;
  const job: OcaActivatedJob = {
    jobKey: "j1",
    variables: {},
    async complete() {
      throw new Error("should not complete");
    },
    async error() {
      throw new Error("transport down");
    },
    async fail(body: { errorMessage: string; retries?: number }) {
      failBody = body;
      return "failed";
    },
  };
  await rec.dispatch(job);
  // The job must still be acknowledged via fail() rather than silently dropped.
  assert.equal(failBody?.errorMessage, "no such record");
  // A BpmnError is a modelled, deterministic outcome: pin retries:0 so it does NOT consume the
  // retry budget (unlike a generic handler failure, which omits retries to self-heal).
  assert.equal(failBody?.retries, 0);
});

test("registerWorker fails a missing required variable with retries:0 and a message naming it (#154)", async () => {
  const client = fakeSdkClient();
  const engine = new SdkEngineClient(client);
  await engine.registerWorker("svc", (job) => {
    requireVar(job.variables, "planKey");
  });
  const rec = client.workers[0];
  let failBody: { errorMessage: string; retries?: number } | undefined;
  const job: OcaActivatedJob = {
    jobKey: "j1",
    variables: {},
    async complete() {
      throw new Error("should not complete");
    },
    async fail(body: { errorMessage: string; retries?: number }) {
      failBody = body;
      return "failed";
    },
  };
  await rec.dispatch(job);
  assert.equal(failBody?.errorMessage, "required variable `planKey` is not set");
  // Deterministic: redelivery would re-fail identically, so it parks as an incident at once.
  assert.equal(failBody?.retries, 0);
});

test("close stops every worker and closes the SDK client", async () => {
  const client = fakeSdkClient();
  const engine = new SdkEngineClient(client);
  await engine.registerWorker("a", async () => ({}));
  await engine.registerWorker("b", async () => ({}));
  await engine.close();
  assert.equal(client.workers[0].stopped, 1);
  assert.equal(client.workers[1].stopped, 1);
  assert.equal(client.closed, 1);
});

test("close drains the REST-fallback worker via the SDK's stopAllWorkers", async () => {
  let stopAllCalls = 0;
  const client = fakeSdkClient({
    async stopAllWorkers() {
      stopAllCalls++;
    },
  });
  const engine = new SdkEngineClient(client);
  await engine.registerWorker("a", async () => ({}));
  await engine.close();
  // The SDK may start a REST-fallback worker whose handle we never receive;
  // close() must reach it through the client's stopAllWorkers().
  assert.equal(stopAllCalls, 1, "close awaits client.stopAllWorkers exactly once");
  assert.equal(client.closed, 1);
});

test("close tolerates a client without stopAllWorkers", async () => {
  const client = fakeSdkClient();
  delete client.stopAllWorkers;
  const engine = new SdkEngineClient(client);
  await engine.registerWorker("a", async () => ({}));
  await engine.close();
  assert.equal(client.closed, 1);
});

test("exposes the underlying nano-sdk client as .sdk", () => {
  const client = fakeSdkClient();
  const engine = new SdkEngineClient(client);
  assert.equal(engine.sdk, client, "sdk returns the exact client the adapter was built from");
});

test("createOcaEngineClient uses an injected client", async () => {
  const client = fakeSdkClient();
  const engine = await createOcaEngineClient({ restAddress: "http://x/v2", client });
  await engine.createInstance({ processDefinitionId: "p" });
  assert.ok(client.calls.includes("createProcessInstance"));
});

test("createOcaEngineClient uses an injected client factory with the resolved transport", async () => {
  let seen: { restAddress: string; token?: string; transport?: string; fetch?: unknown } | undefined;
  const client = fakeSdkClient();
  const engine = await createOcaEngineClient({
    restAddress: "http://x/v2",
    token: "t",
    transport: "falcon",
    createClient: (o) => {
      seen = o;
      return client;
    },
  });
  const { fetch: measured, ...rest } = seen ?? { restAddress: "" };
  assert.deepEqual(rest, { restAddress: "http://x/v2", token: "t", transport: "falcon" });
  assert.equal(typeof measured, "function", "the built client is handed a measuring fetch (#749)");
  assert.ok(engine);
});

// --- Lineage auto-threading (issue #254) ---------------------------------------

/** A fake client that captures the variables handed to createProcessInstance/publishMessage. */
function capturingClient(): OcaClient & { createVars?: Record<string, unknown>; msgVars?: Record<string, unknown> } {
  const base = fakeSdkClient();
  const cap: OcaClient & { createVars?: Record<string, unknown>; msgVars?: Record<string, unknown> } = {
    ...base,
    async createProcessInstance(input) {
      cap.createVars = input.variables;
      return { processInstanceKey: 99, variables: input.variables };
    },
    async publishMessage(input) {
      cap.msgVars = input.variables;
      return { key: 1 };
    },
  };
  return cap;
}

test("createInstance mints a fresh root envelope for a top-level request (no ambient)", async () => {
  __resetExecStoreForTests();
  const client = capturingClient();
  const engine = new SdkEngineClient(client);
  await engine.createInstance({ processDefinitionId: "p", variables: { a: 1 } });
  const env = readLineage(client.createVars);
  assert.ok(env, "an envelope was threaded onto the variables");
  assert.notEqual(env?.rootRequestKey, "");
  assert.equal(env?.causedByInstanceKey, undefined, "a fresh root has no cause");
  assert.equal(client.createVars?.a, 1, "caller variables are preserved");
});

test("createInstance propagates the ambient lineage and stamps causedByInstanceKey", async () => {
  __resetExecStoreForTests();
  const host = createNodeHost({ cwd: process.cwd(), log: () => {} });
  installExecStore(() => host.createAsyncStore?.());
  const client = capturingClient();
  const engine = new SdkEngineClient(client);
  try {
    await runInJobContext({ instanceKey: "pi-parent", rootRequestKey: "root-1", jobType: "w" }, () =>
      engine.createInstance({ processDefinitionId: "child" }),
    );
  } finally {
    __resetExecStoreForTests();
  }
  assert.deepEqual(readLineage(client.createVars), {
    rootRequestKey: "root-1",
    causedByInstanceKey: "pi-parent",
  });
});

test("createInstance leaves an explicit caller-supplied envelope untouched (override wins)", async () => {
  __resetExecStoreForTests();
  const host = createNodeHost({ cwd: process.cwd(), log: () => {} });
  installExecStore(() => host.createAsyncStore?.());
  const client = capturingClient();
  const engine = new SdkEngineClient(client);
  try {
    await runInJobContext({ instanceKey: "pi-parent", rootRequestKey: "root-1", jobType: "w" }, () =>
      engine.createInstance({
        processDefinitionId: "child",
        variables: { _urban: { lineage: { rootRequestKey: "explicit" } } },
      }),
    );
  } finally {
    __resetExecStoreForTests();
  }
  assert.deepEqual(readLineage(client.createVars), { rootRequestKey: "explicit", causedByInstanceKey: undefined });
});

test("publishMessage threads lineage so message-started instances inherit it", async () => {
  __resetExecStoreForTests();
  const host = createNodeHost({ cwd: process.cwd(), log: () => {} });
  installExecStore(() => host.createAsyncStore?.());
  const client = capturingClient();
  const engine = new SdkEngineClient(client);
  try {
    await runInJobContext({ instanceKey: "pi-9", rootRequestKey: "root-9", jobType: "w" }, () =>
      engine.publishMessage({ name: "start" }),
    );
  } finally {
    __resetExecStoreForTests();
  }
  assert.deepEqual(readLineage(client.msgVars), { rootRequestKey: "root-9", causedByInstanceKey: "pi-9" });
});

// ── Engine-native AgentInstance / AgentHistory read seam (nanobpm/nano-ide#563) ──
// The read path onto engine AgentInstance/AgentHistory that unblocks the historical-transcript
// consumer (nanobpm/nano-workforce#747). These pin the request-mapping + response-mapping
// contract of the three `EngineClient` methods against the fake nano-sdk client, mirroring the
// other search-seam tests above (so the same scenarios would hold against a live engine).

test("searchAgentInstances normalizes selectors, reads zero-wait, and maps rows", async () => {
  let seenInput: { filter?: Record<string, unknown> } | undefined;
  let seenConsistency: unknown;
  const client = fakeSdkClient({
    searchAgentInstances: async (input, consistency) => {
      seenInput = input;
      seenConsistency = consistency;
      return {
        items: [
          {
            agentInstanceKey: " ai-1 ", // padded → trimmed
            status: "THINKING",
            processInstanceKey: 10,
            elementId: "agent",
            rootProcessInstanceKey: 30,
            processDefinitionKey: "pd-1",
            processDefinitionId: "proc",
            elementInstanceKeys: ["ei-1", "", 42],
            metrics: {
              inputTokens: 5,
              outputTokens: 7,
              reasoningTokenCount: 3,
              cacheCreationTokenCount: 4,
              cacheReadTokenCount: 6,
              modelCalls: 2,
              toolCalls: 1,
            },
            creationDate: "2024-01-01T00:00:00Z",
            lastUpdatedDate: "2024-01-02T00:00:00Z",
            completionDate: null,
          },
          { status: "IDLE", processInstanceKey: "11" }, // keyless → skipped
          { agentInstanceKey: "ai-2" }, // no processInstanceKey → skipped
        ],
      };
    },
  });
  const engine = new SdkEngineClient(client);
  const out = await engine.searchAgentInstances({
    processInstanceKey: " 10 ", // padded → trimmed
    status: "THINKING",
    elementId: "agent",
  });
  assert.deepEqual(seenInput, {
    filter: { processInstanceKey: "10", status: "THINKING", elementId: "agent" },
  });
  assert.deepEqual(seenConsistency, { consistency: { waitUpToMs: 0 } });
  assert.deepEqual(out, [
    {
      agentInstanceKey: "ai-1",
      status: "THINKING",
      processInstanceKey: "10",
      elementId: "agent",
      elementInstanceKeys: ["ei-1", "42"],
      rootProcessInstanceKey: "30",
      processDefinitionKey: "pd-1",
      processDefinitionId: "proc",
      metrics: {
        inputTokens: 5,
        outputTokens: 7,
        reasoningTokenCount: 3,
        cacheCreationTokenCount: 4,
        cacheReadTokenCount: 6,
        modelCalls: 2,
        toolCalls: 1,
      },
      creationDate: "2024-01-01T00:00:00Z",
      lastUpdatedDate: "2024-01-02T00:00:00Z",
    },
  ]);
});

test("searchAgentInstanceHistory keys the path, maps the transcript grammar, and short-circuits a blank key", async () => {
  let seenInput: { agentInstanceKey?: string; filter?: Record<string, unknown> } | undefined;
  const client = fakeSdkClient({
    searchAgentInstanceHistory: async (input) => {
      seenInput = input;
      return {
        items: [
          {
            historyItemKey: "h-1",
            agentInstanceKey: "ai-1",
            loopIteration: 3,
            role: "ASSISTANT",
            content: [
              { contentType: "TEXT", text: "hi" },
              { contentType: "OBJECT", object: { a: 1 } },
              { contentType: "MYSTERY" }, // unknown → UNSPECIFIED
            ],
            toolCalls: [
              { toolCallId: "t-1", toolName: "search", elementId: "tool", arguments: { q: "x" } },
              { toolName: "no-id", arguments: null }, // no toolCallId → dropped
            ],
            metrics: { inputTokens: 11, outputTokens: null, durationMs: 42 },
            commitStatus: "COMMITTED",
            elementInstanceKey: "ei-9",
            jobKey: "job-9",
            jobLeaseToken: "lease-9",
            producedAt: "2024-01-01T00:00:00Z",
          },
          { agentInstanceKey: "ai-1", role: "USER" }, // no historyItemKey → skipped
        ],
      };
    },
  });
  const engine = new SdkEngineClient(client);
  const out = await engine.searchAgentInstanceHistory(" ai-1 ", {
    role: "ASSISTANT",
    loopIteration: 3,
    elementInstanceKey: " ei-9 ",
  });
  assert.deepEqual(seenInput, {
    agentInstanceKey: "ai-1",
    filter: { role: "ASSISTANT", loopIteration: 3, elementInstanceKey: "ei-9" },
  });
  assert.deepEqual(out, [
    {
      historyItemKey: "h-1",
      agentInstanceKey: "ai-1",
      loopIteration: 3,
      role: "ASSISTANT",
      content: [
        { contentType: "TEXT", text: "hi" },
        { contentType: "OBJECT", object: { a: 1 } },
        { contentType: "UNSPECIFIED" },
      ],
      toolCalls: [{ toolCallId: "t-1", toolName: "search", elementId: "tool", arguments: { q: "x" } }],
      metrics: {
        inputTokens: 11,
        outputTokens: 0,
        reasoningTokenCount: 0,
        cacheCreationTokenCount: 0,
        cacheReadTokenCount: 0,
        durationMs: 42,
      },
      commitStatus: "COMMITTED",
      elementInstanceKey: "ei-9",
      jobKey: "job-9",
      jobLeaseToken: "lease-9",
      producedAt: "2024-01-01T00:00:00Z",
    },
  ]);

  // A blank key addresses no instance → empty list, no request issued.
  seenInput = undefined;
  const blank = await engine.searchAgentInstanceHistory("   ");
  assert.deepEqual(blank, []);
  assert.equal(seenInput, undefined, "no history search is issued for a blank key");
});

test("searchAgentInstanceHistory drops a transcript role the engine filter does not accept", async () => {
  // `TranscriptTurnRole` is the wider transcript union; only the engine's generated
  // `AgentInstanceHistoryRoleEnum` (`USER`/`ASSISTANT`/`TOOL_RESULT`/`CONFIGURATION`) is a valid
  // history filter. An unsupported role (`UNSPECIFIED`) must not be forwarded, else the engine 4xxes
  // on the request. Guards the fix against reintroduction.
  let seenInput: { agentInstanceKey?: string; filter?: Record<string, unknown> } | undefined;
  const client = fakeSdkClient({
    searchAgentInstanceHistory: async (input) => {
      seenInput = input;
      return { items: [] };
    },
  });
  const engine = new SdkEngineClient(client);

  await engine.searchAgentInstanceHistory("ai-1", { role: "CONFIGURATION", loopIteration: 2 });
  assert.deepEqual(
    seenInput,
    { agentInstanceKey: "ai-1", filter: { role: "CONFIGURATION", loopIteration: 2 } },
    "CONFIGURATION is an engine role (engine-wasm >= 0.13) and is forwarded",
  );

  await engine.searchAgentInstanceHistory("ai-1", { role: "UNSPECIFIED" });
  assert.deepEqual(
    seenInput,
    { agentInstanceKey: "ai-1", filter: {} },
    "UNSPECIFIED is dropped, leaving no role filter",
  );

  await engine.searchAgentInstanceHistory("ai-1", { role: "TOOL_RESULT" });
  assert.deepEqual(
    seenInput,
    { agentInstanceKey: "ai-1", filter: { role: "TOOL_RESULT" } },
    "a supported engine role is forwarded",
  );
});

test("searchAgentInstancesPage forwards the full generated filter, sort and page, and returns page info (#630)", async () => {
  let seenInput: Record<string, unknown> | undefined;
  const client = fakeSdkClient({
    searchAgentInstances: async (input) => {
      seenInput = input;
      return {
        items: [{ agentInstanceKey: "ai-1", status: "COMPLETED", processInstanceKey: "1" }],
        page: { totalItems: 7, hasMoreTotalItems: false, startCursor: "s1", endCursor: "e1" },
      };
    },
  });
  const engine = new SdkEngineClient(client);
  const out = await engine.searchAgentInstancesPage({
    filter: {
      lastUpdatedDate: { $gte: "2026-11-24T00:00:00Z", $lt: "2026-11-25T00:00:00Z" },
      agentDefinitionKey: { $in: ["1", "2"] },
      tenantId: " t1 ",
      status: { $neq: "COMPLETED" },
    },
    sort: [{ field: "lastUpdatedDate", order: "ASC" }],
    page: { limit: 2, after: "c0" },
  });
  assert.deepEqual(seenInput, {
    filter: {
      lastUpdatedDate: { $gte: "2026-11-24T00:00:00Z", $lt: "2026-11-25T00:00:00Z" },
      agentDefinitionKey: { $in: ["1", "2"] },
      tenantId: " t1 ",
      status: { $neq: "COMPLETED" },
    },
    sort: [{ field: "lastUpdatedDate", order: "ASC" }],
    page: { limit: 2, after: "c0" },
  });
  assert.deepEqual(out.page, {
    totalItems: 7,
    hasMoreTotalItems: false,
    startCursor: "s1",
    endCursor: "e1",
  });
  assert.equal(out.items.length, 1);
});

test("searchAgentInstanceHistoryPage forwards commitStatus/$in, sort and page; blank key → empty page (#630)", async () => {
  let seenInput: Record<string, unknown> | undefined;
  const client = fakeSdkClient({
    searchAgentInstanceHistory: async (input) => {
      seenInput = input;
      return { items: [], page: { totalItems: 0, hasMoreTotalItems: false, endCursor: null } };
    },
  });
  const engine = new SdkEngineClient(client);
  const out = await engine.searchAgentInstanceHistoryPage("ai-1", {
    filter: { commitStatus: { $in: ["PENDING", "DISCARDED", "COMMITTED"] }, jobKey: "9" },
    sort: [{ field: "historyItemKey" }],
    page: { limit: 50 },
  });
  assert.deepEqual(seenInput, {
    agentInstanceKey: "ai-1",
    filter: { commitStatus: { $in: ["PENDING", "DISCARDED", "COMMITTED"] }, jobKey: "9" },
    sort: [{ field: "historyItemKey" }],
    page: { limit: 50 },
  });
  assert.deepEqual(out, {
    items: [],
    page: { totalItems: 0, hasMoreTotalItems: false, startCursor: null, endCursor: null },
  });
  seenInput = undefined;
  const blank = await engine.searchAgentInstanceHistoryPage("  ");
  assert.equal(seenInput, undefined, "no request for a blank key");
  assert.equal(blank.items.length, 0);
});

test("getAgentInstance reads-as-absence on a blank key and on a fetch error", async () => {
  let calls = 0;
  const client = fakeSdkClient({
    getAgentInstance: async (input) => {
      calls++;
      if (input.agentInstanceKey === "boom") throw new Error("404");
      return { agentInstanceKey: input.agentInstanceKey, status: "COMPLETED", processInstanceKey: "10" };
    },
  });
  const engine = new SdkEngineClient(client);

  assert.equal(await engine.getAgentInstance("   "), null, "blank key → null without a fetch");
  assert.equal(calls, 0);

  assert.equal(await engine.getAgentInstance("boom"), null, "a failed fetch is absence, not a throw");

  assert.deepEqual(await engine.getAgentInstance(" ai-7 "), {
    agentInstanceKey: "ai-7",
    status: "COMPLETED",
    processInstanceKey: "10",
  });
});

// ── Spec-coverage guard (issue #630) ────────────────────────────────────────────────────────
// Enumerate the engine's GENERATED agent search filter types (`types.gen.d.ts`, derived from the
// engine's OpenAPI spec and shipped by `@nanobpm/engine-wasm/readmodel-types`) and prove the
// `SdkEngineClient` forwards every one of their properties to the wire. The compile-time half is
// structural (`AgentInstanceFilter`/`AgentHistoryFilter` ARE the generated types); this runtime
// half fails the moment the adapter stops forwarding a spec filter property (e.g. a re-introduced
// hand-picked selector list), so the client surface cannot silently fall behind the engine again.
async function generatedTypeProperties(typeName: string): Promise<string[]> {
  const { readFile } = await import("node:fs/promises");
  const entry = new URL(import.meta.resolve("@nanobpm/engine-wasm/readmodel-types"));
  const source = await readFile(new URL("./types.gen.d.ts", entry), "utf8");
  const start = source.indexOf(`export type ${typeName} = {`);
  assert.notEqual(start, -1, `generated type ${typeName} not found`);
  const body = source.slice(start, source.indexOf("\n};", start));
  const props = [...body.matchAll(/^ {4}(\w+)\??:/gm)].map((m) => m[1] ?? "");
  assert.ok(props.length > 0, `generated type ${typeName} has no properties`);
  return props;
}

test("spec-coverage guard: searchAgentInstancesPage forwards every generated AgentInstanceFilter property", async () => {
  const props = await generatedTypeProperties("AgentInstanceFilter");
  for (const expected of ["lastUpdatedDate", "creationDate", "agentDefinitionKey", "tenantId"]) {
    assert.ok(props.includes(expected), `spec filter lists ${expected}`);
  }
  let seen: Record<string, unknown> | undefined;
  const engine = new SdkEngineClient(
    fakeSdkClient({
      searchAgentInstances: async (input) => {
        seen = input.filter;
        return { items: [] };
      },
    }),
  );
  const filter = Object.fromEntries(props.map((p) => [p, { $exists: true }]));
  await engine.searchAgentInstancesPage({ filter });
  assert.deepEqual(Object.keys(seen ?? {}).sort(), [...props].sort());
});

test("spec-coverage guard: searchAgentInstanceHistoryPage forwards every generated AgentInstanceHistoryFilter property", async () => {
  const props = await generatedTypeProperties("AgentInstanceHistoryFilter");
  for (const expected of ["commitStatus", "jobKey", "historyItemKey", "producedAt"]) {
    assert.ok(props.includes(expected), `spec filter lists ${expected}`);
  }
  let seen: Record<string, unknown> | undefined;
  const engine = new SdkEngineClient(
    fakeSdkClient({
      searchAgentInstanceHistory: async (input) => {
        seen = input.filter;
        return { items: [] };
      },
    }),
  );
  const filter = Object.fromEntries(props.map((p) => [p, { $exists: true }]));
  await engine.searchAgentInstanceHistoryPage("ai-1", { filter });
  assert.deepEqual(Object.keys(seen ?? {}).sort(), [...props].sort());
});

test("spec-coverage guard: searchAgentInstanceHistory reads back every generated per-turn metric (#806)", async () => {
  const props = await generatedTypeProperties("AgentInstanceHistoryItemMetrics");
  for (const expected of ["reasoningTokenCount", "cacheCreationTokenCount", "cacheReadTokenCount"]) {
    assert.ok(props.includes(expected), `spec metrics list ${expected}`);
  }
  // A distinct non-zero value per property, so a dropped, zeroed or crossed-over metric fails.
  const reported = Object.fromEntries(props.map((p, i) => [p, i + 1]));
  const unreported = Object.fromEntries(props.map((p) => [p, null]));
  const engine = new SdkEngineClient(
    fakeSdkClient({
      searchAgentInstanceHistory: async () => ({
        items: [reported, unreported].map((metrics, i) => ({
          historyItemKey: `h-${i}`,
          agentInstanceKey: "ai-1",
          role: "ASSISTANT",
          metrics,
        })),
      }),
    }),
  );
  const out = await engine.searchAgentInstanceHistory("ai-1");
  assert.deepEqual(
    out.map((r) => r.metrics),
    [reported, Object.fromEntries(props.map((p) => [p, 0]))],
    "every engine metric is passed through; null maps to 0",
  );
});

test("spec-coverage guard: searchAgentInstances and getAgentInstance read back every generated aggregate metric (#814)", async () => {
  const props = await generatedTypeProperties("AgentInstanceMetrics");
  for (const expected of ["reasoningTokenCount", "cacheCreationTokenCount", "cacheReadTokenCount"]) {
    assert.ok(props.includes(expected), `spec metrics list ${expected}`);
  }
  // A distinct non-zero value per property, so a dropped, zeroed or crossed-over total fails.
  const metrics = Object.fromEntries(props.map((p, i) => [p, i + 1]));
  const row = { agentInstanceKey: "ai-1", processInstanceKey: "10", status: "COMPLETED", metrics };
  const engine = new SdkEngineClient(
    fakeSdkClient({
      searchAgentInstances: async () => ({ items: [row] }),
      getAgentInstance: async () => row,
    }),
  );
  const found = await engine.searchAgentInstances();
  assert.deepEqual(found.map((r) => r.metrics), [metrics]);
  assert.deepEqual((await engine.getAgentInstance("ai-1"))?.metrics, metrics);
});

test("source-compat guard: an AgentInstanceMetrics built without the #814 totals still typechecks", async () => {
  // Enforced by `npm run typecheck`: a new REQUIRED field on this public type breaks this literal.
  const legacy: AgentInstanceMetrics = { inputTokens: 1, outputTokens: 2, modelCalls: 1, toolCalls: 0 };
  // The engine client itself always fills the totals, so its readers see 0 for an older engine.
  const row = { agentInstanceKey: "ai-1", processInstanceKey: "10", status: "COMPLETED", metrics: legacy };
  const engine = new SdkEngineClient(fakeSdkClient({ getAgentInstance: async () => row }));
  assert.deepEqual((await engine.getAgentInstance("ai-1"))?.metrics, {
    ...legacy,
    reasoningTokenCount: 0,
    cacheCreationTokenCount: 0,
    cacheReadTokenCount: 0,
  });
});

/** Every property of a generated filter type — fields AND the logical-OR `$or` member — following
 *  its intersections (`ProcessInstanceFilter = ProcessInstanceFilterFields & { $or? }` →
 *  `BaseProcessInstanceFilterFields & { … }`), so a composite spec filter is enumerated whole. */
async function generatedFilterProperties(typeName: string): Promise<string[]> {
  const { readFile } = await import("node:fs/promises");
  const entry = new URL(import.meta.resolve("@nanobpm/engine-wasm/readmodel-types"));
  const source = await readFile(new URL("./types.gen.d.ts", entry), "utf8");
  const collect = (name: string): string[] => {
    const head = `export type ${name} = `;
    const start = source.indexOf(head);
    assert.notEqual(start, -1, `generated type ${name} not found`);
    const decl = source.slice(start + head.length, source.indexOf("\n};", start));
    const bases = [...decl.matchAll(/^(\w+) & /gm)].map((m) => m[1] ?? "");
    const own = [...decl.matchAll(/^ {4}([\w$]+)\?:/gm)].map((m) => m[1] ?? "");
    return [...bases.flatMap(collect), ...own];
  };
  const props = [...new Set(collect(typeName))];
  assert.ok(props.length > 0, `generated type ${typeName} has no properties`);
  return props;
}

// Spec-coverage guard (issue #636): every other search forwards every generated filter property
// too — no hand-picked selector list can fall behind the spec. The table is pinned to the WHOLE
// `search*Page` surface by the exhaustiveness test below, so a new paged search cannot skip it.
const SPEC_COVERAGE_CASES = [
  {
    op: "searchProcessInstancesPage",
    typeName: "ProcessInstanceFilter",
    expected: ["processDefinitionKey", "startDate", "hasIncident", "parentProcessInstanceKey", "$or"],
    run: (engine: SdkEngineClient, filter: Record<string, unknown>) =>
      engine.searchProcessInstancesPage({ filter }),
  },
  {
    op: "searchUserTasksPage",
    typeName: "UserTaskFilter",
    expected: ["assignee", "candidateGroup", "dueDate", "processInstanceKey", "$or"],
    run: (engine: SdkEngineClient, filter: Record<string, unknown>) =>
      engine.searchUserTasksPage({ filter }),
  },
  {
    op: "searchVariablesPage",
    typeName: "VariableFilter",
    expected: ["name", "value", "scopeKey", "isTruncated"],
    run: (engine: SdkEngineClient, filter: Record<string, unknown>) =>
      engine.searchVariablesPage({ filter }),
  },
  {
    op: "searchElementInstancesPage",
    typeName: "ElementInstanceFilter",
    expected: ["processInstanceKey", "elementId", "state", "type", "hasIncident", "$or"],
    run: (engine: SdkEngineClient, filter: Record<string, unknown>) =>
      engine.searchElementInstancesPage({ filter }),
  },
  {
    op: "searchElementInstanceWaitStatesPage",
    typeName: "ElementInstanceWaitStateFilter",
    expected: ["processInstanceKey", "elementId", "waitStateType", "rootProcessInstanceKey"],
    run: (engine: SdkEngineClient, filter: Record<string, unknown>) =>
      engine.searchElementInstanceWaitStatesPage({ filter }),
  },
  {
    op: "searchIncidentsPage",
    typeName: "IncidentFilter",
    expected: ["processInstanceKey", "state", "errorType", "jobKey", "creationTime"],
    run: (engine: SdkEngineClient, filter: Record<string, unknown>) =>
      engine.searchIncidentsPage({ filter }),
  },
  {
    op: "searchJobsPage",
    typeName: "JobFilter",
    expected: ["processInstanceKey", "state", "type", "elementId", "worker", "kind", "deadline"],
    run: (engine: SdkEngineClient, filter: Record<string, unknown>) =>
      engine.searchJobsPage({ filter }),
  },
] as const;

/** The paged searches whose filter is covered by a dedicated agent spec-coverage test above. */
const AGENT_SPEC_COVERED = ["searchAgentInstancesPage", "searchAgentInstanceHistoryPage"];

test("spec-coverage guard covers EVERY paged search operation on EngineClient (#636)", () => {
  const paged = ENGINE_CLIENT_METHODS.filter((m) => /^search\w*Page$/.test(m)).sort();
  const covered = [...SPEC_COVERAGE_CASES.map((c) => c.op), ...AGENT_SPEC_COVERED].sort();
  assert.deepEqual(covered, paged, "add the new search*Page operation to SPEC_COVERAGE_CASES");
  // …and every non-paged search has its paged twin, so none can stay on a hand-written filter.
  for (const m of ENGINE_CLIENT_METHODS.filter((n) => /^search\w*s$/.test(n))) {
    assert.ok(paged.some((p) => p === `${m}Page`), `${m} has a ${m}Page twin`);
  }
});

for (const { op, typeName, expected, run } of SPEC_COVERAGE_CASES) {
  test(`spec-coverage guard: ${op} forwards every generated ${typeName} property (#636)`, async () => {
    const props = await generatedFilterProperties(typeName);
    for (const e of expected) assert.ok(props.includes(e), `spec filter lists ${e}`);
    let seen: Record<string, unknown> | undefined;
    const capture = async (input: { filter?: Record<string, unknown> }) => {
      seen = input.filter;
      return { items: [] };
    };
    const engine = new SdkEngineClient(
      fakeSdkClient({
        searchProcessInstances: capture,
        searchUserTasks: capture,
        searchVariables: capture,
        searchElementInstances: capture,
        searchElementInstanceWaitStates: capture,
        searchIncidents: capture,
        searchJobs: capture,
      }),
    );
    // `$or` (issue #732) carries alternative groups of nested FIELD filters; every other property
    // gets an advanced-operator value. The whole filter must reach the wire verbatim.
    const fields = props.filter((p) => p !== "$or");
    const filter: Record<string, unknown> = Object.fromEntries(fields.map((p) => [p, { $exists: true }]));
    if (props.includes("$or")) {
      filter.$or = [
        Object.fromEntries(fields.map((p) => [p, { $exists: true }])),
        { [fields[0] ?? ""]: { $exists: false } },
      ];
    }
    await run(engine, filter);
    assert.deepEqual(Object.keys(seen ?? {}).sort(), [...props].sort());
    assert.deepEqual(seen, filter, `${op} forwards the filter (including any $or groups) verbatim`);
  });
}

test("search*Page forward sort and page and return the engine page info (#636)", async () => {
  const seen: Record<string, unknown>[] = [];
  const page = { totalItems: 9, hasMoreTotalItems: true, startCursor: "s", endCursor: "e" };
  const engine = new SdkEngineClient(
    fakeSdkClient({
      searchProcessInstances: async (input) => {
        seen.push(input);
        return { items: [{ processInstanceKey: "1", state: "ACTIVE" }], page };
      },
      searchUserTasks: async (input) => {
        seen.push(input);
        return { items: [{ userTaskKey: "2" }], page };
      },
      searchVariables: async (input) => {
        seen.push(input);
        return {
          items: [{ variableKey: "3", name: "x", value: "1", processInstanceKey: "1" }],
          page,
        };
      },
    }),
  );
  const pi = await engine.searchProcessInstancesPage({
    filter: { state: { $in: ["ACTIVE", "COMPLETED"] }, startDate: { $gte: "2026-01-01T00:00:00Z" } },
    sort: [{ field: "startDate", order: "DESC" }],
    page: { limit: 5, after: "c0" },
  });
  const ut = await engine.searchUserTasksPage({
    filter: { state: "CREATED", assignee: { $in: ["a", "b"] } },
    page: { limit: 1 },
  });
  const vars = await engine.searchVariablesPage({ filter: { name: { $like: "pr*" } }, page: { from: 2 } });
  assert.deepEqual(seen, [
    {
      filter: { state: { $in: ["ACTIVE", "COMPLETED"] }, startDate: { $gte: "2026-01-01T00:00:00Z" } },
      sort: [{ field: "startDate", order: "DESC" }],
      page: { limit: 5, after: "c0" },
    },
    { filter: { state: "CREATED", assignee: { $in: ["a", "b"] } }, page: { limit: 1 } },
    { filter: { name: { $like: "pr*" } }, page: { from: 2 } },
  ]);
  for (const out of [pi, ut, vars]) {
    assert.deepEqual(out.page, page);
    assert.equal(out.items.length, 1);
  }
});

test("job/incident/element-instance/wait-state search*Page forward sort and page and return the engine page info (#636)", async () => {
  const seen: Record<string, unknown>[] = [];
  const page = { totalItems: 7, hasMoreTotalItems: false, startCursor: "s", endCursor: "e" };
  const reply = (item: Record<string, unknown>) => async (input: Record<string, unknown>) => {
    seen.push(input);
    return { items: [item], page };
  };
  const engine = new SdkEngineClient(
    fakeSdkClient({
      searchJobs: reply({ jobKey: "1", type: "t", state: "CREATED", processInstanceKey: "9" }),
      searchIncidents: reply({ incidentKey: "2", processInstanceKey: "9", state: "ACTIVE" }),
      searchElementInstances: reply({ elementInstanceKey: "3", processInstanceKey: "9", elementId: "a", state: "ACTIVE" }),
      searchElementInstanceWaitStates: reply({
        elementInstanceKey: "4",
        processInstanceKey: "9",
        elementId: "a",
        waitStateType: "JOB",
        details: { jobType: "t" },
      }),
    }),
  );
  const jobs = await engine.searchJobsPage({
    filter: { state: { $in: ["CREATED", "FAILED"] }, retries: { $lte: 0 } },
    sort: [{ field: "deadline", order: "ASC" }],
    page: { limit: 3, after: "c0" },
  });
  const incidents = await engine.searchIncidentsPage({
    filter: { errorType: "JOB_NO_RETRIES" },
    sort: [{ field: "creationTime", order: "DESC" }],
    page: { from: 1 },
  });
  const elements = await engine.searchElementInstancesPage({
    filter: { $or: [{ elementId: "a" }, { type: "USER_TASK" }] },
    page: { limit: 2 },
  });
  const waits = await engine.searchElementInstanceWaitStatesPage({
    filter: { waitStateType: { $in: ["JOB", "MESSAGE"] } },
    page: { limit: 4 },
  });
  assert.deepEqual(seen, [
    {
      filter: { state: { $in: ["CREATED", "FAILED"] }, retries: { $lte: 0 } },
      sort: [{ field: "deadline", order: "ASC" }],
      page: { limit: 3, after: "c0" },
    },
    { filter: { errorType: "JOB_NO_RETRIES" }, sort: [{ field: "creationTime", order: "DESC" }], page: { from: 1 } },
    { filter: { $or: [{ elementId: "a" }, { type: "USER_TASK" }] }, page: { limit: 2 } },
    { filter: { waitStateType: { $in: ["JOB", "MESSAGE"] } }, page: { limit: 4 } },
  ]);
  for (const out of [jobs, incidents, elements, waits]) {
    assert.deepEqual(out.page, page);
    assert.equal(out.items.length, 1);
  }
  // The non-paged reads are exactly the first page's items, through the same request builder.
  assert.deepEqual(await engine.searchJobs({ type: " t " }), jobs.items);
  assert.deepEqual(seen.at(-1), { filter: { type: "t" } }, "a legacy bare-string selector is still trimmed");
});

test("paginate walks every job and incident page, through an empty last page (#803)", async () => {
  // Two full pages, then the engine's empty last page (no cursor): the total is an exact multiple of
  // the page size, so only the empty page tells the walk it is done.
  const PAGES: Record<string, { keys: string[]; endCursor: string | null }> = {
    first: { keys: ["1", "2"], endCursor: "c1" },
    c1: { keys: ["3", "4"], endCursor: "c2" },
    c2: { keys: [], endCursor: null },
  };
  const seen: Record<string, unknown>[] = [];
  const serve = (row: (key: string) => Record<string, unknown>) => async (input: Record<string, unknown>) => {
    seen.push(input);
    const after = isRecord(input.page) && typeof input.page.after === "string" ? input.page.after : "first";
    const served = PAGES[after];
    assert.ok(served, `unexpected cursor ${after}`);
    return {
      items: served.keys.map(row),
      page: { totalItems: 4, hasMoreTotalItems: false, startCursor: null, endCursor: served.endCursor },
    };
  };
  const engine = new SdkEngineClient(
    fakeSdkClient({
      searchJobs: serve((jobKey) => ({ jobKey, type: "t", state: "CREATED", processInstanceKey: "9" })),
      searchIncidents: serve((incidentKey) => ({ incidentKey, processInstanceKey: "9", state: "ACTIVE" })),
    }),
  );
  const filter = { processInstanceKey: "9" };
  const requests = [
    { filter, page: { limit: 2 } },
    { filter, page: { after: "c1", limit: 2 } },
    { filter, page: { after: "c2", limit: 2 } },
  ];

  const jobs: string[] = [];
  for await (const j of paginate((page) => engine.searchJobsPage({ filter, page }), { limit: 2 })) jobs.push(j.jobKey);
  assert.deepEqual(jobs, ["1", "2", "3", "4"]);
  assert.deepEqual(seen.splice(0), requests, "every job page keeps the filter and the page size");

  const incidents: string[] = [];
  for await (const i of paginate((page) => engine.searchIncidentsPage({ filter, page }), { limit: 2 })) {
    incidents.push(i.incidentKey);
  }
  assert.deepEqual(incidents, ["1", "2", "3", "4"]);
  assert.deepEqual(seen, requests, "every incident page keeps the filter and the page size");
});

test("job/incident/element-instance/wait-state searches reject blank legacy selectors and out-of-floor wait types (#636, #725)", async () => {
  let calls = 0;
  const count = async () => {
    calls++;
    return { items: [] };
  };
  const engine = new SdkEngineClient(
    fakeSdkClient({
      searchJobs: count,
      searchIncidents: count,
      searchElementInstances: count,
      searchElementInstanceWaitStates: count,
    }),
  );
  await assert.rejects(engine.searchJobs({ worker: "  " }), SearchFilterValidationError);
  await assert.rejects(engine.searchJobsPage({ filter: { processInstanceKey: "" } }), SearchFilterValidationError);
  await assert.rejects(engine.searchIncidentsPage({ filter: { processInstanceKey: " " } }), SearchFilterValidationError);
  await assert.rejects(engine.searchElementInstances({ elementId: " " }), SearchFilterValidationError);
  await assert.rejects(engine.searchElementInstanceWaitStates({ processInstanceKey: "" }), SearchFilterValidationError);
  // The deployed floor is enforced under every operator that names a type, not just a bare value.
  const outOfFloor: WaitStateTypeFilterProperty[] = ["TIMER", { $eq: "SIGNAL" }, { $neq: "CONDITION" }, { $in: ["JOB", "TIMER"] }];
  for (const waitStateType of outOfFloor) {
    await assert.rejects(
      engine.searchElementInstanceWaitStatesPage({ filter: { waitStateType } }),
      UnsupportedWaitStateTypeError,
    );
  }
  assert.equal(calls, 0, "a rejected request never reaches the engine");
  await engine.searchElementInstanceWaitStatesPage({ filter: { waitStateType: { $in: ["JOB", "USER_TASK"] } } });
  assert.equal(calls, 1, "an in-floor advanced selector is forwarded");
});

test("searchProcessInstances: legacy processInstanceKeys → $in with a capped page; blank selectors rejected (#636, #725)", async () => {
  const seen: Record<string, unknown>[] = [];
  const engine = new SdkEngineClient(
    fakeSdkClient({
      searchProcessInstances: async (input) => {
        seen.push(input);
        return { items: [] };
      },
    }),
  );
  await engine.searchProcessInstances({
    processInstanceKeys: [" 1 ", "2"],
    rootProcessInstanceKey: " 9 ",
  });
  await assert.rejects(engine.searchProcessInstances({ processInstanceKeys: ["  "] }), SearchFilterValidationError);
  await assert.rejects(
    engine.searchProcessInstances({ processInstanceKeys: ["1"], processDefinitionId: "   " }),
    SearchFilterValidationError,
  );
  await engine.searchProcessInstancesPage({ filter: { processInstanceKeys: ["1"] }, page: { limit: 50 } });
  assert.deepEqual(seen, [
    { filter: { processInstanceKey: { $in: ["1", "2"] }, rootProcessInstanceKey: "9" }, page: { limit: 2 } },
    { filter: { processInstanceKey: { $in: ["1"] } }, page: { limit: 50 } },
  ]);
  await assert.rejects(
    engine.searchProcessInstances({ processInstanceKeys: ["1"], processInstanceKey: "2" }),
    TypeError,
  );
});

test("agent search filters: a generated string filter is forwarded verbatim, so bare and $eq forms agree (#637 review)", async () => {
  const seen: Record<string, unknown>[] = [];
  const client = fakeSdkClient({
    searchAgentInstances: async (input) => {
      seen.push(input.filter ?? {});
      return { items: [] };
    },
  });
  const engine = new SdkEngineClient(client);
  for (const tenantId of ["", " t1 ", "t1"]) {
    await engine.searchAgentInstancesPage({ filter: { tenantId } });
    await engine.searchAgentInstancesPage({ filter: { tenantId: { $eq: tenantId } } });
  }
  assert.deepEqual(seen, [
    { tenantId: "" },
    { tenantId: { $eq: "" } },
    { tenantId: " t1 " },
    { tenantId: { $eq: " t1 " } },
    { tenantId: "t1" },
    { tenantId: { $eq: "t1" } },
  ]);
  // The legacy selectors are trimmed; a blank one is rejected, never dropped (#725).
  seen.length = 0;
  await engine.searchAgentInstancesPage({ filter: { processInstanceKey: " 42 " } });
  assert.deepEqual(seen, [{ processInstanceKey: "42" }]);
  await assert.rejects(
    engine.searchAgentInstancesPage({ filter: { processInstanceKey: "42", elementId: "  " } }),
    SearchFilterValidationError,
  );
  assert.equal(seen.length, 1);
});

// Retry-later (issue #696): fail with back-off, keeping the job's current retries.
type RetryLaterFailBody = { errorMessage: string; retries?: number; retryBackOff?: number };
function retryLaterJob(
  variables: Record<string, unknown>,
  sink: { body?: RetryLaterFailBody },
  elementInstanceKey: string | null = "77",
): OcaActivatedJob {
  return {
    jobKey: "j1",
    retries: 3,
    ...(elementInstanceKey === null ? {} : { elementInstanceKey }),
    variables,
    async complete() {
      throw new Error("should not complete");
    },
    async fail(body: RetryLaterFailBody) {
      sink.body = body;
      return "failed";
    },
  };
}

test("registerWorker fails a RetryLaterError with retryBackOff, keeps retries, stamps the deadline", async () => {
  const stamped: unknown[] = [];
  const client = fakeSdkClient({
    async createElementInstanceVariables(input) {
      stamped.push(input);
      return {};
    },
  });
  const engine = new SdkEngineClient(client, undefined, { retryBackOff: true });
  await engine.registerWorker("svc", () => {
    throw new RetryLaterError("rate limited", { backoffMs: 30_000 });
  }, { fetchVariables: ["a"] });
  const rec = client.workers[0];
  assert.deepEqual(rec.cfg.fetchVariables, ["a", RETRY_LATER_UNTIL_VARIABLE]);
  const sink: { body?: RetryLaterFailBody } = {};
  await rec.dispatch(retryLaterJob({}, sink));
  assert.deepEqual(sink.body, { errorMessage: "rate limited", retries: 3, retryBackOff: 30_000 });
  assert.equal(stamped.length, 1, "the bounded-total deadline is stamped once");
});

test("registerWorker fails a RetryLaterError normally once the bounded total has passed", async () => {
  const client = fakeSdkClient();
  const engine = new SdkEngineClient(client, undefined, { retryBackOff: true });
  await engine.registerWorker("svc", () => {
    throw new RetryLaterError("still down", { backoffMs: 30_000 });
  });
  const sink: { body?: RetryLaterFailBody } = {};
  await client.workers[0].dispatch(retryLaterJob({ [RETRY_LATER_UNTIL_VARIABLE]: Date.now() - 1 }, sink));
  assert.deepEqual(sink.body, { errorMessage: "still down" }, "a plain retry-consuming failure");
});

test("registerWorker fails a RetryLaterError normally when the deadline cannot be stamped (no elementInstanceKey)", async () => {
  const stamped: unknown[] = [];
  const client = fakeSdkClient({
    async createElementInstanceVariables(input) {
      stamped.push(input);
      return {};
    },
  });
  const engine = new SdkEngineClient(client, undefined, { retryBackOff: true });
  await engine.registerWorker("svc", () => {
    throw new RetryLaterError("rate limited", { backoffMs: 30_000 });
  });
  const sink: { body?: RetryLaterFailBody } = {};
  await client.workers[0].dispatch(retryLaterJob({}, sink, null));
  assert.deepEqual(sink.body, { errorMessage: "rate limited" }, "a plain retry-consuming failure");
  assert.equal(stamped.length, 0);
});

test("registerWorker fails a RetryLaterError normally when the transport may drop retryBackOff (default)", async () => {
  const client = fakeSdkClient({ async createElementInstanceVariables() { return {}; } });
  const engine = new SdkEngineClient(client);
  await engine.registerWorker("svc", () => {
    throw new RetryLaterError("rate limited", { backoffMs: 30_000 });
  });
  const sink: { body?: RetryLaterFailBody } = {};
  await client.workers[0].dispatch(retryLaterJob({}, sink));
  assert.deepEqual(sink.body, { errorMessage: "rate limited" }, "no hot loop: a plain retry-consuming failure");
});

test("createOcaEngineClient enables retry-later back-off only on the REST transport (or explicit opt-in)", async () => {
  for (const [transport, retryBackOff, expectBackOff] of [
    ["rest", undefined, true], ["REST", undefined, true], [" rest ", undefined, true], ["auto", undefined, false], ["falcon", undefined, false], [undefined, undefined, false], ["auto", true, true],
  ] as const) {
    const client = fakeSdkClient({ async createElementInstanceVariables() { return {}; } });
    const engine = await createOcaEngineClient({
      restAddress: "http://x", client, ...(transport ? { transport } : {}), ...(retryBackOff === undefined ? {} : { retryBackOff }),
    });
    await engine.registerWorker("svc", () => {
      throw new RetryLaterError("rl", { backoffMs: 30_000 });
    });
    const sink: { body?: RetryLaterFailBody } = {};
    await client.workers[0].dispatch(retryLaterJob({}, sink));
    assert.equal(sink.body?.retryBackOff, expectBackOff ? 30_000 : undefined, `transport=${transport}`);
  }
});

test("registerWorker keeps an empty fetchVariables list empty (= all variables)", async () => {
  const client = fakeSdkClient();
  const engine = new SdkEngineClient(client);
  await engine.registerWorker("svc", () => ({}), { fetchVariables: [] });
  assert.deepEqual(client.workers[0].cfg.fetchVariables, []);
});

test("registerWorker hides the internal retry-later variable from handler variables", async () => {
  const client = fakeSdkClient();
  const engine = new SdkEngineClient(client);
  const seen: Record<string, unknown>[] = [];
  await engine.registerWorker("svc", (job) => {
    seen.push(job.variables);
    return {};
  }, { fetchVariables: ["keep"] });
  const job = retryLaterJob({ keep: 1, [RETRY_LATER_UNTIL_VARIABLE]: Date.now() + 1000 }, {});
  job.complete = async () => "ok";
  await client.workers[0].dispatch(job);
  assert.deepEqual(seen, [{ keep: 1 }]);
});

test("searchVariables with a userTaskKey reads the task's effective variables (#704)", async () => {
  const seen: unknown[] = [];
  const client = fakeSdkClient({
    async searchVariables() {
      throw new Error("a task-scoped read must not fall back to the flat variables search");
    },
    async searchUserTaskEffectiveVariables(input, consistency) {
      seen.push(input, consistency);
      return {
        items: [
          { variableKey: "1", name: "top", value: "1", scopeKey: "3", processInstanceKey: "3", isTruncated: false },
          { variableKey: "2", name: "label", value: "\"A\"", scopeKey: "6", processInstanceKey: "3", isTruncated: false },
          { variableKey: "9", name: "stray", value: "0", scopeKey: "99", processInstanceKey: "99", isTruncated: false },
        ],
      };
    },
  });
  const engine = new SdkEngineClient(client);
  const rows = await engine.searchVariables({ processInstanceKey: "3", userTaskKey: "11" });
  assert.deepEqual(seen, [{ userTaskKey: "11", page: { from: 0, limit: 100 } }, { consistency: { waitUpToMs: 0 } }]);
  assert.deepEqual(rows.map((r) => [r.name, r.scopeKey]), [["top", "3"], ["label", "6"]]);
  seen.length = 0;
  await engine.searchVariables({ userTaskKey: "11", name: "label" });
  assert.deepEqual(seen[0], { userTaskKey: "11", filter: { name: "label" }, page: { from: 0, limit: 100 } });
});

test("effective-variables read walks every offset page (#704)", async () => {
  const pages: unknown[] = [];
  const rows = Array.from({ length: 205 }, (_, i) => ({
    variableKey: String(i + 1), name: `v${i}`, value: "1", scopeKey: "3", processInstanceKey: "3", isTruncated: false,
  }));
  const client = fakeSdkClient({
    async searchUserTaskEffectiveVariables(input) {
      const from = typeof input.page?.from === "number" ? input.page.from : 0;
      const limit = typeof input.page?.limit === "number" ? input.page.limit : 0;
      const page = { from, limit };
      pages.push(page);
      return { items: rows.slice(page.from, page.from + page.limit), page: { totalItems: rows.length } };
    },
  });
  const out = await new SdkEngineClient(client).searchVariables({ userTaskKey: "11" });
  assert.equal(out.length, 205);
  assert.deepEqual(pages, [{ from: 0, limit: 100 }, { from: 100, limit: 100 }, { from: 200, limit: 100 }]);
});

for (const status of [501, 404]) {
  test(`effective-variables ${status} falls back to the flat process-instance search (#704)`, async () => {
    const flat: unknown[] = [];
    const client = fakeSdkClient({
      async searchUserTaskEffectiveVariables() {
        throw Object.assign(new Error("not implemented"), { status });
      },
      async searchVariables(input) {
        flat.push(input);
        return { items: [{ variableKey: "1", name: "top", value: "1", scopeKey: "3", processInstanceKey: "3", isTruncated: false }] };
      },
    });
    const engine = new SdkEngineClient(client);
    const rows = await engine.searchVariables({ processInstanceKey: "3", userTaskKey: "11" });
    assert.deepEqual(rows.map((r) => r.name), ["top"]);
    assert.deepEqual(flat, [{ filter: { processInstanceKey: "3", scopeKey: "3" } }]);
    // No instance to bound the fallback: fail closed rather than list every instance's variables.
    assert.deepEqual(await engine.searchVariables({ userTaskKey: "11" }), []);
    assert.equal(flat.length, 1);
  });
}

test("effective-variables errors other than 501/404 propagate (#704)", async () => {
  const client = fakeSdkClient({
    async searchUserTaskEffectiveVariables() {
      throw Object.assign(new Error("boom"), { status: 500 });
    },
  });
  await assert.rejects(new SdkEngineClient(client).searchVariables({ processInstanceKey: "3", userTaskKey: "11" }), /boom/);
});

test("userTaskSearchRequest forwards the exact-match `name` filter verbatim (blank and padded)", () => {
  assert.deepEqual(userTaskSearchRequest({ filter: { name: "" } }).filter, { name: "" });
  assert.deepEqual(userTaskSearchRequest({ filter: { name: "  Review  " } }).filter, { name: "  Review  " });
});

test("legacy trimming is scoped per operation: exact-match selectors outside it are forwarded verbatim (#721 review)", () => {
  // Agent search: processDefinitionId is an exact string filter, never trimmed or widened.
  assert.deepEqual(agentInstanceSearchRequest({ filter: { processDefinitionId: "" } }).filter, { processDefinitionId: "" });
  assert.deepEqual(agentInstanceSearchRequest({ filter: { processDefinitionId: " p " } }).filter, { processDefinitionId: " p " });
  // User-task search: elementId is exact; only the process-instance linkage keys keep the legacy rule.
  assert.deepEqual(userTaskSearchRequest({ filter: { elementId: "" } }).filter, { elementId: "" });
  assert.deepEqual(userTaskSearchRequest({ filter: { elementId: " t " } }).filter, { elementId: " t " });
  assert.deepEqual(
    userTaskSearchRequest({ filter: { processInstanceKey: " 1 ", parentProcessInstanceKey: " 3 " } }).filter,
    { processInstanceKey: "1", parentProcessInstanceKey: "3" },
  );
  // Process-instance search keeps its legacy processDefinitionId and linkage-key trimming.
  assert.deepEqual(
    processInstanceSearchRequest({ filter: { processDefinitionId: " p ", parentProcessInstanceKey: " 2 " } }).filter,
    { processDefinitionId: "p", parentProcessInstanceKey: "2" },
  );
});

test("variableSearchRequest trims a padded legacy `name` selector", () => {
  assert.deepEqual(variableSearchRequest({ filter: { name: "  total " } }).filter, { name: "total" });
});

// Issue #725: a blank legacy key/id selector fails closed (400) — it is never dropped/widened into
// "no filter". One case per search family, for every legacy selector, both "" and whitespace.
const BLANK_SELECTOR_FAMILIES: ReadonlyArray<{ family: string; fields: readonly string[]; build: (filter: Record<string, unknown>) => unknown }> = [
  { family: "searchAgentInstances", fields: ["processInstanceKey", "rootProcessInstanceKey", "elementInstanceKey", "status", "elementId"], build: (filter) => agentInstanceSearchRequest(JSON.parse(JSON.stringify({ filter }))) },
  { family: "searchAgentHistory", fields: ["processInstanceKey", "rootProcessInstanceKey", "elementInstanceKey", "elementId", "role"], build: (filter) => agentHistorySearchRequest(JSON.parse(JSON.stringify({ filter }))) },
  { family: "searchUserTasks", fields: ["processInstanceKey", "parentProcessInstanceKey", "rootProcessInstanceKey"], build: (filter) => userTaskSearchRequest(JSON.parse(JSON.stringify({ filter }))) },
  { family: "searchProcessInstances", fields: ["processInstanceKey", "parentProcessInstanceKey", "rootProcessInstanceKey", "processDefinitionId"], build: (filter) => processInstanceSearchRequest(JSON.parse(JSON.stringify({ filter }))) },
  { family: "searchVariables", fields: ["processInstanceKey", "scopeKey", "name"], build: (filter) => variableSearchRequest(JSON.parse(JSON.stringify({ filter }))) },
];

for (const { family, fields, build } of BLANK_SELECTOR_FAMILIES) {
  test(`${family} rejects a blank legacy selector with a 400 SearchFilterValidationError (#725)`, () => {
    for (const field of fields) {
      for (const blank of ["", "   "]) {
        assert.throws(
          () => build({ [field]: blank }),
          (e: unknown) =>
            e instanceof SearchFilterValidationError && e.status === 400 && e.field === field && e.message.includes(family),
          `${family}.${field}=${JSON.stringify(blank)}`,
        );
      }
    }
  });
}

test("searchProcessInstances rejects a blank `processInstanceKeys` entry instead of dropping it (#725)", () => {
  for (const keys of [[""], [" "], ["1", "  "]]) {
    assert.throws(
      () => processInstanceSearchRequest({ filter: { processInstanceKeys: keys } }),
      (e: unknown) => e instanceof SearchFilterValidationError && e.field === "processInstanceKeys",
    );
  }
  assert.deepEqual(processInstanceSearchRequest({ filter: { processInstanceKeys: [] } }).filter, {});
});

test("splitUserTaskVariableFilter rejects a blank userTaskKey or blank combined selector (#725)", () => {
  assert.throws(() => splitUserTaskVariableFilter({ userTaskKey: " " }), SearchFilterValidationError);
  for (const field of ["processInstanceKey", "scopeKey", "name"]) {
    assert.throws(
      () => splitUserTaskVariableFilter(JSON.parse(JSON.stringify({ userTaskKey: "11", [field]: "  " }))),
      (e: unknown) => e instanceof SearchFilterValidationError && e.field === field,
    );
  }
});

test("SdkEngineClient searches reject a blank selector without calling the engine (#725)", async () => {
  let calls = 0;
  const client = fakeSdkClient({
    async searchUserTasks() { calls++; return { items: [] }; },
    async searchProcessInstances() { calls++; return { items: [] }; },
  });
  const engine = new SdkEngineClient(client);
  await assert.rejects(engine.searchUserTasksPage({ filter: { processInstanceKey: "" } }), SearchFilterValidationError);
  await assert.rejects(engine.searchProcessInstances({ processInstanceKeys: [" "] }), SearchFilterValidationError);
  assert.equal(calls, 0);
});

test("splitUserTaskVariableFilter keeps userTaskKey off the generated filter and rejects selectors it cannot honour (#704, #636)", () => {
  assert.deepEqual(splitUserTaskVariableFilter({ name: { $like: "a*" } }), {
    taskKey: undefined,
    filter: { name: { $like: "a*" } },
  });
  assert.throws(() => splitUserTaskVariableFilter({ userTaskKey: "  ", scopeKey: "3" }), SearchFilterValidationError);
  const split = splitUserTaskVariableFilter({ userTaskKey: "11", processInstanceKey: "3", name: " label " });
  assert.equal(split.taskKey, "11");
  assert.equal(split.processInstanceKey, "3");
  assert.equal(split.name, "label");
  assert.throws(() => splitUserTaskVariableFilter({ userTaskKey: "11", name: { $like: "a*" } }), /plain-string `name`/);
  assert.throws(() => splitUserTaskVariableFilter({ userTaskKey: "11", value: "1" }), /cannot be combined with value/);
});

test("close() does not re-await a worker whose unsubscribe is already draining (issue #449 self-stop)", async () => {
  // A handler that awaits app.stop() keeps its worker's graceful stop pending; the module's bounded
  // unsubscribe owns that wait. close() must not await the same draining worker a second time, or
  // the self-stopping handler deadlocks teardown outside the settlement deadline.
  let release!: () => void;
  const draining = new Promise<void>((resolve) => {
    release = resolve;
  });
  let gracefulStops = 0;
  const client = fakeSdkClient({
    createJobWorker() {
      return {
        start() {},
        stop() {},
        stopGracefully() {
          gracefulStops++;
          return draining;
        },
      };
    },
  });
  const engine = new SdkEngineClient(client);
  const sub = await engine.registerWorker("svc", () => ({}));
  const unsubscribing = sub.unsubscribe();
  const closed = await Promise.race([
    engine.close().then(() => "closed"),
    new Promise((resolve) => setTimeout(() => resolve("hung"), 200)),
  ]);
  assert.equal(closed, "closed");
  assert.equal(gracefulStops, 1);
  release();
  await unsubscribing;
});

test("close() skips a worker unsubscribed while it was draining an earlier one (issue #449 self-stop)", async () => {
  let releaseFirst!: () => void;
  const firstDrain = new Promise<void>((resolve) => {
    releaseFirst = resolve;
  });
  const secondDrain = new Promise<void>(() => {}); // owned by unsubscribe; never re-awaited by close()
  const stops: number[] = [];
  let n = 0;
  const client = fakeSdkClient({
    createJobWorker() {
      const id = n++;
      return {
        start() {},
        stop() {},
        stopGracefully() {
          stops.push(id);
          return id === 0 ? firstDrain : secondDrain;
        },
      };
    },
  });
  const engine = new SdkEngineClient(client);
  await engine.registerWorker("a", () => ({}));
  const second = await engine.registerWorker("b", () => ({}));
  const closing = engine.close().then(() => "closed");
  await new Promise((resolve) => setTimeout(resolve, 0));
  void second.unsubscribe(); // ownership of worker b's drain transfers to unsubscribe()
  releaseFirst();
  const closed = await Promise.race([closing, new Promise((resolve) => setTimeout(() => resolve("hung"), 200))]);
  assert.equal(closed, "closed");
  assert.deepEqual(stops, [0, 1]);
});

test("a concurrent close() shares the in-flight shutdown instead of closing the transport under a drain (issue #449)", async () => {
  let release!: () => void;
  const draining = new Promise<void>((resolve) => {
    release = resolve;
  });
  let transportClosed = false;
  const client = fakeSdkClient({
    createJobWorker() {
      return { start() {}, stop() {}, stopGracefully: () => draining };
    },
    close() {
      transportClosed = true;
    },
  });
  const engine = new SdkEngineClient(client);
  await engine.registerWorker("svc", () => ({}));
  const first = engine.close();
  const second = engine.close();
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(transportClosed, false, "no close may close the transport while a close-owned drain is pending");
  release();
  await Promise.all([first, second]);
  assert.equal(transportClosed, true);
});

test("a close() re-entered synchronously from a worker drain shares the shutdown (issue #449)", async () => {
  let release!: () => void;
  const draining = new Promise<void>((resolve) => {
    release = resolve;
  });
  let transportClosed = false;
  let engine!: SdkEngineClient;
  let reentered: Promise<void> | undefined;
  const client = fakeSdkClient({
    createJobWorker() {
      return {
        start() {},
        stop() {},
        stopGracefully: () => {
          reentered = engine.close(); // synchronous re-entry before the outer close() returned
          return draining;
        },
      };
    },
    close() {
      transportClosed = true;
    },
  });
  engine = new SdkEngineClient(client);
  await engine.registerWorker("svc", () => ({}));
  const first = engine.close();
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(transportClosed, false, "a re-entered close() must not close the transport under the drain");
  release();
  await Promise.all([first, reentered]);
  assert.equal(transportClosed, true);
});

test("close() also drains a worker registered while an earlier drain was pending (issue #449)", async () => {
  let release!: () => void;
  const draining = new Promise<void>((resolve) => {
    release = resolve;
  });
  const stops: number[] = [];
  let n = 0;
  let stoppedBeforeTransportClose: number[] = [];
  const client = fakeSdkClient({
    createJobWorker() {
      const id = n++;
      return {
        start() {},
        stop() {},
        stopGracefully() {
          stops.push(id);
          return id === 0 ? draining : Promise.resolve();
        },
      };
    },
    close() {
      stoppedBeforeTransportClose = [...stops];
    },
  });
  const engine = new SdkEngineClient(client);
  await engine.registerWorker("a", () => ({}));
  const closing = engine.close();
  await new Promise((resolve) => setTimeout(resolve, 0));
  await engine.registerWorker("late", () => ({}));
  release();
  await closing;
  assert.deepEqual(stoppedBeforeTransportClose, [0, 1]);
});

for (const phase of ["stopAllWorkers", "close"] as const) {
  test(`registerWorker() is rejected once close() reaches the final ${phase}() await (issue #449)`, async () => {
    let release!: () => void;
    const blocked = new Promise<void>((resolve) => {
      release = resolve;
    });
    let reached!: () => void;
    const atPhase = new Promise<void>((resolve) => {
      reached = resolve;
    });
    let created = 0;
    const block = () => {
      reached();
      return blocked;
    };
    const client = fakeSdkClient({
      createJobWorker() {
        created++;
        return { start() {}, stop() {} };
      },
      ...(phase === "stopAllWorkers" ? { stopAllWorkers: block } : { close: block }),
    });
    const engine = new SdkEngineClient(client);
    const closing = engine.close();
    await atPhase;
    await assert.rejects(engine.registerWorker("late", () => ({})), /closing|closed/);
    assert.equal(created, 0, "no SDK worker may be created once shutdown is sealed");
    release();
    await closing;
  });
}

// A handler awaiting its own shutdown (app.stop() → engine.close()) keeps the drain that close()
// awaits pending — through a per-worker stopGracefully() (external close draining the worker) or the
// SDK's bulk stopAllWorkers() (worker already unsubscribed). Both must fail closed within the
// settlement deadline instead of deadlocking, leave the transport open, and let a retry finish.
for (const via of ["stopGracefully", "stopAllWorkers"] as const) {
  test(`close() bounds a ${via}() drain that waits on a handler awaiting close() (issue #449)`, async () => {
    let engine!: SdkEngineClient;
    let handlerJoin: Promise<unknown> | undefined;
    let drainCalls = 0;
    // The "handler": joins close() and only lets the drain finish once its close() call settled.
    const drain = () => {
      drainCalls++;
      if (drainCalls > 1) return Promise.resolve(); // the handler is gone on retry
      handlerJoin ??= engine.close().then(
        () => "resolved",
        (e: unknown) => e,
      );
      return handlerJoin.then(() => undefined);
    };
    let transportClosed = false;
    const client = fakeSdkClient({
      createJobWorker() {
        return via === "stopGracefully"
          ? { start() {}, stop() {}, stopGracefully: drain }
          : { start() {}, stop() {} };
      },
      ...(via === "stopAllWorkers" ? { stopAllWorkers: drain } : {}),
      close() {
        transportClosed = true;
      },
    });
    engine = new SdkEngineClient(client, () => {}, { settleTimeoutMs: 30 });
    await engine.registerWorker("svc", () => ({}));
    const outcome = await Promise.race([
      engine.close().then(() => "closed", (e: unknown) => e),
      new Promise((resolve) => setTimeout(() => resolve("hung"), 500)),
    ]);
    assert.ok(outcome instanceof WorkerSettlementError, `expected a settlement error, got ${String(outcome)}`);
    assert.ok((await handlerJoin) instanceof WorkerSettlementError, "the self-stopping handler is released too");
    assert.equal(transportClosed, false, "the transport stays open while the handler may still use it");
    await engine.close(); // retry: the drain has settled, so shutdown completes
    assert.equal(transportClosed, true);
  });
}

// A close() retry after a timed-out first close must not forget the outstanding drain: the worker
// left the live set when the first close started draining it, so a fresh drain would find nothing
// and close the transport/data layer under a still-running handler (issue #449).
for (const via of ["stopGracefully", "stopAllWorkers"] as const) {
  test(`a close() retry awaits the timed-out ${via}() drain before closing the transport (issue #449)`, async () => {
    let finishHandler!: () => void;
    const handlerRunning = new Promise<void>((resolve) => {
      finishHandler = resolve;
    });
    let handlerDone = false;
    void handlerRunning.then(() => {
      handlerDone = true;
    });
    const drain = () => handlerRunning;
    let closedWhileHandlerRunning: boolean | undefined;
    const client = fakeSdkClient({
      createJobWorker() {
        return via === "stopGracefully"
          ? { start() {}, stop() {}, stopGracefully: drain }
          : { start() {}, stop() {} };
      },
      ...(via === "stopAllWorkers" ? { stopAllWorkers: drain } : {}),
      close() {
        closedWhileHandlerRunning = !handlerDone;
      },
    });
    const engine = new SdkEngineClient(client, () => {}, { settleTimeoutMs: 20 });
    await engine.registerWorker("svc", () => ({}));
    await assert.rejects(engine.close(), WorkerSettlementError);
    const retry = engine.close().then(() => "closed", (e: unknown) => e);
    await new Promise((resolve) => setTimeout(resolve, 5));
    assert.equal(closedWhileHandlerRunning, undefined, "the retry must not close while the handler runs");
    finishHandler();
    // The retry may itself time out first; keep retrying until the drain is observed settled.
    let outcome = await retry;
    while (outcome !== "closed") outcome = await engine.close().then(() => "closed", (e: unknown) => e);
    assert.equal(closedWhileHandlerRunning, false, "the transport closes only after the handler finished");
  });
}

test("PROCESS_INSTANCE_STATES is frozen so consumers cannot mutate runtime validation", () => {
  assert.equal(Object.isFrozen(PROCESS_INSTANCE_STATES), true);
  assert.throws(() => Reflect.apply(Array.prototype.pop, PROCESS_INSTANCE_STATES, []), TypeError);
});

test("searchAgentInstancesPage reports responseBytes over every metered response, retries included, isolated per call (#749)", async () => {
  const sizes = new Map<string, number[]>([["a", [10, 32]], ["b", [5]]]);
  const hook: HttpResponseMetrics[] = [];
  const wire = measuringFetch(async (input) => {
    const u = String(input);
    return new Response("{}", { status: 200, headers: { "content-length": u.endsWith("/1") ? "32" : u.endsWith("/0") ? "10" : "5" } });
  }, (m) => hook.push(m));
  const client = fakeSdkClient({
    searchAgentInstances: async (input) => {
      const tenant = String(isRecord(input.filter) ? input.filter.tenantId : "");
      // Tenant "a" retries once (two responses); "b" answers in one.
      const n = sizes.get(tenant)?.length ?? 0;
      for (let i = 0; i < n; i++) {
        await new Promise((r) => setTimeout(r, 1));
        await wire(tenant === "a" ? `http://x/${i}` : "http://x/b", { method: "post" });
      }
      return { items: [], page: { totalItems: 0, hasMoreTotalItems: false, startCursor: null, endCursor: null } };
    },
  });
  const engine = new SdkEngineClient(client);
  const [a, b] = await Promise.all([
    engine.searchAgentInstancesPage({ filter: { tenantId: "a" } }),
    engine.searchAgentInstancesPage({ filter: { tenantId: "b" } }),
  ]);
  assert.equal(a.responseBytes, 42);
  assert.equal(b.responseBytes, 5);
  assert.equal(hook.length, 3);
  assert.deepEqual(hook.find((m) => m.url === "http://x/b"), { method: "POST", url: "http://x/b", status: 200, bytes: 5 });
});

test("searchAgentInstancesPage omits responseBytes when the transport is not metered (#749)", async () => {
  const engine = new SdkEngineClient(fakeSdkClient());
  const out = await engine.searchAgentInstancesPage();
  assert.equal("responseBytes" in out, false);
});

test("jobSearchRequest forwards an explicit null on spec-nullable selectors (deadline/isDenied), drops it elsewhere (#636)", () => {
  // `deadline: null` selects jobs WITHOUT a deadline — dropping it would widen into "every job".
  assert.deepEqual(jobSearchRequest({ filter: { deadline: null, isDenied: null } }).filter, { deadline: null, isDenied: null });
  // A null on a non-nullable selector stays "unset" (dropped), as before.
  assert.deepEqual(
    jobSearchRequest(JSON.parse('{"filter":{"type":null,"worker":null,"deadline":null}}')).filter,
    { deadline: null },
  );
});
