// Conformance guard (issue #341): the WASM test double must implement the *entire*
// `EngineClient` surface, not merely the methods some behavioural test happens to
// exercise. urban grew `getForm`, then `openUserTasks`, on `EngineClient` after this kit
// was first published; a `WasmEngineClient` compiled/published against the older urban
// silently lacked them, so any consumer whose reconciler/poller reached for the new
// accessor hit `TypeError: engine.<method> is not a function` under the fake and had to
// hand-polyfill it in its harness (nanobpm/nano-workforce#309 / #312). A purely
// structural `implements EngineClient` check cannot catch that: it only binds the fake to
// whatever urban version *it* compiled against.
//
// `ENGINE_CLIENT_METHODS` is urban's single runtime source of truth for the interface's
// surface, compile-time-pinned to `keyof EngineClient`. Iterating it here turns the next
// such seam-lag into a red test in *this* repo's CI — the categorical fix for the whole
// "fake lags the SDK" class, not just the one method that bit us this time.

import { test } from "node:test";
import assert from "node:assert/strict";
import {
  type AgentHistorySearchQuery,
  ENGINE_CLIENT_METHODS,
  type EngineJob,
  paginate,
} from "@nanobpm/urban/runtime";
import { clientSidePage, createWasmEngineClient, SPEC_DEFAULT_PAGE_LIMIT } from "./wasm-engine.ts";
import { UnsupportedSearchSelectorError } from "./search-filter.ts";
import { TestEngine } from "@nanobpm/engine-wasm/readmodel";

test("WasmEngineClient implements the full EngineClient method surface", async () => {
  const engine = await createWasmEngineClient();
  try {
    const missing = ENGINE_CLIENT_METHODS.filter((method) => typeof engine[method] !== "function");
    assert.deepEqual(
      missing,
      [],
      `WasmEngineClient is missing EngineClient method(s) [${missing.join(", ")}] — the SDK grew ` +
        "a method the test double lags behind (issue #341). Implement it on WasmEngineClient, " +
        "deriving from an existing method where possible so the two cannot drift.",
    );
  } finally {
    // Guard cleanup: `close` may itself be one of the missing methods this test
    // exists to detect. Calling it unconditionally would throw
    // `TypeError: engine.close is not a function` and mask the actionable
    // assertion above that lists exactly which methods are missing.
    if (typeof engine.close === "function") {
      await engine.close();
    }
  }
});

// Behavioural parity for the seam methods Slice 2 added (nanobpm/nano-ide#488): incident
// reads (`searchIncidents`), the two mutating repair operations (`updateJobRetries` /
// `resolveIncident`) and `setVariables`. The surface guard above already fails if an adapter
// lags a method; these cases additionally pin the *behaviour contract* both adapters must
// satisfy — driven purely through the public `EngineClient` seam (so the same scenario would
// pass against the live `SdkEngineClient` too), exercised here against the in-process WASM
// double. The scenario is one end-to-end incident-repair loop, the exact flow Slice 3's
// mutation debugging tools drive: a worker fails → an incident is raised → an operator reads
// the incident, injects the missing variable, bumps the job's retries, and resolves the
// incident → the re-activated job now succeeds and the instance completes.

/** A single service task (`work`) between a start and end event, with the DI a human-facing
 *  model requires. The `work` job parks until a registered worker serves it. */
const SERVICE_TASK_BPMN = `<?xml version="1.0" encoding="UTF-8"?>
<bpmn:definitions xmlns:bpmn="http://www.omg.org/spec/BPMN/20100524/MODEL"
  xmlns:bpmndi="http://www.omg.org/spec/BPMN/20100524/DI"
  xmlns:dc="http://www.omg.org/spec/DD/20100524/DC"
  xmlns:zeebe="http://camunda.org/schema/zeebe/1.0"
  id="defs_incident" targetNamespace="http://nanobpm.io/conformance">
  <bpmn:process id="incident_repair" isExecutable="true">
    <bpmn:startEvent id="start"><bpmn:outgoing>f1</bpmn:outgoing></bpmn:startEvent>
    <bpmn:sequenceFlow id="f1" sourceRef="start" targetRef="work"/>
    <bpmn:serviceTask id="work">
      <bpmn:extensionElements><zeebe:taskDefinition type="work"/></bpmn:extensionElements>
      <bpmn:incoming>f1</bpmn:incoming><bpmn:outgoing>f2</bpmn:outgoing>
    </bpmn:serviceTask>
    <bpmn:sequenceFlow id="f2" sourceRef="work" targetRef="end"/>
    <bpmn:endEvent id="end"><bpmn:incoming>f2</bpmn:incoming></bpmn:endEvent>
  </bpmn:process>
  <bpmndi:BPMNDiagram id="diagram">
    <bpmndi:BPMNPlane id="plane" bpmnElement="incident_repair">
      <bpmndi:BPMNShape id="start_di" bpmnElement="start"><dc:Bounds x="0" y="0" width="36" height="36"/></bpmndi:BPMNShape>
      <bpmndi:BPMNShape id="work_di" bpmnElement="work"><dc:Bounds x="100" y="-22" width="100" height="80"/></bpmndi:BPMNShape>
      <bpmndi:BPMNShape id="end_di" bpmnElement="end"><dc:Bounds x="300" y="0" width="36" height="36"/></bpmndi:BPMNShape>
    </bpmndi:BPMNPlane>
  </bpmndi:BPMNDiagram>
</bpmn:definitions>`;

test("EngineClient seam: registerWorker accepts a job lock timeout (timeoutMs) option (issue #596)", async () => {
  // Both adapters accept `timeoutMs` on the registerWorker options bag and treat it as the
  // job lock horizon. The WASM double completes jobs synchronously inside drain (its lock
  // never actually expires), so the observable contract pinned here is: registration with
  // the option succeeds and the worker still serves its jobs.
  const engine = await createWasmEngineClient();
  try {
    await engine.deployResources([
      { name: "incident_repair.bpmn", content: SERVICE_TASK_BPMN, contentType: "text/xml" },
    ]);
    const sub = await engine.registerWorker("work", () => ({ done: true }), { timeoutMs: 600_000 });
    assert.equal(sub.jobType, "work");
    const { processInstanceKey } = await engine.createInstance({
      processDefinitionId: "incident_repair",
    });
    const [instance] = await engine.searchProcessInstances({
      processInstanceKeys: [processInstanceKey],
    });
    assert.equal(instance?.state, "COMPLETED", "the timeout-carrying worker served the job");
    await sub.unsubscribe();
  } finally {
    await engine.close();
  }
});

/** Record the lock horizon (`timeout_ms`) the WASM adapter passes to the engine's `activateJobs`
 *  for `jobType`, by wrapping the engine prototype for the duration of `body`. The double completes
 *  jobs synchronously, so the activation argument is the only observable of the lock horizon. */
async function activationTimeouts(jobType: string, body: () => Promise<void>): Promise<number[]> {
  const seen: number[] = [];
  const original = TestEngine.prototype.activateJobs;
  TestEngine.prototype.activateJobs = function (type, maxJobs, timeoutMs, worker, withLease) {
    if (type === jobType) seen.push(timeoutMs);
    return original.call(this, type, maxJobs, timeoutMs, worker, withLease);
  };
  try {
    await body();
  } finally {
    TestEngine.prototype.activateJobs = original;
  }
  return seen;
}

for (const [label, options, expected] of [
  ["an explicit timeoutMs", { timeoutMs: 600_000 }, 600_000],
  ["the default (timeoutMs omitted)", {}, 60_000],
] as const) {
  test(`EngineClient seam (WASM): activation uses ${label} as the job lock horizon (issue #596)`, async () => {
    const engine = await createWasmEngineClient();
    try {
      await engine.deployResources([
        { name: "incident_repair.bpmn", content: SERVICE_TASK_BPMN, contentType: "text/xml" },
      ]);
      const seen = await activationTimeouts("work", async () => {
        await engine.registerWorker("work", () => ({ done: true }), options);
        await engine.createInstance({ processDefinitionId: "incident_repair" });
      });
      assert.ok(seen.length > 0, "the worker activated at least once");
      for (const t of seen) assert.equal(t, expected);
    } finally {
      await engine.close();
    }
  });
}

test("EngineClient seam: searchIncidents / setVariables / updateJobRetries / resolveIncident drive an incident-repair loop", async () => {
  const engine = await createWasmEngineClient();
  try {
    await engine.deployResources([
      { name: "incident_repair.bpmn", content: SERVICE_TASK_BPMN, contentType: "text/xml" },
    ]);

    // The `work` worker: it captures the job key on first sight, then fails (a plain, non-BPMN
    // throw) until the instance carries `fixed: true`. So the first run fails with the variable
    // absent — driving the job out of retries and raising an incident — and a later run, after
    // `setVariables` has injected `fixed: true`, completes. Capturing the job key from the
    // `EngineJob` mirrors how a real consumer (or Slice 3's tool) learns the key to retry.
    let capturedJobKey: string | undefined;
    await engine.registerWorker("work", (job: EngineJob) => {
      capturedJobKey = job.jobKey;
      if (job.variables?.fixed === true) return {};
      throw new Error("work not yet fixed");
    });

    const { processInstanceKey } = await engine.createInstance({
      processDefinitionId: "incident_repair",
    });

    // The failed job (out of retries) has raised exactly one incident on this instance.
    const raised = await engine.searchIncidents();
    assert.equal(raised.length, 1, "one incident should be raised for the failed job");
    const incident = raised[0];
    assert.equal(incident.processInstanceKey, processInstanceKey);
    assert.ok(incident.incidentKey.length > 0, "incident carries a resolvable incidentKey");
    assert.equal(incident.state, "ACTIVE", "an open incident reports ACTIVE");
    assert.equal(incident.elementId, "work");
    assert.ok(
      typeof incident.errorMessage === "string" && incident.errorMessage.length > 0,
      "incident carries the failure's error message",
    );
    assert.ok(capturedJobKey !== undefined, "the worker saw the job key before failing");

    // Filtering: by the owning instance it is returned; by a foreign instance or a
    // non-matching state it is not — the same selector contract both adapters honour.
    assert.equal((await engine.searchIncidents({ processInstanceKey })).length, 1);
    assert.equal(
      (await engine.searchIncidents({ processInstanceKey: "does-not-exist" })).length,
      0,
    );
    assert.equal((await engine.searchIncidents({ state: "RESOLVED" })).length, 0);

    // Repair: inject the variable the worker needs, restore the job's retries, then resolve the
    // incident. Resolving returns the job to the activatable pool; the adapter drains it, the
    // worker re-runs — now seeing `fixed: true` — and completes, so the instance finishes.
    await engine.setVariables({ scopeKey: processInstanceKey, variables: { fixed: true } });
    await engine.updateJobRetries({ jobKey: capturedJobKey, retries: 3 });
    await engine.resolveIncident({ incidentKey: incident.incidentKey });

    // The incident is cleared and the instance ran to completion — proving `setVariables`
    // actually mutated the scope (otherwise the re-run would have failed again).
    assert.deepEqual(await engine.searchIncidents(), []);
    const instances = await engine.searchProcessInstances({
      processInstanceKeys: [processInstanceKey],
    });
    assert.equal(instances.length, 1);
    assert.equal(instances[0].state, "COMPLETED");
  } finally {
    await engine.close();
  }
});

// Behavioural parity for the three engine-truth READ methods added by nanobpm/nano-ide#526/#527/#528
// (`searchVariables`, `searchJobs`, `getProcessDefinitionXml`). The surface guard above already
// fails if an adapter lags one; these cases pin the *behaviour contract* both adapters must satisfy,
// driven purely through the public `EngineClient` seam. The scenario is the "is it actually stuck?"
// read path: an instance is created but its `work` worker is NEVER registered, so the job parks
// CREATED-and-queued (no `worker` leased). An operator then reads the parked token's variables, sees
// the queued job (whose `jobKey` feeds `updateJobRetries`), and fetches the deployed BPMN by the key
// the instance carries — each a read, no mutation.
test("EngineClient seam: searchVariables / searchJobs / getProcessDefinitionXml read a parked instance", async () => {
  const engine = await createWasmEngineClient();
  try {
    await engine.deployResources([
      { name: "incident_repair.bpmn", content: SERVICE_TASK_BPMN, contentType: "text/xml" },
    ]);

    // Deliberately DO NOT register the `work` worker: the job parks CREATED (queued, unleased).
    const { processInstanceKey } = await engine.createInstance({
      processDefinitionId: "incident_repair",
      variables: { alpha: "one", beta: 2 },
    });

    // searchVariables — the seeded process variables are readable, each with its serialized-JSON
    // `value`, and scoped to the process instance.
    const vars = await engine.searchVariables({ processInstanceKey });
    const alpha = vars.find((v) => v.name === "alpha");
    const beta = vars.find((v) => v.name === "beta");
    assert.ok(alpha !== undefined, "alpha variable is returned");
    assert.equal(alpha.value, '"one"', "a string value arrives JSON-encoded");
    assert.equal(alpha.scopeKey, processInstanceKey);
    assert.equal(alpha.processInstanceKey, processInstanceKey);
    assert.ok(alpha.variableKey.length > 0, "each variable carries its own variableKey");
    assert.equal(alpha.isTruncated, false);
    assert.ok(beta !== undefined, "beta variable is returned");
    assert.equal(beta.value, "2", "a numeric value arrives JSON-encoded");
    // Filtering: by name it narrows to that one variable; a foreign instance returns none.
    const byName = await engine.searchVariables({ processInstanceKey, name: "alpha" });
    assert.deepEqual(
      byName.map((v) => v.name),
      ["alpha"],
      "name filter returns exactly the matching variable",
    );
    assert.deepEqual(await engine.searchVariables({ processInstanceKey: "does-not-exist" }), []);

    // searchJobs — the parked `work` job is CREATED-and-queued: a `worker` is NOT set (nothing has
    // leased it), which is the leased-vs-queued signal. Its `jobKey` is the handle `updateJobRetries`
    // takes with no incident detour.
    const jobs = await engine.searchJobs({ processInstanceKey });
    assert.equal(jobs.length, 1, "the parked service-task job is returned");
    const job = jobs[0];
    assert.equal(job.type, "work");
    assert.equal(job.state, "CREATED", "a parked job reports the REST/v2 CREATED spelling");
    assert.equal(job.elementId, "work");
    assert.equal(job.processInstanceKey, processInstanceKey);
    assert.ok(job.jobKey.length > 0, "the job carries the jobKey retry_job consumes");
    assert.equal(job.worker, undefined, "a queued (unleased) job has NO worker set");
    // Filtering: a matching state returns it; a non-matching state or a "leased by X" worker filter
    // excludes the queued job — the same selector contract both adapters honour.
    assert.equal((await engine.searchJobs({ processInstanceKey, state: "CREATED" })).length, 1);
    assert.equal((await engine.searchJobs({ processInstanceKey, state: "COMPLETED" })).length, 0);
    assert.equal((await engine.searchJobs({ processInstanceKey, type: "work" })).length, 1);
    assert.equal((await engine.searchJobs({ processInstanceKey, type: "other" })).length, 0);
    assert.equal(
      (await engine.searchJobs({ processInstanceKey, worker: "some-agent" })).length,
      0,
      "an unleased job cannot match a leased-by-worker filter",
    );
    // End-to-end: the jobKey searchJobs surfaced is the exact handle updateJobRetries accepts —
    // no engine-API detour and no incident required (this job is not behind one).
    await engine.updateJobRetries({ jobKey: job.jobKey, retries: 5 });

    // getProcessDefinitionXml — the instance carries its processDefinitionKey (via
    // searchProcessInstances), which fetches the deployed BPMN XML; an unknown/blank key is absent.
    const [instance] = await engine.searchProcessInstances({
      processInstanceKeys: [processInstanceKey],
    });
    assert.ok(instance !== undefined, "the instance is found");
    assert.ok(
      instance.processDefinitionKey !== undefined && instance.processDefinitionKey.length > 0,
      "the instance carries its processDefinitionKey (instance → key → deployed XML)",
    );
    const xml = await engine.getProcessDefinitionXml(instance.processDefinitionKey);
    assert.ok(typeof xml === "string" && xml.includes("incident_repair"), "deployed BPMN is returned");
    assert.equal(
      await engine.getProcessDefinitionXml("does-not-exist"),
      null,
      "an unknown processDefinitionKey is typed-absent (null)",
    );
    assert.equal(
      await engine.getProcessDefinitionXml("   "),
      null,
      "a blank processDefinitionKey is typed-absent (null)",
    );
  } finally {
    await engine.close();
  }
});

// Behavioural parity for the parent/root process-instance linkage the typed seam now carries
// (nanobpm/nano-ide#532). The engine (`@nanobpm/engine-wasm` ≥ 0.8.6) exposes a native-child's
// parent/root keys on both `searchProcessInstances` and `searchUserTasks`, but before this slice the
// typed `EngineClient` seam dropped them — so the reduced-capability read path (`pollUserTasks` and
// other reconcile/affordance surfaces) had NO in-repo way to correlate a deep native descendant
// (e.g. a human-escalation grandchild) back to its parent/root subject without a raw-REST channel.
//
// This drives a REAL three-level native call-activity hierarchy through the public seam
// (grand-parent → child → grandchild-with-a-user-task) and proves the correlation end-to-end
// through the typed accessors alone: the grandchild's open user task carries its owning
// `processInstanceKey` and the hierarchy `rootProcessInstanceKey`; `searchProcessInstances`'
// parent/root selectors select the descendants; and the grandchild snapshot carries the immediate
// `parentProcessInstanceKey` — so a caller maps user-task → owning instance → parent subject with no
// raw-REST fallback and no weakened expectations. The scenario is engine-driven, so it would pass
// against the live `SdkEngineClient` too. (Before the seam fix these keys were `undefined`, so every
// linkage assertion below was red — the dropped-linkage gap this slice closes.)

/** A native call-activity link to `processId`, flowing on to `next`. */
function callActivity(id: string, processId: string, next: string): string {
  return `<bpmn:callActivity id="${id}">` +
    `<bpmn:extensionElements><zeebe:calledElement processId="${processId}"/></bpmn:extensionElements>` +
    `<bpmn:incoming>in_${id}</bpmn:incoming><bpmn:outgoing>out_${id}</bpmn:outgoing>` +
    `</bpmn:callActivity><bpmn:sequenceFlow id="out_${id}" sourceRef="${id}" targetRef="${next}"/>`;
}

// Grand-parent: start → callActivity(child) → end.
const GRANDPARENT_BPMN = `<?xml version="1.0" encoding="UTF-8"?>
<bpmn:definitions xmlns:bpmn="http://www.omg.org/spec/BPMN/20100524/MODEL"
  xmlns:zeebe="http://camunda.org/schema/zeebe/1.0" id="defs_gp" targetNamespace="http://nanobpm.io/conformance">
  <bpmn:process id="gp_lineage" isExecutable="true">
    <bpmn:startEvent id="gs"><bpmn:outgoing>in_gca</bpmn:outgoing></bpmn:startEvent>
    <bpmn:sequenceFlow id="in_gca" sourceRef="gs" targetRef="gca"/>
    ${callActivity("gca", "child_lineage", "ge")}
    <bpmn:endEvent id="ge"><bpmn:incoming>out_gca</bpmn:incoming></bpmn:endEvent>
  </bpmn:process>
</bpmn:definitions>`;

// Child: start → callActivity(grandchild) → end.
const CHILD_BPMN = `<?xml version="1.0" encoding="UTF-8"?>
<bpmn:definitions xmlns:bpmn="http://www.omg.org/spec/BPMN/20100524/MODEL"
  xmlns:zeebe="http://camunda.org/schema/zeebe/1.0" id="defs_child" targetNamespace="http://nanobpm.io/conformance">
  <bpmn:process id="child_lineage" isExecutable="true">
    <bpmn:startEvent id="cs"><bpmn:outgoing>in_cca</bpmn:outgoing></bpmn:startEvent>
    <bpmn:sequenceFlow id="in_cca" sourceRef="cs" targetRef="cca"/>
    ${callActivity("cca", "grandchild_lineage", "ce")}
    <bpmn:endEvent id="ce"><bpmn:incoming>out_cca</bpmn:incoming></bpmn:endEvent>
  </bpmn:process>
</bpmn:definitions>`;

// Grandchild: start → userTask(escalation) → end. The user task parks (no worker needed), standing
// in for a human-escalation task owned by a deep native descendant.
const GRANDCHILD_BPMN = `<?xml version="1.0" encoding="UTF-8"?>
<bpmn:definitions xmlns:bpmn="http://www.omg.org/spec/BPMN/20100524/MODEL"
  xmlns:zeebe="http://camunda.org/schema/zeebe/1.0" id="defs_gc" targetNamespace="http://nanobpm.io/conformance">
  <bpmn:process id="grandchild_lineage" isExecutable="true">
    <bpmn:startEvent id="gcs"><bpmn:outgoing>in_esc</bpmn:outgoing></bpmn:startEvent>
    <bpmn:sequenceFlow id="in_esc" sourceRef="gcs" targetRef="escalation"/>
    <bpmn:userTask id="escalation">
      <bpmn:extensionElements><zeebe:userTask/></bpmn:extensionElements>
      <bpmn:incoming>in_esc</bpmn:incoming><bpmn:outgoing>out_esc</bpmn:outgoing>
    </bpmn:userTask>
    <bpmn:sequenceFlow id="out_esc" sourceRef="escalation" targetRef="gce"/>
    <bpmn:endEvent id="gce"><bpmn:incoming>out_esc</bpmn:incoming></bpmn:endEvent>
  </bpmn:process>
</bpmn:definitions>`;

test("EngineClient seam: parent/root linkage correlates a native-child user task to its parent/root subject", async () => {
  const engine = await createWasmEngineClient();
  try {
    await engine.deployResources([
      { name: "gp_lineage.bpmn", content: GRANDPARENT_BPMN, contentType: "text/xml" },
      { name: "child_lineage.bpmn", content: CHILD_BPMN, contentType: "text/xml" },
      { name: "grandchild_lineage.bpmn", content: GRANDCHILD_BPMN, contentType: "text/xml" },
    ]);

    // Start the top-level (root) instance. The native call activities instantiate the child and
    // grandchild as real child instances; the grandchild parks on its user task.
    const { processInstanceKey: rootKey } = await engine.createInstance({
      processDefinitionId: "gp_lineage",
    });

    // The reduced path reaches for OPEN user tasks. There is exactly one — the grandchild's
    // escalation task — and through the typed seam it now carries its owning `processInstanceKey`
    // and the hierarchy `rootProcessInstanceKey`, so it correlates straight back to the root subject
    // with NO raw-REST fallback.
    const openTasks = await engine.openUserTasks();
    assert.equal(openTasks.length, 1, "exactly the grandchild escalation task is open");
    const task = openTasks[0];
    assert.equal(task.elementId, "escalation");
    assert.ok(
      task.processInstanceKey !== undefined && task.processInstanceKey.length > 0,
      "the user task carries its owning (grandchild) process-instance key",
    );
    assert.equal(
      task.rootProcessInstanceKey,
      rootKey,
      "the user task's rootProcessInstanceKey correlates to the root subject through the seam",
    );
    const grandchildKey = task.processInstanceKey;
    assert.notEqual(grandchildKey, rootKey, "the grandchild is a distinct instance from the root");

    // Root-scoped selector: every instance in the hierarchy (root + child + grandchild) is
    // selectable by the root key through the typed filter.
    const underRoot = await engine.searchProcessInstances({ rootProcessInstanceKey: rootKey });
    const underRootKeys = new Set(underRoot.map((i) => i.processInstanceKey));
    assert.equal(underRoot.length, 3, "root selector returns the whole native hierarchy");
    assert.ok(underRootKeys.has(rootKey) && underRootKeys.has(grandchildKey));
    for (const inst of underRoot) {
      assert.equal(inst.rootProcessInstanceKey, rootKey, "each instance reports the shared root");
    }

    // user-task → owning instance → immediate parent: resolve the grandchild's snapshot through the
    // seam and read its parentProcessInstanceKey — the immediate (child) subject that spawned it.
    const [grandchild] = await engine.searchProcessInstances({
      processInstanceKeys: [grandchildKey],
    });
    assert.ok(grandchild !== undefined, "the grandchild instance is resolvable by its own key");
    assert.equal(grandchild.rootProcessInstanceKey, rootKey);
    const childKey = grandchild.parentProcessInstanceKey;
    assert.ok(
      childKey !== undefined && childKey !== rootKey && childKey !== grandchildKey,
      "the grandchild carries a distinct immediate parentProcessInstanceKey (the child instance)",
    );

    // Parent-scoped selector: the grandchild is exactly the set of the child's native children.
    const childrenOfChild = await engine.searchProcessInstances({
      parentProcessInstanceKey: childKey,
    });
    assert.deepEqual(
      childrenOfChild.map((i) => i.processInstanceKey),
      [grandchildKey],
      "the parent selector returns exactly the child's native descendant (the grandchild)",
    );

    // The root instance is the top of the hierarchy: no parent, root === itself.
    const [root] = await engine.searchProcessInstances({ processInstanceKeys: [rootKey] });
    assert.equal(root.parentProcessInstanceKey, undefined, "the root instance has no parent");
    assert.equal(root.rootProcessInstanceKey, rootKey, "the root instance's root is itself");

    // Defect-class guard (#725, fail closed): a blank/whitespace-only legacy key selector must be
    // REJECTED with a 400 SearchFilterValidationError — never dropped into "no filter" (which would
    // silently widen the search to every row) nor matched literally. Both adapters build the same
    // request through the shared `normalizeSearchFilter`, so this pins the seam.
    const rejectsBlank = { name: "SearchFilterValidationError", status: 400 };
    await assert.rejects(engine.searchProcessInstances({ parentProcessInstanceKey: "   " }), rejectsBlank);
    await assert.rejects(engine.searchProcessInstances({ rootProcessInstanceKey: "  " }), rejectsBlank);
    await assert.rejects(engine.searchUserTasks({ rootProcessInstanceKey: "   " }), rejectsBlank);
    await assert.rejects(engine.searchUserTasks({ parentProcessInstanceKey: " " }), rejectsBlank);
    await assert.rejects(engine.searchUserTasks({ processInstanceKey: "  " }), rejectsBlank);

    // Defect-class guard (No Drift Surfaces): `searchProcessInstances({ processInstanceKeys })` must
    // normalize each wanted key through the shared presence rule before matching — a padded key
    // (`" <key> "`) still resolves its instance, an empty list is treated as *absent* (no key filter),
    // and a blank entry is rejected (#725). This mirrors
    // `SdkEngineClient`, whose `$in` filter carries only present keys and is omitted when none remain.
    const allInstances = await engine.searchProcessInstances({});
    const [paddedRoot] = await engine.searchProcessInstances({
      processInstanceKeys: [`  ${rootKey}  `],
    });
    assert.ok(
      paddedRoot !== undefined && paddedRoot.processInstanceKey === rootKey,
      "a padded processInstanceKeys entry is trimmed and still matches its instance",
    );
    const emptyKeyList = await engine.searchProcessInstances({ processInstanceKeys: [] });
    assert.equal(
      emptyKeyList.length,
      allInstances.length,
      "an empty processInstanceKeys list is treated as absent (matches everything), not matching nothing",
    );
    await assert.rejects(
      engine.searchProcessInstances({ processInstanceKeys: ["   ", ""] }),
      rejectsBlank,
      "a blank processInstanceKeys entry is rejected (#725), never widened to match everything",
    );
  } finally {
    await engine.close();
  }
});

// Behavioural read-as-absence for the engine-native AgentInstance/AgentHistory read seam
// (nanobpm/nano-ide#563). The surface guard above already fails if the WASM double lags a method;
// this pins read-as-absence when the read-model engine has recorded no agent instance: the same
// "nothing here" shape (empty list / null) the `SdkEngineClient` returns for an unknown instance.
test("EngineClient seam: agent-instance reads are read-as-absence when no agent ran", async () => {
  const engine = await createWasmEngineClient();
  try {
    assert.deepEqual(await engine.searchAgentInstances(), [], "no agent instances are recorded");
    assert.deepEqual(
      await engine.searchAgentInstances({ processInstanceKey: "2251799813685249" }),
      [],
      "a filtered agent-instance search is likewise empty",
    );
    assert.deepEqual(
      await engine.searchAgentInstanceHistory("2251799813685249"),
      [],
      "an agent's history is empty",
    );
    assert.deepEqual(
      await engine.searchAgentInstanceHistory("   "),
      [],
      "a blank agentInstanceKey yields the empty list",
    );
    assert.equal(await engine.getAgentInstance("2251799813685249"), null, "no such agent instance → null");
    assert.equal(await engine.getAgentInstance("   "), null, "a blank key → null");
    const page = await engine.searchAgentInstanceHistoryPage("   ");
    assert.deepEqual(page.items, [], "a blank key yields an empty page");
  } finally {
    await engine.close();
  }
});

// e2e (issue #630): the WASM double's agent reads hit the read-model engine. A failed attempt's
// transcript stays visible as PENDING→DISCARDED history beside the winning retry's COMMITTED items,
// and the full generated filter, sort and paging (incl. the `paginate` helper) reach the engine.
const AGENT_BPMN = `<?xml version="1.0" encoding="UTF-8"?>
<bpmn:definitions xmlns:bpmn="http://www.omg.org/spec/BPMN/20100524/MODEL"
  xmlns:bpmndi="http://www.omg.org/spec/BPMN/20100524/DI"
  xmlns:dc="http://www.omg.org/spec/DD/20100524/DC"
  xmlns:di="http://www.omg.org/spec/DD/20100524/DI"
  xmlns:zeebe="http://camunda.org/schema/zeebe/1.0" id="defs_agent" targetNamespace="urn:test">
  <bpmn:process id="agent_proc" isExecutable="true">
    <bpmn:startEvent id="start"><bpmn:outgoing>f1</bpmn:outgoing></bpmn:startEvent>
    <bpmn:sequenceFlow id="f1" sourceRef="start" targetRef="agent"/>
    <bpmn:serviceTask id="agent">
      <bpmn:extensionElements>
        <zeebe:taskDefinition type="agent-630" retries="3"/>
        <zeebe:agentDefinition agentType="aiAgentTask"/>
      </bpmn:extensionElements>
      <bpmn:incoming>f1</bpmn:incoming><bpmn:outgoing>f2</bpmn:outgoing>
    </bpmn:serviceTask>
    <bpmn:sequenceFlow id="f2" sourceRef="agent" targetRef="end"/>
    <bpmn:endEvent id="end"><bpmn:incoming>f2</bpmn:incoming></bpmn:endEvent>
  </bpmn:process>
  <bpmndi:BPMNDiagram id="dia_agent">
    <bpmndi:BPMNPlane id="plane_agent" bpmnElement="agent_proc">
      <bpmndi:BPMNShape id="start_di" bpmnElement="start"><dc:Bounds x="100" y="100" width="36" height="36"/></bpmndi:BPMNShape>
      <bpmndi:BPMNShape id="agent_di" bpmnElement="agent"><dc:Bounds x="190" y="78" width="100" height="80"/></bpmndi:BPMNShape>
      <bpmndi:BPMNShape id="end_di" bpmnElement="end"><dc:Bounds x="350" y="100" width="36" height="36"/></bpmndi:BPMNShape>
      <bpmndi:BPMNEdge id="f1_di" bpmnElement="f1"><di:waypoint x="136" y="118"/><di:waypoint x="190" y="118"/></bpmndi:BPMNEdge>
      <bpmndi:BPMNEdge id="f2_di" bpmnElement="f2"><di:waypoint x="290" y="118"/><di:waypoint x="350" y="118"/></bpmndi:BPMNEdge>
    </bpmndi:BPMNPlane>
  </bpmndi:BPMNDiagram>
</bpmn:definitions>`;

function historyItem(id: string, role: string, text: string): Record<string, unknown> {
  return {
    historyItemId: id,
    loopIteration: 1,
    role,
    producedAt: "2026-11-24T00:00:00Z",
    content: [{ contentType: "TEXT", text }],
    ...(role === "CONFIGURATION"
      ? { model: "m", provider: "p", systemPrompt: [{ contentType: "TEXT", text: "sys" }] }
      : {}),
  };
}

test("EngineClient seam: a failed attempt's transcript is readable with commitStatus PENDING/DISCARDED (#630)", async () => {
  const engine = await createWasmEngineClient();
  try {
    await engine.deployResources([
      { name: "agent.bpmn", content: AGENT_BPMN, contentType: "application/xml" },
    ]);
    await engine.createInstance({ processDefinitionId: "agent_proc" });

    // Attempt 1: create the agent with its configuration + a turn, then fail with retries left.
    const [first] = engine.leaseJobs("agent-630");
    assert.ok(first, "the agent job is leasable");
    const created = engine.createAgentInstance({
      elementInstanceKey: first.elementInstanceKey,
      jobKey: first.jobKey,
      jobLeaseToken: first.jobLeaseToken,
      history: [historyItem("h1", "CONFIGURATION", "cfg"), historyItem("h2", "USER", "hi")],
    });
    const agentInstanceKey = String(created.agentInstanceKey);
    await engine.failLeasedJob(first, 2, "model timeout");

    const pending = await engine.searchAgentInstanceHistory(agentInstanceKey, {
      commitStatus: "PENDING",
    });
    assert.deepEqual(
      pending.map((r) => r.historyItemKey).length,
      2,
      "the failed attempt's items are visible as PENDING",
    );
    assert.deepEqual(
      await engine.searchAgentInstanceHistory(agentInstanceKey),
      [],
      "the default (COMMITTED-only) read hides the failed attempt",
    );

    // Attempt 2 (the retry) wins.
    const [second] = engine.leaseJobs("agent-630");
    assert.ok(second, "the retried agent job is leasable");
    engine.updateAgentInstance(agentInstanceKey, {
      elementInstanceKey: second.elementInstanceKey,
      jobKey: second.jobKey,
      jobLeaseToken: second.jobLeaseToken,
      history: [historyItem("h3", "USER", "hi again"), historyItem("h4", "ASSISTANT", "ok")],
    });
    await engine.completeLeasedJob(second);

    const committed = await engine.searchAgentInstanceHistory(agentInstanceKey);
    assert.deepEqual(
      committed.map((r) => [r.role, r.commitStatus, r.jobLeaseToken]),
      [
        ["USER", "COMMITTED", second.jobLeaseToken],
        ["ASSISTANT", "COMMITTED", second.jobLeaseToken],
      ],
      "COMMITTED = the winning attempt only",
    );

    const everyStatus: AgentHistorySearchQuery = {
      filter: { commitStatus: { $in: ["PENDING", "DISCARDED", "COMMITTED"] } },
      sort: [{ field: "historyItemKey", order: "ASC" }],
    };
    const firstPage = await engine.searchAgentInstanceHistoryPage(agentInstanceKey, {
      ...everyStatus,
      page: { limit: 2 },
    });
    assert.equal(firstPage.items.length, 2, "page.limit is honoured");
    assert.equal(firstPage.page.totalItems, 4);

    const all = [];
    for await (const r of paginate(
      (page) => engine.searchAgentInstanceHistoryPage(agentInstanceKey, { ...everyStatus, page }),
      { limit: 2 },
    )) {
      all.push(r);
    }
    assert.deepEqual(
      all.map((r) => [r.role, r.commitStatus]),
      [
        ["CONFIGURATION", "DISCARDED"],
        ["USER", "DISCARDED"],
        ["USER", "COMMITTED"],
        ["ASSISTANT", "COMMITTED"],
      ],
      "paginate reads every page: the superseded attempt is DISCARDED, the winner COMMITTED",
    );

    const agent = await engine.getAgentInstance(agentInstanceKey);
    assert.equal(agent?.agentInstanceKey, agentInstanceKey);
    assert.equal(agent?.elementId, "agent");
    const byDefinition = await engine.searchAgentInstancesPage({
      filter: { processDefinitionKey: { $exists: true }, elementId: "agent" },
      page: { limit: 10 },
    });
    assert.deepEqual(
      byDefinition.items.map((a) => a.agentInstanceKey),
      [agentInstanceKey],
      "the generated AgentInstanceFilter reaches the read-model engine",
    );
    assert.equal(byDefinition.page.totalItems, 1);
  } finally {
    await engine.close();
  }
});

// e2e (issues #806, #814): per-turn metrics written to the real engine read back unchanged through the
// seam, and the engine's instance-level totals carry the same reasoning/cache counts summed over turns.
test("EngineClient seam: per-turn and aggregate reasoning and cache token counts read back from the engine (#806, #814)", async () => {
  const engine = await createWasmEngineClient();
  try {
    await engine.deployResources([
      { name: "agent.bpmn", content: AGENT_BPMN, contentType: "application/xml" },
    ]);
    await engine.createInstance({ processDefinitionId: "agent_proc" });
    const [job] = engine.leaseJobs("agent-630");
    assert.ok(job, "the agent job is leasable");
    const lease = {
      elementInstanceKey: job.elementInstanceKey,
      jobKey: job.jobKey,
      jobLeaseToken: job.jobLeaseToken,
    };
    const created = engine.createAgentInstance({
      ...lease,
      history: [historyItem("h1", "CONFIGURATION", "cfg"), historyItem("h2", "USER", "hi")],
    });
    const agentInstanceKey = String(created.agentInstanceKey);
    const metrics = {
      inputTokens: 100,
      outputTokens: 20,
      reasoningTokenCount: 7,
      cacheCreationTokenCount: 3,
      cacheReadTokenCount: 60,
      durationMs: 1500,
    };
    engine.updateAgentInstance(agentInstanceKey, {
      ...lease,
      history: [
        { ...historyItem("h3", "ASSISTANT", "ok"), metrics },
        { ...historyItem("h4", "ASSISTANT", "done"), metrics },
      ],
    });
    await engine.completeLeasedJob(job);

    const turns = await engine.searchAgentInstanceHistory(agentInstanceKey, { role: "ASSISTANT" });
    assert.deepEqual(
      turns.map((r) => r.metrics),
      [metrics, metrics],
    );

    const totals = {
      inputTokens: 200,
      outputTokens: 40,
      reasoningTokenCount: 14,
      cacheCreationTokenCount: 6,
      cacheReadTokenCount: 120,
      modelCalls: 2,
      toolCalls: 0,
    };
    assert.deepEqual((await engine.getAgentInstance(agentInstanceKey))?.metrics, totals);
    const found = await engine.searchAgentInstances({ elementId: "agent" });
    assert.deepEqual(found.map((a) => a.metrics), [totals]);
  } finally {
    await engine.close();
  }
});

// #704: a user task inside a (parallel multi-instance) sub-process sees the variables seeded on ITS
// OWN sub-process instance — `searchVariables({ userTaskKey })` is the task's scope chain (process
// scope, then each enclosing flow scope, nearer winning), never a sibling instance's scope.
const SCOPED_TASK_BPMN = `<?xml version="1.0" encoding="UTF-8"?>
<bpmn:definitions xmlns:bpmn="http://www.omg.org/spec/BPMN/20100524/MODEL" xmlns:bpmndi="http://www.omg.org/spec/BPMN/20100524/DI" xmlns:dc="http://www.omg.org/spec/DD/20100524/DC" xmlns:di="http://www.omg.org/spec/DD/20100524/DI" xmlns:zeebe="http://camunda.org/schema/zeebe/1.0" id="Definitions_scoped" targetNamespace="http://bpmn.io/schema/bpmn">
  <bpmn:process id="scoped_task" isExecutable="true">
    <bpmn:startEvent id="start"><bpmn:outgoing>f1</bpmn:outgoing></bpmn:startEvent>
    <bpmn:sequenceFlow id="f1" sourceRef="start" targetRef="review_each" />
    <bpmn:subProcess id="review_each">
      <bpmn:extensionElements>
        <zeebe:ioMapping><zeebe:input source="=item" target="label" /></zeebe:ioMapping>
      </bpmn:extensionElements>
      <bpmn:incoming>f1</bpmn:incoming>
      <bpmn:outgoing>f4</bpmn:outgoing>
      <bpmn:multiInstanceLoopCharacteristics>
        <bpmn:extensionElements><zeebe:loopCharacteristics inputCollection="=items" inputElement="item" /></bpmn:extensionElements>
      </bpmn:multiInstanceLoopCharacteristics>
      <bpmn:startEvent id="sub_start"><bpmn:outgoing>f2</bpmn:outgoing></bpmn:startEvent>
      <bpmn:sequenceFlow id="f2" sourceRef="sub_start" targetRef="review" />
      <bpmn:userTask id="review">
        <bpmn:extensionElements><zeebe:userTask /></bpmn:extensionElements>
        <bpmn:incoming>f2</bpmn:incoming>
        <bpmn:outgoing>f3</bpmn:outgoing>
      </bpmn:userTask>
      <bpmn:sequenceFlow id="f3" sourceRef="review" targetRef="sub_end" />
      <bpmn:endEvent id="sub_end"><bpmn:incoming>f3</bpmn:incoming></bpmn:endEvent>
    </bpmn:subProcess>
    <bpmn:sequenceFlow id="f4" sourceRef="review_each" targetRef="end" />
    <bpmn:endEvent id="end"><bpmn:incoming>f4</bpmn:incoming></bpmn:endEvent>
  </bpmn:process>
  <bpmndi:BPMNDiagram id="Diagram_scoped">
    <bpmndi:BPMNPlane id="Plane_scoped" bpmnElement="scoped_task">
      <bpmndi:BPMNShape id="start_di" bpmnElement="start"><dc:Bounds x="152" y="182" width="36" height="36" /></bpmndi:BPMNShape>
      <bpmndi:BPMNShape id="review_each_di" bpmnElement="review_each" isExpanded="true"><dc:Bounds x="240" y="100" width="420" height="200" /></bpmndi:BPMNShape>
      <bpmndi:BPMNShape id="sub_start_di" bpmnElement="sub_start"><dc:Bounds x="280" y="182" width="36" height="36" /></bpmndi:BPMNShape>
      <bpmndi:BPMNShape id="review_di" bpmnElement="review"><dc:Bounds x="380" y="160" width="100" height="80" /></bpmndi:BPMNShape>
      <bpmndi:BPMNShape id="sub_end_di" bpmnElement="sub_end"><dc:Bounds x="562" y="182" width="36" height="36" /></bpmndi:BPMNShape>
      <bpmndi:BPMNShape id="end_di" bpmnElement="end"><dc:Bounds x="722" y="182" width="36" height="36" /></bpmndi:BPMNShape>
      <bpmndi:BPMNEdge id="f1_di" bpmnElement="f1"><di:waypoint x="188" y="200" /><di:waypoint x="240" y="200" /></bpmndi:BPMNEdge>
      <bpmndi:BPMNEdge id="f2_di" bpmnElement="f2"><di:waypoint x="316" y="200" /><di:waypoint x="380" y="200" /></bpmndi:BPMNEdge>
      <bpmndi:BPMNEdge id="f3_di" bpmnElement="f3"><di:waypoint x="480" y="200" /><di:waypoint x="562" y="200" /></bpmndi:BPMNEdge>
      <bpmndi:BPMNEdge id="f4_di" bpmnElement="f4"><di:waypoint x="660" y="200" /><di:waypoint x="722" y="200" /></bpmndi:BPMNEdge>
    </bpmndi:BPMNPlane>
  </bpmndi:BPMNDiagram>
</bpmn:definitions>`;

test("EngineClient seam: searchVariables({ userTaskKey }) reads the task's own scope chain (#704)", async () => {
  const engine = await createWasmEngineClient();
  try {
    await engine.deployResources([
      { name: "scoped_task.bpmn", content: SCOPED_TASK_BPMN, contentType: "text/xml" },
    ]);
    // `label` is ALSO a process variable: each task's nearer sub-process scope must win the clash.
    const { processInstanceKey } = await engine.createInstance({
      processDefinitionId: "scoped_task",
      variables: { items: ["A", "B"], label: "process", top: 1 },
    });
    const tasks = await engine.searchUserTasks({ processInstanceKey });
    assert.equal(tasks.length, 2, "one review task per parallel sub-process instance");

    const seen: string[] = [];
    for (const task of tasks) {
      const vars = await engine.searchVariables({ processInstanceKey, userTaskKey: task.userTaskKey });
      const byName = new Map(vars.map((v) => [v.name, v.value]));
      assert.equal(vars.length, byName.size, "one effective row per name");
      assert.equal(byName.get("top"), "1", "process-scope variables are visible");
      const label = byName.get("label");
      assert.ok(label === '"A"' || label === '"B"', `the sub-process scope wins the name clash, got ${label}`);
      seen.push(String(label));
      // scopeKey filters the RESOLVED rows: asking for the process scope must not resurrect
      // the shadowed process-level `label`.
      assert.deepEqual(
        await engine.searchVariables({ processInstanceKey, userTaskKey: task.userTaskKey, scopeKey: processInstanceKey, name: "label" }),
        [],
        "a shadowed outer variable is not returned by a scopeKey selector",
      );
      const top = await engine.searchVariables({ userTaskKey: task.userTaskKey, scopeKey: processInstanceKey });
      assert.ok(top.every((v) => v.scopeKey === processInstanceKey), "only process-scope rows");
      assert.ok(top.some((v) => v.name === "top") && !top.some((v) => v.name === "label"));
    }
    assert.deepEqual(seen.sort(), ['"A"', '"B"'], "each parallel instance sees its own value — no sibling leak");

    // Without a task the read stays flat; an unknown task matches nothing.
    assert.deepEqual(await engine.searchVariables({ processInstanceKey, userTaskKey: "does-not-exist" }), []);
  } finally {
    await engine.close();
  }
});

/** A single user task (`review`) between a start and end event, with DI. Each instance parks on
 *  the task, so instances, tasks and variables are all observable through the read model. */
const USER_TASK_BPMN = `<?xml version="1.0" encoding="UTF-8"?>
<bpmn:definitions xmlns:bpmn="http://www.omg.org/spec/BPMN/20100524/MODEL"
  xmlns:bpmndi="http://www.omg.org/spec/BPMN/20100524/DI"
  xmlns:dc="http://www.omg.org/spec/DD/20100524/DC"
  xmlns:zeebe="http://camunda.org/schema/zeebe/1.0"
  id="defs_paged" targetNamespace="http://nanobpm.io/conformance">
  <bpmn:process id="paged_review" isExecutable="true">
    <bpmn:startEvent id="start"><bpmn:outgoing>f1</bpmn:outgoing></bpmn:startEvent>
    <bpmn:sequenceFlow id="f1" sourceRef="start" targetRef="review"/>
    <bpmn:userTask id="review">
      <bpmn:extensionElements><zeebe:userTask/></bpmn:extensionElements>
      <bpmn:incoming>f1</bpmn:incoming><bpmn:outgoing>f2</bpmn:outgoing>
    </bpmn:userTask>
    <bpmn:sequenceFlow id="f2" sourceRef="review" targetRef="end"/>
    <bpmn:endEvent id="end"><bpmn:incoming>f2</bpmn:incoming></bpmn:endEvent>
  </bpmn:process>
  <bpmndi:BPMNDiagram id="diagram_paged">
    <bpmndi:BPMNPlane id="plane_paged" bpmnElement="paged_review">
      <bpmndi:BPMNShape id="start_di" bpmnElement="start"><dc:Bounds x="0" y="0" width="36" height="36"/></bpmndi:BPMNShape>
      <bpmndi:BPMNShape id="review_di" bpmnElement="review"><dc:Bounds x="100" y="-22" width="100" height="80"/></bpmndi:BPMNShape>
      <bpmndi:BPMNShape id="end_di" bpmnElement="end"><dc:Bounds x="300" y="0" width="36" height="36"/></bpmndi:BPMNShape>
    </bpmndi:BPMNPlane>
  </bpmndi:BPMNDiagram>
</bpmn:definitions>`;

test("EngineClient seam: process-instance/user-task/variable searches take generated filters, sort and paging (#636)", async () => {
  const engine = await createWasmEngineClient();
  try {
    await engine.deployResources([
      { name: "paged_review.bpmn", content: USER_TASK_BPMN, contentType: "text/xml" },
    ]);
    const keys: string[] = [];
    for (const n of [1, 2, 3]) {
      const { processInstanceKey } = await engine.createInstance({
        processDefinitionId: "paged_review",
        variables: { n, label: `item-${n}` },
      });
      keys.push(processInstanceKey);
    }

    const query = {
      filter: { processDefinitionId: "paged_review", state: { $in: ["ACTIVE" as const] } },
      sort: [{ field: "processInstanceKey" as const, order: "DESC" as const }],
    };
    const first = await engine.searchProcessInstancesPage({ ...query, page: { limit: 2 } });
    assert.equal(first.items.length, 2, "page.limit is honoured");
    assert.equal(first.page.totalItems, 3);
    const every: string[] = [];
    for await (const p of paginate((page) => engine.searchProcessInstancesPage({ ...query, page }), { limit: 2 })) {
      every.push(p.processInstanceKey);
    }
    assert.deepEqual(every, [...keys].reverse(), "paginate + DESC sort reads every instance in order");
    assert.deepEqual(
      (await engine.searchProcessInstances({ processInstanceKeys: [keys[0] ?? ""] })).map((p) => p.processInstanceKey),
      [keys[0]],
      "the legacy processInstanceKeys selector still works",
    );

    const tasks = await engine.searchUserTasksPage({
      filter: { processInstanceKey: { $in: [keys[0] ?? "", keys[2] ?? ""] }, state: "CREATED" },
    });
    assert.deepEqual(
      tasks.items.map((t) => t.processInstanceKey).sort(),
      [keys[0], keys[2]].sort(),
      "an advanced-operator user-task filter reaches the read-model engine",
    );
    assert.equal(tasks.page.totalItems, 2);

    const vars = await engine.searchVariablesPage({ filter: { name: "label", value: '"item-2"' } });
    assert.deepEqual(
      vars.items.map((v) => [v.processInstanceKey, v.name, v.value]),
      [[keys[1], "label", '"item-2"']],
      "a generated VariableFilter `value` selector reaches the read-model engine",
    );

    // Logical-OR (`$or`, issue #732): alternative groups of nested field filters must reach the
    // read-model engine for each search*Page op that the spec gives an `$or` member.
    const orInstances = await engine.searchProcessInstancesPage({
      filter: {
        processDefinitionId: "paged_review",
        $or: [{ processInstanceKey: keys[0] ?? "" }, { processInstanceKey: keys[2] ?? "" }],
      },
    });
    assert.deepEqual(
      orInstances.items.map((p) => p.processInstanceKey).sort(),
      [keys[0], keys[2]].sort(),
      "a process-instance `$or` filter reaches the read-model engine",
    );
    const orTasks = await engine.searchUserTasksPage({
      filter: {
        state: "CREATED",
        $or: [{ processInstanceKey: keys[1] ?? "" }, { processInstanceKey: { $in: [keys[2] ?? ""] } }],
      },
    });
    assert.deepEqual(
      orTasks.items.map((t) => t.processInstanceKey).sort(),
      [keys[1], keys[2]].sort(),
      "a user-task `$or` filter (with nested advanced operators) reaches the read-model engine",
    );
  } finally {
    await engine.close();
  }
});

test("EngineClient seam: a client-side parent/root selector pages the FILTERED result", async () => {
  const engine = await createWasmEngineClient();
  try {
    await engine.deployResources([
      { name: "gp_lineage.bpmn", content: GRANDPARENT_BPMN, contentType: "text/xml" },
      { name: "child_lineage.bpmn", content: CHILD_BPMN, contentType: "text/xml" },
      { name: "grandchild_lineage.bpmn", content: GRANDCHILD_BPMN, contentType: "text/xml" },
    ]);
    // An unrelated hierarchy created FIRST: its rows precede the target's in the raw engine order,
    // so applying `from` before filtering would skip into (or past) the wrong rows.
    await engine.createInstance({ processDefinitionId: "gp_lineage" });
    const { processInstanceKey: rootKey } = await engine.createInstance({
      processDefinitionId: "gp_lineage",
    });

    // A client-side selector on a `*Page` read must page the FILTERED result: an unrelated
    // instance created first must not be counted by `from`, and `limit` must bound the page.
    const firstPage = await engine.searchProcessInstancesPage({
      filter: { rootProcessInstanceKey: rootKey },
      page: { limit: 1 },
    });
    assert.equal(firstPage.items.length, 1, "limit bounds a client-filtered page");
    assert.equal(firstPage.page.totalItems, 3, "totalItems counts the filtered result");
    const rest = await engine.searchProcessInstancesPage({
      filter: { rootProcessInstanceKey: rootKey },
      page: { from: 1, limit: 10 },
    });
    assert.equal(rest.items.length, 2, "from offsets into the filtered result, not raw rows");
    assert.ok(rest.items.every((i) => i.rootProcessInstanceKey === rootKey));
    assert.deepEqual(
      new Set([...firstPage.items, ...rest.items].map((i) => i.processInstanceKey)),
      new Set([rootKey, ...(await engine.searchProcessInstances({ rootProcessInstanceKey: rootKey })).map((i) => i.processInstanceKey)]),
      "the pages partition the filtered result",
    );
    const tasksPage = await engine.searchUserTasksPage({
      filter: { rootProcessInstanceKey: rootKey },
      page: { from: 1 },
    });
    assert.equal(tasksPage.items.length, 0, "user-task from offsets the filtered result");
    await assert.rejects(
      engine.searchProcessInstancesPage({
        filter: { rootProcessInstanceKey: rootKey },
        page: { after: "cursor" },
      }),
      /cursor paging/,
      "cursor paging over a client-side selector fails loudly instead of returning a wrong page",
    );

  } finally {
    await engine.close();
  }
});

/** A single service task (`work`) between a start and end event, with DI. With no worker each
 *  instance parks on a CREATED job (a JOB wait state, an ACTIVE element instance). */
const PAGED_WORK_BPMN = `<?xml version="1.0" encoding="UTF-8"?>
<bpmn:definitions xmlns:bpmn="http://www.omg.org/spec/BPMN/20100524/MODEL"
  xmlns:bpmndi="http://www.omg.org/spec/BPMN/20100524/DI"
  xmlns:dc="http://www.omg.org/spec/DD/20100524/DC"
  xmlns:zeebe="http://camunda.org/schema/zeebe/1.0"
  id="defs_paged_jobs" targetNamespace="http://nanobpm.io/conformance">
  <bpmn:process id="paged_work" isExecutable="true">
    <bpmn:startEvent id="start"><bpmn:outgoing>f1</bpmn:outgoing></bpmn:startEvent>
    <bpmn:sequenceFlow id="f1" sourceRef="start" targetRef="work"/>
    <bpmn:serviceTask id="work">
      <bpmn:extensionElements><zeebe:taskDefinition type="paged_work"/></bpmn:extensionElements>
      <bpmn:incoming>f1</bpmn:incoming><bpmn:outgoing>f2</bpmn:outgoing>
    </bpmn:serviceTask>
    <bpmn:sequenceFlow id="f2" sourceRef="work" targetRef="end"/>
    <bpmn:endEvent id="end"><bpmn:incoming>f2</bpmn:incoming></bpmn:endEvent>
  </bpmn:process>
  <bpmndi:BPMNDiagram id="diagram_paged_jobs">
    <bpmndi:BPMNPlane id="plane_paged_jobs" bpmnElement="paged_work">
      <bpmndi:BPMNShape id="start_di" bpmnElement="start"><dc:Bounds x="0" y="0" width="36" height="36"/></bpmndi:BPMNShape>
      <bpmndi:BPMNShape id="work_di" bpmnElement="work"><dc:Bounds x="100" y="-22" width="100" height="80"/></bpmndi:BPMNShape>
      <bpmndi:BPMNShape id="end_di" bpmnElement="end"><dc:Bounds x="300" y="0" width="36" height="36"/></bpmndi:BPMNShape>
    </bpmndi:BPMNPlane>
  </bpmndi:BPMNDiagram>
</bpmn:definitions>`;

test("EngineClient seam: job/incident/element-instance/wait-state searches take generated filters, sort and paging (#636)", async () => {
  const engine = await createWasmEngineClient();
  try {
    await engine.deployResources([
      { name: "paged_work.bpmn", content: PAGED_WORK_BPMN, contentType: "text/xml" },
    ]);
    const keys: string[] = [];
    for (let n = 0; n < 3; n++) {
      keys.push((await engine.createInstance({ processDefinitionId: "paged_work" })).processInstanceKey);
    }
    const desc = [...keys].sort((a, b) => Number(b) - Number(a));

    // Jobs: advanced operators, DESC sort, a limited page, then paginate() over every page.
    const jobQuery = {
      filter: { type: "paged_work", state: { $in: ["CREATED" as const] }, worker: { $exists: false } },
      sort: [{ field: "processInstanceKey" as const, order: "DESC" as const }],
    };
    const firstJobs = await engine.searchJobsPage({ ...jobQuery, page: { limit: 2 } });
    assert.equal(firstJobs.items.length, 2, "page.limit is honoured");
    assert.equal(firstJobs.page.totalItems, 3);
    const jobs: string[] = [];
    for await (const j of paginate((page) => engine.searchJobsPage({ ...jobQuery, page }), { limit: 2 })) {
      jobs.push(j.processInstanceKey);
    }
    assert.deepEqual(jobs, desc, "paginate + DESC sort reads every job in order");
    assert.equal((await engine.searchJobs({ type: "paged_work" })).length, 3, "the legacy bare selector still works");
    assert.equal((await engine.searchJobsPage({ filter: { type: { $like: "other*" } } })).items.length, 0);

    // Element instances: `$or` groups and `$like`.
    const elements = await engine.searchElementInstancesPage({
      filter: {
        elementId: { $like: "w*" },
        $or: [{ processInstanceKey: keys[0] ?? "" }, { processInstanceKey: keys[1] ?? "" }],
      },
    });
    assert.deepEqual(elements.items.map((e) => e.processInstanceKey).sort(), [keys[0], keys[1]].sort());
    const allElements: string[] = [];
    for await (const e of paginate(
      (page) => engine.searchElementInstancesPage({ filter: { elementId: "work" }, page }),
      { limit: 1 },
    )) {
      allElements.push(e.processInstanceKey);
    }
    assert.equal(allElements.length, 3, "paginate walks a one-item page size to the end");

    // Wait states: an advanced in-floor selector is honoured; out-of-floor is still rejected.
    const waits = await engine.searchElementInstanceWaitStatesPage({
      filter: { waitStateType: { $in: ["JOB", "MESSAGE"] }, processInstanceKey: keys[2] ?? "" },
    });
    assert.deepEqual(waits.items.map((w) => w.waitStateType), ["JOB"]);
    await assert.rejects(
      engine.searchElementInstanceWaitStatesPage({ filter: { waitStateType: { $in: ["TIMER"] } } }),
      /unsupported waitStateType/,
    );

    // Incidents: a failing worker raises one per instance; the generated filter selects them.
    await engine.registerWorker("paged_work", () => {
      throw new Error("always fails → incident");
    });
    await engine.drain();
    const incidents = await engine.searchIncidentsPage({
      filter: { state: "ACTIVE", processInstanceKey: { $neq: keys[0] ?? "" } },
      sort: [{ field: "processInstanceKey", order: "ASC" }],
      page: { limit: 1 },
    });
    assert.equal(incidents.page.totalItems, 2);
    assert.deepEqual(incidents.items.map((i) => i.processInstanceKey), [[keys[1], keys[2]].sort((a, b) => Number(a) - Number(b))[0]]);
    const incidentInstances: string[] = [];
    for await (const i of paginate(
      (page) => engine.searchIncidentsPage({ sort: [{ field: "processInstanceKey", order: "DESC" }], page }),
      { limit: 1 },
    )) {
      incidentInstances.push(i.processInstanceKey);
    }
    assert.deepEqual(incidentInstances, desc, "paginate + DESC sort reads every incident in order (#803)");
    assert.equal((await engine.searchIncidentsPage({ filter: { state: "RESOLVED" } })).items.length, 0);
    // The generated `errorType` taxonomy: a job out of retries is `JOB_NO_RETRIES` on both adapters.
    assert.equal((await engine.searchIncidentsPage({ filter: { errorType: "JOB_NO_RETRIES" } })).page.totalItems, 3);
    assert.equal((await engine.searchIncidentsPage({ filter: { errorType: "CONDITION_ERROR" } })).items.length, 0);

    // Generated selectors the public summary omits are evaluated over the internal search row:
    // `hasIncident` splits the failing elements from the healthy one (paged AND legacy reads),
    // and the summary is projected afterwards (no internal field leaks).
    const failing = await engine.searchElementInstancesPage({ filter: { elementId: "work", hasIncident: true } });
    assert.equal(failing.items.length, 3);
    assert.deepEqual(Object.keys(failing.items[0] ?? {}).sort(), ["elementId", "elementInstanceKey", "processInstanceKey", "startDate", "state"]);
    assert.equal((await engine.searchElementInstancesPage({ filter: { hasIncident: false } })).items.length, 0);
    assert.equal((await engine.searchElementInstances({ elementId: "work", hasIncident: true })).length, 3);
    // A selector the snapshot cannot answer fails loudly rather than silently matching nothing.
    await assert.rejects(
      engine.searchIncidentsPage({ filter: { creationTime: { $gte: "2026-01-01T00:00:00Z" } } }),
      UnsupportedSearchSelectorError,
    );
    await assert.rejects(engine.searchJobsPage({ filter: { kind: "BPMN_ELEMENT" } }), UnsupportedSearchSelectorError);
    await assert.rejects(
      engine.searchElementInstanceWaitStatesPage({ filter: { rootProcessInstanceKey: keys[0] ?? "" } }),
      UnsupportedSearchSelectorError,
    );
  } finally {
    await engine.close();
  }
});

for (const [label, hookThrows] of [
  ["invokes the hook with the job and cause", false],
  ["isolates a throwing hook", true],
] as const) {
  test(`EngineClient seam (WASM): onCompleteFailure ${label} when completion fails (issue #769)`, async () => {
    const engine = await createWasmEngineClient();
    const original = TestEngine.prototype.completeJob;
    const failure = new Error("complete rejected");
    TestEngine.prototype.completeJob = function () {
      throw failure;
    };
    const originalFail = TestEngine.prototype.failJob;
    let failJobCalls = 0;
    TestEngine.prototype.failJob = function (...args: Parameters<typeof originalFail>) {
      failJobCalls++;
      return originalFail.apply(this, args);
    };
    try {
      await engine.deployResources([
        { name: "incident_repair.bpmn", content: SERVICE_TASK_BPMN, contentType: "text/xml" },
      ]);
      const seen: { jobKey: string; status: number | undefined; cause: unknown }[] = [];
      await engine.registerWorker("work", () => ({ done: true }), {
        onCompleteFailure: ({ job, status, cause }) => {
          seen.push({ jobKey: job.jobKey, status, cause });
          if (hookThrows) throw new Error("hook boom");
        },
      });
      await engine.createInstance({ processDefinitionId: "incident_repair" });
      assert.ok(seen.length > 0, "the hook saw the completion failure");
      assert.ok(seen[0].jobKey.length > 0);
      assert.equal(seen[0].status, undefined);
      assert.equal(seen[0].cause, failure);
      assert.equal(failJobCalls, 0, "a completion failure leaves the job locked; it never spends a retry");
    } finally {
      TestEngine.prototype.completeJob = original;
      TestEngine.prototype.failJob = originalFail;
      await engine.close();
    }
  });
}

test("EngineClient seam (WASM): an unserializable handler result fails the job, not the completion-failure hook (issue #769)", async () => {
  const engine = await createWasmEngineClient();
  const originalFail = TestEngine.prototype.failJob;
  let failJobCalls = 0;
  TestEngine.prototype.failJob = function (...args: Parameters<typeof originalFail>) {
    failJobCalls++;
    return originalFail.apply(this, args);
  };
  try {
    await engine.deployResources([
      { name: "incident_repair.bpmn", content: SERVICE_TASK_BPMN, contentType: "text/xml" },
    ]);
    let hookCalls = 0;
    await engine.registerWorker("work", () => ({ big: 1n }), {
      onCompleteFailure: () => {
        hookCalls++;
      },
    });
    await engine.createInstance({ processDefinitionId: "incident_repair" });
    assert.equal(hookCalls, 0, "a serialization failure is a handler-result error, not a completion failure");
    assert.ok(failJobCalls > 0, "an unserializable result fails the job (spends a retry / raises an incident)");
  } finally {
    TestEngine.prototype.failJob = originalFail;
    await engine.close();
  }
});

test("EngineClient seam (WASM): an onCompleteFailure hook that awaits close() does not deadlock shutdown (issue #769)", async () => {
  const engine = await createWasmEngineClient();
  const original = TestEngine.prototype.completeJob;
  TestEngine.prototype.completeJob = function () {
    throw new Error("complete rejected");
  };
  let closed: Promise<void> | undefined;
  try {
    await engine.deployResources([
      { name: "incident_repair.bpmn", content: SERVICE_TASK_BPMN, contentType: "text/xml" },
    ]);
    await engine.registerWorker("work", () => ({ done: true }), {
      onCompleteFailure: async () => {
        closed ??= engine.close();
        await closed;
      },
    });
    await engine.createInstance({ processDefinitionId: "incident_repair" });
    assert.ok(closed, "the hook initiated close()");
    let timer: NodeJS.Timeout | undefined;
    const outcome = await Promise.race([
      closed.then(() => "closed"),
      new Promise<string>((resolve) => {
        timer = setTimeout(() => resolve("timeout"), 5_000);
      }),
    ]);
    clearTimeout(timer);
    assert.equal(outcome, "closed", "close() from the hook completes without waiting on its own job");
  } finally {
    TestEngine.prototype.completeJob = original;
    if (closed === undefined) await engine.close();
  }
});

test("EngineClient seam (WASM): a job left locked by a completion failure is redelivered once its lock expires (issue #774)", async () => {
  const engine = await createWasmEngineClient();
  const original = TestEngine.prototype.completeJob;
  let completeCalls = 0;
  TestEngine.prototype.completeJob = function (...args: Parameters<typeof original>) {
    completeCalls++;
    if (completeCalls === 1) throw new Error("complete rejected");
    return original.apply(this, args);
  };
  const originalFail = TestEngine.prototype.failJob;
  let failJobCalls = 0;
  TestEngine.prototype.failJob = function (...args: Parameters<typeof originalFail>) {
    failJobCalls++;
    return originalFail.apply(this, args);
  };
  const lockMs = 30_000;
  try {
    await engine.deployResources([
      { name: "incident_repair.bpmn", content: SERVICE_TASK_BPMN, contentType: "text/xml" },
    ]);
    const handled: string[] = [];
    let hookCalls = 0;
    await engine.registerWorker(
      "work",
      (job) => {
        handled.push(job.jobKey);
        return { done: true };
      },
      { timeoutMs: lockMs, onCompleteFailure: () => void hookCalls++ },
    );
    const { processInstanceKey } = await engine.createInstance({ processDefinitionId: "incident_repair" });
    const state = async () =>
      (await engine.searchProcessInstances({ processInstanceKeys: [processInstanceKey] }))[0]?.state;
    assert.equal(hookCalls, 1, "the first completion failed and reached the hook");
    assert.equal(handled.length, 1);
    assert.equal(await state(), "ACTIVE", "the job is left locked, the instance still waits on it");

    await engine.advanceTime(lockMs - 1);
    assert.equal(handled.length, 1, "no redelivery while the lock is still held");

    await engine.advanceTime(1);
    assert.equal(handled.length, 2, "the expired lock re-activates the job and the worker serves it again");
    assert.equal(handled[1], handled[0], "the same job is redelivered");
    assert.equal(await state(), "COMPLETED", "the redelivered job completes the instance");
    assert.equal(failJobCalls, 0, "redelivery never spent a retry");
  } finally {
    TestEngine.prototype.completeJob = original;
    TestEngine.prototype.failJob = originalFail;
    await engine.close();
  }
});

// Differential conformance (issue #797): the client-side search emulation must sort and page exactly
// as the REAL engine does. Every case sends one request to the engine's own search and evaluates the
// same request over the same engine rows with `clientSidePage`, so an expectation is never hand-copied.
test("client-side search emulation: null ordering and page limits match the real engine (#797)", async () => {
  const loader = await createWasmEngineClient(); // initializes the WASM module for the raw engine below
  const raw = new TestEngine();
  try {
    for (const xml of [GRANDCHILD_BPMN, CHILD_BPMN, GRANDPARENT_BPMN, USER_TASK_BPMN]) raw.deploy(xml);
    raw.createInstance("gp_lineage", "{}"); // child instances: a present parentProcessInstanceKey
    // Interleave present and absent businessIds, with more rows than one default page.
    for (let i = 0; i < SPEC_DEFAULT_PAGE_LIMIT + 5; i++) {
      raw.createInstance("paged_review", "{}", null, null, i % 3 === 1 ? `order-${i % 7}` : null);
    }
    const everyTask = JSON.parse(raw.searchUserTasks(JSON.stringify({ page: { limit: 10_000 } }))).items;
    for (const [i, day] of [[1, "02"], [4, "01"], [7, "02"]] as const) {
      raw.updateUserTask(everyTask[i].userTaskKey, JSON.stringify({ dueDate: `2030-01-${day}T00:00:00Z` }));
    }

    const searches = [
      {
        operation: "searchProcessInstances",
        call: (q: string) => raw.searchProcessInstances(q),
        key: "processInstanceKey",
        fields: ["parentProcessInstanceKey", "businessId"],
      },
      { operation: "searchUserTasks", call: (q: string) => raw.searchUserTasks(q), key: "userTaskKey", fields: ["dueDate"] },
    ];
    for (const { operation, call, key, fields } of searches) {
      const rows: Record<string, unknown>[] = JSON.parse(call(JSON.stringify({ page: { limit: 10_000 } }))).items;
      const schema = { operation, fields: new Set([key, ...fields]) };
      const sorts: { field: string; order?: string }[][] = fields.flatMap((field) => [
        [{ field }],
        [{ field, order: "ASC" }],
        [{ field, order: "DESC" }],
        [{ field, order: "ASC" }, { field: key, order: "DESC" }],
        [{ field, order: "DESC" }, { field: key, order: "DESC" }],
      ]);
      for (const { field } of sorts.flat()) {
        const present = rows.filter((r) => r[field] !== null).length;
        assert.ok(present > 0 && (field === key || present < rows.length), `${operation}: ${field} mixes null and present`);
      }
      const pages = [undefined, {}, { from: 0 }, { from: 3 }, { from: SPEC_DEFAULT_PAGE_LIMIT }, { limit: 0 }, { limit: 7 }, { limit: 10_000 }];
      for (const sort of [undefined, ...sorts]) {
        for (const page of pages) {
          const request = { filter: {}, ...(sort ? { sort } : {}), ...(page ? { page } : {}) };
          const label = `${operation} ${JSON.stringify(request)}`;
          const real = JSON.parse(call(JSON.stringify(request)));
          const emulated = clientSidePage(rows, request, schema, false, (r) => r);
          assert.deepEqual(emulated.items.map((r) => r[key]), real.items.map((r: Record<string, unknown>) => r[key]), label);
          assert.equal(emulated.page.totalItems, real.page.totalItems, label);
        }
      }
      for (const limit of [-1, 1.5, 10_001]) {
        const request = { filter: {}, page: { limit } };
        assert.throws(() => call(JSON.stringify(request)), `${operation}: the engine rejects limit ${limit}`);
        assert.throws(() => clientSidePage(rows, request, schema, false, (r) => r), /page\.limit/);
      }
    }
  } finally {
    raw.free();
    await loader.close();
  }
});

test("EngineClient seam: element instances report when they started, on the virtual clock (#803)", async () => {
  const engine = await createWasmEngineClient();
  try {
    await engine.deployResources([
      { name: "paged_work.bpmn", content: PAGED_WORK_BPMN, contentType: "text/xml" },
    ]);
    const start = async () => (await engine.createInstance({ processDefinitionId: "paged_work" })).processInstanceKey;
    const early = await start();
    await engine.advanceTime(60_000);
    const late = await start();
    await engine.advanceTime(1_000);

    const [first] = await engine.searchElementInstances({ processInstanceKey: early });
    assert.equal(first?.startDate, "1970-01-01T00:00:00.000Z");
    assert.equal(first?.endDate, undefined, "a running element has no end date");
    assert.deepEqual(await engine.getElementInstance(first?.elementInstanceKey ?? ""), first);

    // The generated date selectors and sort are answerable, as over REST.
    const since = await engine.searchElementInstancesPage({ filter: { startDate: { $gte: "1970-01-01T00:01:00Z" } } });
    assert.deepEqual(since.items.map((e) => [e.processInstanceKey, e.startDate]), [[late, "1970-01-01T00:01:00.000Z"]]);
    const newestFirst = await engine.searchElementInstancesPage({ sort: [{ field: "startDate", order: "DESC" }] });
    assert.deepEqual(newestFirst.items.map((e) => e.processInstanceKey), [late, early]);
    assert.equal((await engine.searchElementInstances({ endDate: { $exists: true } })).length, 0);
  } finally {
    await engine.close();
  }
});

test("EngineClient seam: every client-side *Page read applies the engine's default page limit; search* reads all (#797)", async () => {
  const engine = await createWasmEngineClient();
  try {
    await engine.deployResources([
      { name: "paged_work.bpmn", content: PAGED_WORK_BPMN, contentType: "text/xml" },
    ]);
    const total = SPEC_DEFAULT_PAGE_LIMIT + 5;
    for (let n = 0; n < total; n++) await engine.createInstance({ processDefinitionId: "paged_work" });

    const reads = {
      jobs: [(page?: object) => engine.searchJobsPage({ page }), () => engine.searchJobs()],
      elements: [(page?: object) => engine.searchElementInstancesPage({ page }), () => engine.searchElementInstances()],
      waits: [(page?: object) => engine.searchElementInstanceWaitStatesPage({ page }), () => engine.searchElementInstanceWaitStates()],
      incidents: [(page?: object) => engine.searchIncidentsPage({ page }), () => engine.searchIncidents()],
    } as const;
    const check = async (name: keyof typeof reads) => {
      const [paged, all] = reads[name];
      const first = await paged();
      assert.equal(first.items.length, SPEC_DEFAULT_PAGE_LIMIT, `${name}: default page`);
      assert.equal(first.page.totalItems, total, `${name}: totalItems`);
      const second = await paged({ after: first.page.endCursor });
      assert.equal(second.items.length, 5, `${name}: the next cursor reaches the rest`);
      assert.equal((await all()).length, total, `${name}: the non-paged read is never truncated`);
    };
    for (const name of ["jobs", "elements", "waits"] as const) await check(name);
    await engine.registerWorker("paged_work", () => {
      throw new Error("always fails → incident");
    });
    await engine.drain();
    await check("incidents");
  } finally {
    await engine.close();
  }
});
