// Retry-later (issue nanobpm/nano-ide#696): a handler fails a job WITH back-off WITHOUT spending
// a retry; the WASM testkit honours `retryBackOff` on the virtual clock, and the bounded total
// falls back to a normal (retry-consuming) failure → incident.
import { test } from "node:test";
import assert from "node:assert/strict";
import { RetryLaterError } from "@nanobpm/urban/runtime";
import { createWasmEngineClient } from "./wasm-engine.ts";

const MODEL = `<?xml version="1.0" encoding="UTF-8"?>
<bpmn:definitions xmlns:bpmn="http://www.omg.org/spec/BPMN/20100524/MODEL"
  xmlns:bpmndi="http://www.omg.org/spec/BPMN/20100524/DI"
  xmlns:dc="http://www.omg.org/spec/DD/20100524/DC"
  xmlns:di="http://www.omg.org/spec/DD/20100524/DI"
  xmlns:zeebe="http://camunda.org/schema/zeebe/1.0"
  id="defs_retry_later" targetNamespace="http://nanobpm.io/testkit">
  <bpmn:process id="retry_later" isExecutable="true">
    <bpmn:startEvent id="start"><bpmn:outgoing>f1</bpmn:outgoing></bpmn:startEvent>
    <bpmn:sequenceFlow id="f1" sourceRef="start" targetRef="read"/>
    <bpmn:serviceTask id="read">
      <bpmn:extensionElements><zeebe:taskDefinition type="github-read" retries="3"/></bpmn:extensionElements>
      <bpmn:incoming>f1</bpmn:incoming><bpmn:outgoing>f2</bpmn:outgoing>
    </bpmn:serviceTask>
    <bpmn:sequenceFlow id="f2" sourceRef="read" targetRef="end"/>
    <bpmn:endEvent id="end"><bpmn:incoming>f2</bpmn:incoming></bpmn:endEvent>
  </bpmn:process>
  <bpmndi:BPMNDiagram id="d1">
    <bpmndi:BPMNPlane id="p1" bpmnElement="retry_later">
      <bpmndi:BPMNShape id="start_di" bpmnElement="start"><dc:Bounds x="100" y="100" width="36" height="36"/></bpmndi:BPMNShape>
      <bpmndi:BPMNShape id="read_di" bpmnElement="read"><dc:Bounds x="190" y="78" width="100" height="80"/></bpmndi:BPMNShape>
      <bpmndi:BPMNShape id="end_di" bpmnElement="end"><dc:Bounds x="350" y="100" width="36" height="36"/></bpmndi:BPMNShape>
      <bpmndi:BPMNEdge id="f1_di" bpmnElement="f1"><di:waypoint x="136" y="118"/><di:waypoint x="190" y="118"/></bpmndi:BPMNEdge>
      <bpmndi:BPMNEdge id="f2_di" bpmnElement="f2"><di:waypoint x="290" y="118"/><di:waypoint x="350" y="118"/></bpmndi:BPMNEdge>
    </bpmndi:BPMNPlane>
  </bpmndi:BPMNDiagram>
</bpmn:definitions>`;

const HOUR = 60 * 60 * 1000;

async function setup(handler: (now: number) => Record<string, unknown> | void) {
  const engine = await createWasmEngineClient();
  let calls = 0;
  await engine.registerWorker("github-read", () => {
    calls++;
    return handler(engine.now);
  });
  await engine.deployResources([{ name: "retry_later.bpmn", content: MODEL, contentType: "text/xml" }]);
  const { processInstanceKey } = await engine.createInstance({ processDefinitionId: "retry_later" });
  const state = async () =>
    (await engine.searchProcessInstances({ processInstanceKeys: [processInstanceKey] }))[0]?.state;
  return { engine, calls: () => calls, state };
}

test("retry-later: outage window → re-activated after back-off, no retry spent, no incident", async () => {
  let resetAt = 0;
  const { engine, calls, state } = await setup((now) => {
    if (resetAt === 0) resetAt = now + HOUR; // a 60-minute rate-limit window
    if (now < resetAt) throw new RetryLaterError("rate limited", { retryAt: new Date(resetAt) });
    return { ok: true };
  });
  try {
    // More failures than the retry budget (3) would have produced an incident on a plain throw.
    assert.equal(calls(), 1, "attempted once, then backed off (not immediately re-activated)");
    assert.equal((await engine.searchIncidents()).length, 0, "no incident during the window");
    await engine.advanceTime(HOUR - 1);
    assert.equal(calls(), 1, "not re-activated before the back-off elapses");
    await engine.advanceTime(1);
    assert.equal(calls(), 2, "re-activated once the back-off elapsed");
    assert.equal(await state(), "COMPLETED");
    assert.equal((await engine.searchIncidents()).length, 0);
  } finally {
    await engine.close();
  }
});

test("retry-later: repeated back-offs never spend the retry budget", async () => {
  const { engine, calls, state } = await setup((now) => {
    if (now < 10 * 60_000) throw new RetryLaterError("still down", { backoffMs: 60_000 });
    return {};
  });
  try {
    for (let i = 0; i < 10; i++) await engine.advanceTime(60_000);
    assert.equal(calls(), 11, "ten back-offs (> 3 retries) then success");
    assert.equal(await state(), "COMPLETED");
    assert.equal((await engine.searchIncidents()).length, 0);
  } finally {
    await engine.close();
  }
});

test("retry-later: a structural retryAt (app error class, no Urban import) qualifies", async () => {
  class GithubReadError extends Error {
    readonly retryAt: Date;
    constructor(retryAt: Date) {
      super("quota");
      this.retryAt = retryAt;
    }
  }
  const { engine, calls, state } = await setup((now) => {
    if (now < 5_000) throw new GithubReadError(new Date(5_000));
    return {};
  });
  try {
    await engine.advanceTime(5_000);
    assert.equal(calls(), 2);
    assert.equal(await state(), "COMPLETED");
  } finally {
    await engine.close();
  }
});

test("retry-later: the bounded total is enforced → falls back to normal failure and an incident", async () => {
  const { engine, state } = await setup(() => {
    throw new RetryLaterError("permanently down", { backoffMs: HOUR, maxTotalMs: 3 * HOUR });
  });
  try {
    for (let i = 0; i < 3; i++) {
      assert.equal((await engine.searchIncidents()).length, 0, `no incident within the deadline (${i}h)`);
      await engine.advanceTime(HOUR);
    }
    // Past the deadline: every attempt now spends a retry, immediately, until the incident.
    assert.equal((await engine.searchIncidents()).length, 1, "incident after the bounded total");
    assert.equal(await state(), "ACTIVE");
  } finally {
    await engine.close();
  }
});
