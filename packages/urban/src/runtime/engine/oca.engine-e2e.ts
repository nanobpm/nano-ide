// End-to-end check of the oca-js engine client (issue #726) against a REAL Nano BPM engine.
//
// The stub-engine tests in oca.test.ts pin the wire contract, but only a real engine proves
// that native Falcon works after the SDK migration: deploy, start an instance, a worker
// activates and completes the job over the Falcon WebSocket, the instance completes, and the
// worker unsubscribes and the client closes without hanging (each test awaits both under the
// test timeout).
//
// The engine accepts unauthenticated loopback calls, so to prove auth forwarding the client
// talks to the engine through an auth-gating reverse proxy that rejects any request — REST
// or the Falcon WebSocket upgrade — lacking the expected `Authorization` header. It also
// serves an OAuth token endpoint for the OAUTH strategy.
//
// Run with `npm run test:engine-e2e -w packages/urban`. `NANO_ENGINE_BIN` must name the
// engine binary (`nanobpm-gateway-rest-server`, from the
// `@nanobpm/c8ctl-plugin-nano-<platform>` npm package); CI's `engine-e2e` job provides it.

import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { createServer, request, type IncomingMessage, type Server } from "node:http";
import { connect, type AddressInfo, type Socket } from "node:net";
import { createOcaEngineClient } from "./nanosdk.ts";
import type { EngineClient } from "../core/host.ts";

const ENGINE_BIN = process.env.NANO_ENGINE_BIN;

const BPMN = (id: string, jobType: string) => `<?xml version="1.0" encoding="UTF-8"?>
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

let engine: ChildProcess | undefined;
let enginePort = 0;
let engineLog = "";

function portOf(address: string | AddressInfo | null): number {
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
  throw new Error(`engine did not become ready: ${String(lastError)}\n${engineLog}`);
}

before(async () => {
  if (!ENGINE_BIN) {
    throw new Error("NANO_ENGINE_BIN is unset: point it at a nanobpm-gateway-rest-server binary");
  }
  enginePort = await freePort();
  engine = spawn(ENGINE_BIN, [], {
    env: { ...process.env, PORT: String(enginePort) },
    stdio: ["ignore", "pipe", "pipe"],
  });
  engine.stdout?.on("data", (d: Buffer) => {
    engineLog += d.toString();
  });
  engine.stderr?.on("data", (d: Buffer) => {
    engineLog += d.toString();
  });
  await waitForTopology(`http://127.0.0.1:${enginePort}`, 30_000);
});

after(async () => {
  if (!engine || engine.exitCode !== null) return;
  const exited = new Promise((r) => engine?.once("exit", r));
  engine.kill("SIGTERM");
  await exited;
});

interface AuthProxy {
  base: string;
  /** Requests rejected for a missing/wrong Authorization header. */
  rejected: string[];
  /** Falcon WebSocket upgrades that passed the auth gate and reached the engine. */
  upgrades: string[];
  tokenRequests: number;
  close(): Promise<void>;
}

/** A reverse proxy in front of the engine that demands `expectedAuth` on every request,
 *  including the WebSocket upgrade, and optionally serves an OAuth token endpoint. */
async function startAuthProxy(expectedAuth: string, oauthToken?: string): Promise<AuthProxy> {
  const rejected: string[] = [];
  const upgrades: string[] = [];
  const sockets = new Set<Socket>();
  let tokenRequests = 0;
  const target = `127.0.0.1:${enginePort}`;

  const server: Server = createServer((req, res) => {
    if (oauthToken && req.method === "POST" && req.url === "/oauth/token") {
      tokenRequests++;
      req.resume();
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ access_token: oauthToken, token_type: "Bearer", expires_in: 3600 }));
      return;
    }
    if (req.headers.authorization !== expectedAuth) {
      rejected.push(`${req.method} ${req.url}`);
      req.resume();
      res.writeHead(401).end();
      return;
    }
    const upstream = request(
      { host: "127.0.0.1", port: enginePort, method: req.method, path: req.url, headers: { ...req.headers, host: target } },
      (up: IncomingMessage) => {
        res.writeHead(up.statusCode ?? 502, up.headers);
        up.pipe(res);
      },
    );
    upstream.on("error", () => res.writeHead(502).end());
    req.pipe(upstream);
  });

  server.on("upgrade", (req: IncomingMessage, socket: Socket, head: Buffer) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
    if (req.headers.authorization !== expectedAuth) {
      rejected.push(`UPGRADE ${req.url}`);
      socket.end("HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n");
      return;
    }
    upgrades.push(req.url ?? "");
    const upstream = connect(enginePort, "127.0.0.1", () => {
      const lines = [`${req.method} ${req.url} HTTP/1.1`];
      for (let i = 0; i < req.rawHeaders.length; i += 2) {
        const name = req.rawHeaders[i];
        lines.push(`${name}: ${name.toLowerCase() === "host" ? target : req.rawHeaders[i + 1]}`);
      }
      upstream.write(`${lines.join("\r\n")}\r\n\r\n`);
      if (head.length > 0) upstream.write(head);
      upstream.pipe(socket);
      socket.pipe(upstream);
    });
    sockets.add(upstream);
    upstream.on("close", () => {
      sockets.delete(upstream);
      socket.destroy();
    });
    upstream.on("error", () => socket.destroy());
    socket.on("error", () => upstream.destroy());
  });

  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  const port = portOf(server.address());
  return {
    base: `http://127.0.0.1:${port}`,
    rejected,
    upgrades,
    get tokenRequests() {
      return tokenRequests;
    },
    close: () =>
      new Promise<void>((resolve) => {
        for (const s of sockets) s.destroy();
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}

interface LogLine {
  level: string;
  msg: string;
}

/** Deploy, start, let one worker complete the job, wait for the instance to complete, then
 *  shut down. Returns the transport the worker reported. */
async function roundTrip(client: EngineClient, logs: LogLine[], name: string): Promise<string> {
  // Close the client on every path: a failed deploy/search/assertion must not leave worker
  // polling or a Falcon socket alive (client.close() also stops registered workers).
  try {
    return await roundTripBody(client, logs, name);
  } finally {
    await client.close();
  }
}

async function roundTripBody(client: EngineClient, logs: LogLine[], name: string): Promise<string> {
  const processId = `e2e_${name}_${Date.now()}`;
  const jobType = `e2e-${name}-${Date.now()}`;
  const { deployed } = await client.deployResources([
    { name: `${processId}.bpmn`, content: BPMN(processId, jobType), contentType: "application/xml" },
  ]);
  assert.ok(deployed >= 1, "the model must deploy");

  const seen: string[] = [];
  const sub = await client.registerWorker(jobType, (job) => {
    seen.push(String(job.variables.input));
    return { output: `${String(job.variables.input)}-done` };
  });
  const { processInstanceKey } = await client.createInstance({
    processDefinitionId: processId,
    variables: { input: name },
  });

  const deadline = Date.now() + 20_000;
  let state: string | undefined;
  while (Date.now() < deadline) {
    const [snap] = await client.searchProcessInstances({ processInstanceKeys: [processInstanceKey] });
    state = snap?.state;
    if (state === "COMPLETED") break;
    await new Promise((r) => setTimeout(r, 100));
  }
  assert.equal(state, "COMPLETED", `instance ${processInstanceKey} must complete (engine log:\n${engineLog})`);
  assert.deepEqual(seen, [name], "the worker must handle the job exactly once");

  // The transport log line lands asynchronously once oca-js binds the worker's transport.
  const transportDeadline = Date.now() + 5_000;
  let transport: string | undefined;
  while (Date.now() < transportDeadline && transport === undefined) {
    const line = logs.find((l) => l.msg.startsWith(`worker ${jobType} transport: `));
    transport = line?.msg.slice(`worker ${jobType} transport: `.length);
    if (transport === undefined) await new Promise((r) => setTimeout(r, 50));
  }

  await sub.unsubscribe();
  return transport ?? "unreported";
}

function collectingLog(logs: LogLine[]) {
  return (level: string, msg: string) => {
    logs.push({ level, msg });
  };
}

test("native Falcon: a worker activates and completes a job on a real engine, then shuts down", async () => {
  const logs: LogLine[] = [];
  const client = await createOcaEngineClient({
    restAddress: `http://127.0.0.1:${enginePort}/v2`,
    transport: "falcon",
    log: collectingLog(logs),
  });
  assert.equal(await roundTrip(client, logs, "falcon"), "falcon");
});

test("auto transport selects Falcon on a real Nano engine", async () => {
  const logs: LogLine[] = [];
  const client = await createOcaEngineClient({
    restAddress: `http://127.0.0.1:${enginePort}/v2`,
    log: collectingLog(logs),
  });
  assert.equal(await roundTrip(client, logs, "auto"), "falcon");
});

test("REST transport still works against a real engine", async () => {
  const logs: LogLine[] = [];
  const client = await createOcaEngineClient({
    restAddress: `http://127.0.0.1:${enginePort}/v2`,
    transport: "rest",
    log: collectingLog(logs),
  });
  assert.equal(await roundTrip(client, logs, "rest"), "rest");
});

test("BEARER (CAMUNDA_TOKEN): the Falcon upgrade carries the token through an auth gate", async () => {
  const token = "e2e-bearer-token";
  const proxy = await startAuthProxy(`Bearer ${token}`);
  try {
    const logs: LogLine[] = [];
    const client = await createOcaEngineClient({
      restAddress: `${proxy.base}/v2`,
      token,
      transport: "falcon",
      log: collectingLog(logs),
    });
    assert.equal(await roundTrip(client, logs, "bearer"), "falcon");
    assert.deepEqual(proxy.rejected, []);
    assert.ok(proxy.upgrades.length >= 1, "the Falcon upgrade must pass the auth gate");
  } finally {
    await proxy.close();
  }
});

test("BASIC: the Falcon upgrade carries basic credentials through an auth gate", async () => {
  const proxy = await startAuthProxy(`Basic ${Buffer.from("e2e-user:e2e-pass").toString("base64")}`);
  try {
    const logs: LogLine[] = [];
    const client = await createOcaEngineClient({
      restAddress: `${proxy.base}/v2`,
      transport: "falcon",
      config: {
        CAMUNDA_AUTH_STRATEGY: "BASIC",
        CAMUNDA_BASIC_AUTH_USERNAME: "e2e-user",
        CAMUNDA_BASIC_AUTH_PASSWORD: "e2e-pass",
      },
      log: collectingLog(logs),
    });
    assert.equal(await roundTrip(client, logs, "basic"), "falcon");
    assert.deepEqual(proxy.rejected, []);
    assert.ok(proxy.upgrades.length >= 1, "the Falcon upgrade must pass the auth gate");
  } finally {
    await proxy.close();
  }
});

test("OAUTH: the Falcon upgrade carries the fetched access token through an auth gate", async () => {
  const accessToken = "e2e-oauth-access-token";
  const proxy = await startAuthProxy(`Bearer ${accessToken}`, accessToken);
  try {
    const logs: LogLine[] = [];
    const client = await createOcaEngineClient({
      restAddress: `${proxy.base}/v2`,
      transport: "falcon",
      config: {
        CAMUNDA_AUTH_STRATEGY: "OAUTH",
        CAMUNDA_CLIENT_ID: "e2e-client",
        CAMUNDA_CLIENT_SECRET: "e2e-secret",
        CAMUNDA_OAUTH_URL: `${proxy.base}/oauth/token`,
      },
      log: collectingLog(logs),
    });
    assert.equal(await roundTrip(client, logs, "oauth"), "falcon");
    assert.deepEqual(proxy.rejected, []);
    assert.ok(proxy.tokenRequests >= 1, "the client must fetch an OAuth token");
    assert.ok(proxy.upgrades.length >= 1, "the Falcon upgrade must pass the auth gate");
  } finally {
    await proxy.close();
  }
});

test("control: the auth gate rejects a client without credentials", async () => {
  const proxy = await startAuthProxy("Bearer required-token");
  try {
    const client = await createOcaEngineClient({ restAddress: `${proxy.base}/v2`, transport: "falcon" });
    await assert.rejects(
      client.deployResources([{ name: "x.bpmn", content: BPMN("e2e_control", "e2e-control"), contentType: "application/xml" }]),
    ).finally(() => client.close());
    assert.ok(proxy.rejected.length >= 1, "the unauthenticated call must be rejected by the gate");
  } finally {
    await proxy.close();
  }
});
