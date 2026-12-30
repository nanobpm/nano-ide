// Shared harness for the `*.engine-e2e.ts` suites: spawn a REAL Nano BPM engine
// (`NANO_ENGINE_BIN`, the `nanobpm-gateway-rest-server` binary) on a free loopback port for the
// duration of a test file, plus a minimal one-service-task BPMN model (with DI) to deploy to it.
// One canonical implementation, so the e2e suites cannot drift in how they boot the engine.

import { after, before } from "node:test";
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";

/** A one-service-task process (`start → task(jobType) → end`) with diagram interchange. */
export const oneTaskBpmn = (id: string, jobType: string) => `<?xml version="1.0" encoding="UTF-8"?>
<bpmn:definitions xmlns:bpmn="http://www.omg.org/spec/BPMN/20100524/MODEL"
  xmlns:bpmndi="http://www.omg.org/spec/BPMN/20100524/DI"
  xmlns:dc="http://www.omg.org/spec/DD/20100524/DC"
  xmlns:di="http://www.omg.org/spec/DD/20100524/DI"
  xmlns:zeebe="http://camunda.org/schema/zeebe/1.0"
  id="defs_${id}" targetNamespace="http://bpmn.io/schema/bpmn">
  <bpmn:process id="${id}" isExecutable="true">
    <bpmn:startEvent id="start"><bpmn:outgoing>f1</bpmn:outgoing></bpmn:startEvent>
    <bpmn:serviceTask id="task">
      <bpmn:extensionElements><zeebe:taskDefinition type="${jobType}" /></bpmn:extensionElements>
      <bpmn:incoming>f1</bpmn:incoming><bpmn:outgoing>f2</bpmn:outgoing>
    </bpmn:serviceTask>
    <bpmn:endEvent id="end"><bpmn:incoming>f2</bpmn:incoming></bpmn:endEvent>
    <bpmn:sequenceFlow id="f1" sourceRef="start" targetRef="task" />
    <bpmn:sequenceFlow id="f2" sourceRef="task" targetRef="end" />
  </bpmn:process>
  <bpmndi:BPMNDiagram id="diagram_${id}">
    <bpmndi:BPMNPlane id="plane_${id}" bpmnElement="${id}">
      <bpmndi:BPMNShape id="start_di" bpmnElement="start"><dc:Bounds x="100" y="100" width="36" height="36" /></bpmndi:BPMNShape>
      <bpmndi:BPMNShape id="task_di" bpmnElement="task"><dc:Bounds x="190" y="78" width="100" height="80" /></bpmndi:BPMNShape>
      <bpmndi:BPMNShape id="end_di" bpmnElement="end"><dc:Bounds x="350" y="100" width="36" height="36" /></bpmndi:BPMNShape>
      <bpmndi:BPMNEdge id="f1_di" bpmnElement="f1"><di:waypoint x="136" y="118" /><di:waypoint x="190" y="118" /></bpmndi:BPMNEdge>
      <bpmndi:BPMNEdge id="f2_di" bpmnElement="f2"><di:waypoint x="290" y="118" /><di:waypoint x="350" y="118" /></bpmndi:BPMNEdge>
    </bpmndi:BPMNPlane>
  </bpmndi:BPMNDiagram>
</bpmn:definitions>
`;

export function portOf(address: string | AddressInfo | null): number {
  if (address === null || typeof address === "string") throw new Error("server is not listening on a TCP port");
  return address.port;
}

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const s = createServer();
    s.once("error", reject);
    s.listen(0, "127.0.0.1", () => {
      const port = portOf(s.address());
      s.close(() => resolve(port));
    });
  });
}

/** The engine a test file runs against; `port`/`log` are valid once the file's `before` ran. */
export interface RealEngine {
  readonly port: number;
  /** The engine's combined stdout/stderr so far, for assertion messages. */
  readonly log: string;
}

/** Register file-level `before`/`after` hooks that boot the engine and stop it afterwards. */
export function useRealEngine(): RealEngine {
  let engine: ChildProcess | undefined;
  let port = 0;
  let log = "";

  async function waitForTopology(base: string, timeoutMs: number): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    let lastError: unknown;
    while (Date.now() < deadline) {
      try {
        const res = await fetch(`${base}/v2/topology`);
        if (res.ok) {
          const body: unknown = await res.json();
          assert.ok(JSON.stringify(body).includes("falconPath"), "engine topology must advertise Falcon");
          return;
        }
      } catch (err) {
        lastError = err;
      }
      await new Promise((r) => setTimeout(r, 100));
    }
    throw new Error(`engine did not become ready: ${String(lastError)}\n${log}`);
  }

  before(async () => {
    const bin = process.env.NANO_ENGINE_BIN;
    if (!bin) throw new Error("NANO_ENGINE_BIN is unset: point it at a nanobpm-gateway-rest-server binary");
    port = await freePort();
    engine = spawn(bin, [], { env: { ...process.env, PORT: String(port) }, stdio: ["ignore", "pipe", "pipe"] });
    engine.stdout?.on("data", (d: Buffer) => {
      log += d.toString();
    });
    engine.stderr?.on("data", (d: Buffer) => {
      log += d.toString();
    });
    await waitForTopology(`http://127.0.0.1:${port}`, 30_000);
  });

  after(async () => {
    if (!engine || engine.exitCode !== null) return;
    const exited = new Promise((r) => engine?.once("exit", r));
    engine.kill("SIGTERM");
    await exited;
  });

  return {
    get port() {
      return port;
    },
    get log() {
      return log;
    },
  };
}
