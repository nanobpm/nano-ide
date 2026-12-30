// Non-retryable failures (issue nanobpm/nano-ide#154): a handler throwing a MissingVariableError —
// or any error structurally marked `nonRetryable: true` — must park as an incident after exactly ONE
// attempt, even with a retry budget > 1. Asserting only that an incident exists would miss a
// regression to ordinary retry handling, because draining exhausts ordinary retries too.
import { test } from "node:test";
import assert from "node:assert/strict";
import { MissingVariableError } from "@nanobpm/urban/runtime";
import { createWasmEngineClient } from "./wasm-engine.ts";

const MODEL = `<?xml version="1.0" encoding="UTF-8"?>
<bpmn:definitions xmlns:bpmn="http://www.omg.org/spec/BPMN/20100524/MODEL"
  xmlns:bpmndi="http://www.omg.org/spec/BPMN/20100524/DI"
  xmlns:dc="http://www.omg.org/spec/DD/20100524/DC"
  xmlns:di="http://www.omg.org/spec/DD/20100524/DI"
  xmlns:zeebe="http://camunda.org/schema/zeebe/1.0"
  id="defs_non_retryable" targetNamespace="http://nanobpm.io/testkit">
  <bpmn:process id="non_retryable" isExecutable="true">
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
    <bpmndi:BPMNPlane id="p1" bpmnElement="non_retryable">
      <bpmndi:BPMNShape id="start_di" bpmnElement="start"><dc:Bounds x="100" y="100" width="36" height="36"/></bpmndi:BPMNShape>
      <bpmndi:BPMNShape id="read_di" bpmnElement="read"><dc:Bounds x="190" y="78" width="100" height="80"/></bpmndi:BPMNShape>
      <bpmndi:BPMNShape id="end_di" bpmnElement="end"><dc:Bounds x="350" y="100" width="36" height="36"/></bpmndi:BPMNShape>
      <bpmndi:BPMNEdge id="f1_di" bpmnElement="f1"><di:waypoint x="136" y="118"/><di:waypoint x="190" y="118"/></bpmndi:BPMNEdge>
      <bpmndi:BPMNEdge id="f2_di" bpmnElement="f2"><di:waypoint x="290" y="118"/><di:waypoint x="350" y="118"/></bpmndi:BPMNEdge>
    </bpmndi:BPMNPlane>
  </bpmndi:BPMNDiagram>
</bpmn:definitions>`;


const cases: ReadonlyArray<{ name: string; make: () => Error; message: RegExp }> = [
  { name: "MissingVariableError", make: () => new MissingVariableError("planKey"), message: /`planKey` is not set/ },
  {
    name: "structurally marked error (no Urban import)",
    make: () => Object.assign(new Error("deterministic app failure"), { nonRetryable: true }),
    message: /deterministic app failure/,
  },
];

for (const c of cases) {
  test(`non-retryable: ${c.name} → one attempt, immediate incident (retries=3)`, async () => {
    const engine = await createWasmEngineClient();
    let calls = 0;
    try {
      await engine.registerWorker("github-read", () => {
        calls++;
        throw c.make();
      });
      await engine.deployResources([{ name: "non_retryable.bpmn", content: MODEL, contentType: "text/xml" }]);
      await engine.createInstance({ processDefinitionId: "non_retryable" });
      await engine.advanceTime(60_000);
      assert.equal(calls, 1, "handler invoked exactly once — no retry spent re-failing identically");
      const incidents = await engine.searchIncidents();
      assert.equal(incidents.length, 1);
      assert.match(String(incidents[0]?.errorMessage), c.message);
    } finally {
      await engine.close();
    }
  });
}

test("non-retryable control: an ordinary error is retried up to the budget", async () => {
  const engine = await createWasmEngineClient();
  let calls = 0;
  try {
    await engine.registerWorker("github-read", () => {
      calls++;
      throw new Error("transient");
    });
    await engine.deployResources([{ name: "non_retryable.bpmn", content: MODEL, contentType: "text/xml" }]);
    await engine.createInstance({ processDefinitionId: "non_retryable" });
    await engine.advanceTime(60_000);
    assert.equal(calls, 3, "ordinary failures consume the full retry budget");
  } finally {
    await engine.close();
  }
});
