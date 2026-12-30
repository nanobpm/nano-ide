// The oca-js (`@camunda8/orchestration-cluster-api`) engine client (issue #726): the default
// engine client is built on oca-js with native Falcon, a real oca-js client injects with no
// glue, the Falcon upgrade carries the client's auth for BASIC as well as BEARER, and the
// transport each worker actually selected (including a REST fallback) is reported in the log.
//
// These tests drive a REAL oca-js client against a local stub engine (node:http): it serves
// `/v2/topology` (advertising a Falcon path), the REST job-activation/command endpoints, and
// records — then refuses — the Falcon WebSocket upgrade, so `auto` falls back to REST.

import { test } from "node:test";
import assert from "node:assert/strict";
import type { HttpResponseMetrics } from "./transport-metrics.ts";
import { createServer, type IncomingHttpHeaders, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { createCamundaClient } from "@camunda8/orchestration-cluster-api";
import {
  createNanoSdkEngineClient,
  createOcaEngineClient,
  ocaClientConfig,
  SdkEngineClient,
  workerTransportFor,
  type OcaClient,
  type OcaJobWorker,
} from "./nanosdk.ts";
import { ENGINE_AUTH_ENV_KEYS, engineAuthConfig } from "../run.ts";
import { BpmnError } from "../core/host.ts";
import { isRecord } from "../core/guards.ts";

interface StubJob {
  jobKey: string;
  type: string;
  variables: Record<string, unknown>;
}

interface Stub {
  base: string;
  upgrades: IncomingHttpHeaders[];
  topologyAuth: (string | undefined)[];
  commands: { path: string; body: unknown }[];
  /** Form bodies POSTed to the stub's OAuth token endpoint (`/oauth/token`). */
  tokenRequests: URLSearchParams[];
  close(): Promise<void>;
}

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    let data = "";
    req.setEncoding("utf8");
    req.on("data", (c: string) => {
      data += c;
    });
    req.on("end", () => resolve(data));
    req.on("error", reject);
  });
}

function activatedJob(job: StubJob): Record<string, unknown> {
  return {
    jobKey: job.jobKey,
    type: job.type,
    processInstanceKey: "2251799813685250",
    processDefinitionKey: "2251799813685249",
    processDefinitionId: "proc",
    processDefinitionVersion: 1,
    elementId: "task",
    elementInstanceKey: "2251799813685252",
    customHeaders: {},
    worker: "w",
    retries: 3,
    deadline: Date.now() + 60_000,
    variables: job.variables,
    tenantId: "<default>",
    kind: "BPMN_ELEMENT",
    listenerEventType: "UNSPECIFIED",
    userTask: null,
    tags: [],
    rootProcessInstanceKey: null,
  };
}

/** The stub's body for every paged agent-instance search (an empty page). */
const EMPTY_PAGE_BODY = JSON.stringify({ items: [], page: { totalItems: 0 } });

/** The stub's body for a backpressure (503 RESOURCE_EXHAUSTED) search failure. */
const RETRYABLE_ERROR_BODY = JSON.stringify({ type: "about:blank", title: "RESOURCE_EXHAUSTED", status: 503, detail: "backpressure" });

/** A stub engine. `jobs` are handed out once each, on the first activations. */
async function startStub(jobs: StubJob[] = [], failFirstSearches = 0): Promise<Stub> {
  const pending = [...jobs];
  let searchFailuresLeft = failFirstSearches;
  const upgrades: IncomingHttpHeaders[] = [];
  const topologyAuth: (string | undefined)[] = [];
  const commands: { path: string; body: unknown }[] = [];
  const tokenRequests: URLSearchParams[] = [];
  const server: Server = createServer(async (req, res) => {
    const url = req.url ?? "";
    const raw = req.method === "POST" ? await readBody(req) : "";
    res.setHeader("content-type", "application/json");
    if (req.method === "GET" && url === "/v2/topology") {
      topologyAuth.push(req.headers.authorization);
      res.end(
        JSON.stringify({
          brokers: [],
          clusterSize: 1,
          partitionsCount: 1,
          replicationFactor: 1,
          gatewayVersion: "8.9.0",
          lastCompletedChangeId: "-1",
          nano: { engine: "nanobpmn", falconPath: "/v2/falcon" },
        }),
      );
      return;
    }
    if (req.method === "POST" && url === "/oauth/token") {
      tokenRequests.push(new URLSearchParams(raw));
      res.end(JSON.stringify({ access_token: "issued", token_type: "Bearer", expires_in: 3600 }));
      return;
    }
    if (req.method === "POST" && url === "/v2/jobs/activation") {
      // Hand out only a job of the requested type, so concurrent workers never consume
      // each other's fixtures (the outcome must not depend on request ordering).
      const requested: unknown = raw ? JSON.parse(raw) : undefined;
      const wantType = isRecord(requested) && typeof requested.type === "string" ? requested.type : undefined;
      const idx = pending.findIndex((j) => j.type === wantType);
      const job = idx === -1 ? undefined : pending.splice(idx, 1)[0];
      const respond = () => res.end(JSON.stringify({ jobs: job ? [activatedJob(job)] : [] }));
      // An empty long poll resolves after a short wait, like the engine's request timeout.
      if (job) respond();
      else setTimeout(respond, 50);
      return;
    }
    if (req.method === "POST" && (url === "/v2/agent-instances/search" || /^\/v2\/agent-instances\/[^/]+\/history\/search$/.test(url))) {
      if (searchFailuresLeft > 0) {
        searchFailuresLeft--;
        res.statusCode = 503;
        res.end(RETRYABLE_ERROR_BODY);
        return;
      }
      res.end(EMPTY_PAGE_BODY);
      return;
    }
    if (req.method === "POST" && url.startsWith("/v2/jobs/")) {
      commands.push({ path: url, body: raw ? JSON.parse(raw) : undefined });
      res.statusCode = 204;
      res.end();
      return;
    }
    res.statusCode = 404;
    res.end(JSON.stringify({ title: "not found" }));
  });
  // Record the Falcon upgrade's headers, then refuse it: `auto` must fall back to REST.
  server.on("upgrade", (req, socket) => {
    upgrades.push(req.headers);
    // An upgraded socket is handed over raw, with no `error` listener: a client that resets
    // the connection after reading the refusal (or on engine.close()) emits ECONNRESET here,
    // which would surface as an uncaught exception failing whichever test is running.
    socket.on("error", () => {});
    socket.end("HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\n\r\n");
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address: AddressInfo | string | null = server.address();
  if (address === null || typeof address === "string") throw new Error("stub engine is not on TCP");
  const { port } = address;
  return {
    base: `http://127.0.0.1:${port}/v2`,
    upgrades,
    topologyAuth,
    commands,
    tokenRequests,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}

async function until(cond: () => boolean, what: string, timeoutMs = 10_000): Promise<void> {
  const start = Date.now();
  while (!cond()) {
    if (Date.now() - start > timeoutMs) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 20));
  }
}

type LogLine = { level: string; msg: string; fields?: Record<string, unknown> };

function recorder(): { lines: LogLine[]; log: (level: "debug" | "info" | "warn" | "error", msg: string, fields?: Record<string, unknown>) => void } {
  const lines: LogLine[] = [];
  return { lines, log: (level, msg, fields) => lines.push({ level, msg, fields }) };
}

// ── Config derivation ────────────────────────────────────────────────────────

test("ocaClientConfig: a static token selects BEARER and worker transport defaults to auto", () => {
  assert.deepEqual(ocaClientConfig({ restAddress: "http://localhost:8080/v2", token: "t0k" }), {
    CAMUNDA_REST_ADDRESS: "http://localhost:8080/v2",
    CAMUNDA_BEARER_TOKEN: "t0k",
    CAMUNDA_AUTH_STRATEGY: "BEARER",
    CAMUNDA_WORKER_TRANSPORT: "auto",
  });
});

test("ocaClientConfig: an explicit auth strategy is kept and extra config passes through", () => {
  const config = ocaClientConfig({
    restAddress: "http://localhost:8080/v2",
    transport: "rest",
    config: {
      CAMUNDA_AUTH_STRATEGY: "BASIC",
      CAMUNDA_BASIC_AUTH_USERNAME: "demo",
      CAMUNDA_BASIC_AUTH_PASSWORD: "pw",
      CAMUNDA_CLIENT_ID: undefined,
    },
  });
  assert.deepEqual(config, {
    CAMUNDA_AUTH_STRATEGY: "BASIC",
    CAMUNDA_BASIC_AUTH_USERNAME: "demo",
    CAMUNDA_BASIC_AUTH_PASSWORD: "pw",
    CAMUNDA_REST_ADDRESS: "http://localhost:8080/v2",
    CAMUNDA_WORKER_TRANSPORT: "rest",
  });
});

test("workerTransportFor maps CAMUNDA_TRANSPORT onto CAMUNDA_WORKER_TRANSPORT", () => {
  assert.equal(workerTransportFor(undefined), "auto");
  assert.equal(workerTransportFor("AUTO"), "auto");
  assert.equal(workerTransportFor("falcon"), "falcon");
  assert.equal(workerTransportFor("rest"), "rest");
  assert.throws(() => workerTransportFor("embedded"), /inject an embedded engine client/);
  assert.throws(() => workerTransportFor("grpc"), /unknown CAMUNDA_TRANSPORT "grpc"/);
});

test("engineAuthConfig reads the oca-js auth keys from the host env, skipping unset/empty", () => {
  const env: Record<string, string> = {
    CAMUNDA_AUTH_STRATEGY: "OAUTH",
    CAMUNDA_CLIENT_ID: "id",
    CAMUNDA_CLIENT_SECRET: "secret",
    CAMUNDA_OAUTH_URL: "https://auth.example.com/token",
    CAMUNDA_TOKEN_AUDIENCE: "",
    UNRELATED: "x",
  };
  assert.deepEqual(engineAuthConfig((k) => env[k]), {
    CAMUNDA_AUTH_STRATEGY: "OAUTH",
    CAMUNDA_CLIENT_ID: "id",
    CAMUNDA_CLIENT_SECRET: "secret",
    CAMUNDA_OAUTH_URL: "https://auth.example.com/token",
  });
});

test("the deprecated nano-sdk names alias the oca-js ones", () => {
  assert.equal(createNanoSdkEngineClient, createOcaEngineClient);
});

// ── Real oca-js client ───────────────────────────────────────────────────────

test("an injected oca-js client works with no glue: complete and BPMN error over REST", async () => {
  const stub = await startStub([
    { jobKey: "2251799813685300", type: "ok-job", variables: { n: 1 } },
    { jobKey: "2251799813685301", type: "err-job", variables: {} },
  ]);
  const sdk = createCamundaClient({
    config: {
      CAMUNDA_REST_ADDRESS: stub.base,
      CAMUNDA_AUTH_STRATEGY: "NONE",
      CAMUNDA_WORKER_TRANSPORT: "rest",
      CAMUNDA_SDK_LOG_LEVEL: "silent",
    },
  });
  // No adapter glue: the oca-js client is handed straight to the factory.
  const engine = await createOcaEngineClient({ restAddress: stub.base, client: sdk });
  try {
    assert.ok(engine instanceof SdkEngineClient);
    assert.equal(engine.sdk, sdk);
    await engine.registerWorker("ok-job", async (job) => ({ doubled: Number(job.variables.n) * 2 }));
    await engine.registerWorker("err-job", async () => {
      throw new BpmnError("E_MODELLED", "modelled failure");
    });
    await until(() => stub.commands.length >= 2, "both job commands");
    const completion = stub.commands.find((c) => c.path === "/v2/jobs/2251799813685300/completion");
    assert.ok(completion, `completion sent: ${JSON.stringify(stub.commands)}`);
    assert.deepEqual(completion.body, { variables: { doubled: 2 } });
    const error = stub.commands.find((c) => c.path === "/v2/jobs/2251799813685301/error");
    assert.ok(error, `BPMN error sent via job.error(): ${JSON.stringify(stub.commands)}`);
    assert.match(JSON.stringify(error.body), /"errorCode":"E_MODELLED"/);
  } finally {
    await engine.close();
    await stub.close();
  }
});

test("default client, BASIC + auto: the Falcon upgrade carries Authorization and the REST fallback is reported", async () => {
  const stub = await startStub();
  const { lines, log } = recorder();
  const engine = await createOcaEngineClient({
    restAddress: stub.base,
    transport: "auto",
    config: {
      CAMUNDA_AUTH_STRATEGY: "BASIC",
      CAMUNDA_BASIC_AUTH_USERNAME: "demo",
      CAMUNDA_BASIC_AUTH_PASSWORD: "demo-pw",
      CAMUNDA_SDK_LOG_LEVEL: "silent",
    },
    log,
  });
  try {
    await engine.registerWorker("basic-job", async () => ({}));
    await until(() => lines.some((l) => l.msg === "worker basic-job transport: rest"), "the transport report");
    const expected = `Basic ${Buffer.from("demo:demo-pw").toString("base64")}`;
    assert.ok(stub.upgrades.length >= 1, "a Falcon upgrade was attempted");
    assert.equal(stub.upgrades[0].authorization, expected);
    assert.equal(stub.topologyAuth[0], expected);
    const report = lines.find((l) => l.msg === "worker basic-job transport: rest");
    assert.equal(report?.level, "warn");
    assert.deepEqual(report?.fields, { jobType: "basic-job", transport: "rest" });
  } finally {
    await engine.close();
    await stub.close();
  }
});

/** Run `fn` with `vars` set in `process.env`, restoring the previous values afterwards. */
async function withProcessEnv(vars: Record<string, string>, fn: () => Promise<void>): Promise<void> {
  const previous = Object.keys(vars).map((k) => [k, process.env[k]] as const);
  Object.assign(process.env, vars);
  try {
    await fn();
  } finally {
    for (const [k, v] of previous) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}

const basicHeader = (user: string, pass: string) => `Basic ${Buffer.from(`${user}:${pass}`).toString("base64")}`;

/** The Authorization header a default client built from `opts` sends on its first REST call. */
async function firstAuthorization(stub: Stub, opts: { token?: string; config: Record<string, string> }): Promise<string | undefined> {
  const engine = await createOcaEngineClient({
    restAddress: stub.base,
    token: opts.token,
    config: { CAMUNDA_SDK_LOG_LEVEL: "silent", ...opts.config },
  });
  try {
    await engine.registerWorker("auth-job", async () => ({}));
    await until(() => stub.topologyAuth.length >= 1, "the topology request");
    return stub.topologyAuth[0];
  } finally {
    await engine.close();
  }
}

// #807: oca-js checks a strategy's required keys against the environment before the explicit
// config, so an empty variable used to mask an explicit value. Every auth setting is emptied for
// every strategy, so a new key in ENGINE_AUTH_ENV_KEYS joins the guard by itself.
const EXPLICIT_AUTH: { name: string; token?: string; config: (stub: Stub) => Record<string, string>; authorization: string }[] = [
  {
    name: "BASIC",
    config: () => ({
      CAMUNDA_AUTH_STRATEGY: "BASIC",
      CAMUNDA_BASIC_AUTH_USERNAME: "user",
      CAMUNDA_BASIC_AUTH_PASSWORD: "pass",
    }),
    authorization: basicHeader("user", "pass"),
  },
  {
    name: "BEARER via config",
    config: () => ({ CAMUNDA_AUTH_STRATEGY: "BEARER", CAMUNDA_BEARER_TOKEN: "static" }),
    authorization: "Bearer static",
  },
  { name: "BEARER via token", token: "static", config: () => ({}), authorization: "Bearer static" },
  {
    name: "OAUTH",
    config: (stub) => ({
      CAMUNDA_AUTH_STRATEGY: "OAUTH",
      CAMUNDA_CLIENT_ID: "client",
      CAMUNDA_CLIENT_SECRET: "shh",
      CAMUNDA_OAUTH_URL: new URL("/oauth/token", stub.base).href,
      CAMUNDA_OAUTH_SCOPE: "scope-a",
      CAMUNDA_TOKEN_AUDIENCE: "audience-a",
    }),
    authorization: "Bearer issued",
  },
];

for (const blank of ["", "  "]) {
  for (const { name, token, config, authorization } of EXPLICIT_AUTH) {
    test(`default client: explicit ${name} auth wins over ${JSON.stringify(blank)} environment values (#807)`, async () => {
      const stub = await startStub();
      try {
        await withProcessEnv(Object.fromEntries(ENGINE_AUTH_ENV_KEYS.map((k) => [k, blank])), async () => {
          assert.equal(await firstAuthorization(stub, { token, config: config(stub) }), authorization);
          if (name === "OAUTH") {
            const form = Object.fromEntries(stub.tokenRequests[0]);
            assert.equal(form.client_id, "client");
            assert.equal(form.client_secret, "shh");
            assert.equal(form.scope, "scope-a");
            assert.equal(form.audience, "audience-a");
          }
        });
      } finally {
        await stub.close();
      }
    });
  }
}

test("the explicit-auth guard covers every auth setting urban passes on (#807)", async () => {
  const stub = await startStub();
  try {
    const covered = new Set(EXPLICIT_AUTH.flatMap((c) => Object.keys(c.config(stub))));
    assert.deepEqual(ENGINE_AUTH_ENV_KEYS.filter((k) => !covered.has(k)), []);
  } finally {
    await stub.close();
  }
});

test("default client: non-empty environment values keep their precedence next to a shielded one (#807)", async () => {
  const stub = await startStub();
  try {
    await withProcessEnv(
      {
        CAMUNDA_AUTH_STRATEGY: "NONE", // explicit config wins over a non-empty value, as before
        CAMUNDA_BASIC_AUTH_USERNAME: "", // shielded
        CAMUNDA_BASIC_AUTH_PASSWORD: "env-pass", // not configured: still read from the environment
      },
      async () => {
        const config = { CAMUNDA_AUTH_STRATEGY: "BASIC", CAMUNDA_BASIC_AUTH_USERNAME: "user" };
        assert.equal(await firstAuthorization(stub, { config }), basicHeader("user", "env-pass"));
      },
    );
  } finally {
    await stub.close();
  }
});

test("default client: a required setting that is empty in the environment and not configured still fails (#807)", async () => {
  await withProcessEnv({ CAMUNDA_BASIC_AUTH_USERNAME: "", CAMUNDA_BASIC_AUTH_PASSWORD: "" }, async () => {
    await assert.rejects(
      createOcaEngineClient({
        restAddress: "http://localhost:8080/v2",
        config: { CAMUNDA_AUTH_STRATEGY: "BASIC", CAMUNDA_BASIC_AUTH_USERNAME: "user" },
      }),
      /Missing required configuration for BASIC: CAMUNDA_BASIC_AUTH_PASSWORD$/m,
    );
  });
});

test("default client, static token: the Falcon upgrade carries the bearer token", async () => {
  const stub = await startStub();
  const engine = await createOcaEngineClient({
    restAddress: stub.base,
    token: "s3cr3t-token",
    config: { CAMUNDA_SDK_LOG_LEVEL: "silent" },
  });
  try {
    await engine.registerWorker("bearer-job", async () => ({}));
    await until(() => stub.upgrades.length >= 1, "the Falcon upgrade");
    assert.equal(stub.upgrades[0].authorization, "Bearer s3cr3t-token");
  } finally {
    await engine.close();
    await stub.close();
  }
});

test("default client: both paged agent-instance searches report transport bytes and the onHttpResponse hook (#749)", async () => {
  const stub = await startStub();
  const seen: HttpResponseMetrics[] = [];
  const engine = await createOcaEngineClient({
    restAddress: stub.base,
    config: { CAMUNDA_SDK_LOG_LEVEL: "silent" },
    onHttpResponse: (m) => seen.push(m),
  });
  try {
    const bytes = Buffer.byteLength(EMPTY_PAGE_BODY);
    const instances = await engine.searchAgentInstancesPage();
    assert.equal(instances.responseBytes, bytes);
    const history = await engine.searchAgentInstanceHistoryPage("42");
    assert.equal(history.responseBytes, bytes);
    const searches = seen.filter((m) => m.url.includes("/agent-instances"));
    assert.deepEqual(
      searches.map((m) => [m.method, new URL(m.url).pathname, m.status, m.bytes]),
      [
        ["POST", "/v2/agent-instances/search", 200, bytes],
        ["POST", "/v2/agent-instances/42/history/search", 200, bytes],
      ],
    );
  } finally {
    await engine.close();
    await stub.close();
  }
});

test("default client: a backpressured search against the real SDK is one request whose error body the hook meters (#749)", async () => {
  // The real oca-js SDK (11.0.0-alpha.58) runs an eventually consistent search with
  // `waitUpToMs: 0` as a single invoke — no SDK-internal retry, even on a retryable 503
  // RESOURCE_EXHAUSTED. Pin that against the real client: exactly one response is observed,
  // its error body is metered once by the hook, and the error reaches the caller. If an SDK
  // upgrade starts retrying here, this test flags it so retry metering is re-verified.
  const stub = await startStub([], 1);
  const seen: HttpResponseMetrics[] = [];
  const engine = await createOcaEngineClient({
    restAddress: stub.base,
    config: { CAMUNDA_SDK_LOG_LEVEL: "silent" },
    onHttpResponse: (m) => seen.push(m),
  });
  try {
    await assert.rejects(engine.searchAgentInstancesPage(), (err: unknown) => isRecord(err) && err.status === 503);
    const searches = seen.filter((m) => m.url.includes("/agent-instances"));
    assert.deepEqual(
      searches.map((m) => [m.method, new URL(m.url).pathname, m.status, m.bytes]),
      [["POST", "/v2/agent-instances/search", 503, Buffer.byteLength(RETRYABLE_ERROR_BODY)]],
    );
    // The next call succeeds and is metered on its own — the failed response leaks nothing into it.
    const page = await engine.searchAgentInstancesPage();
    assert.equal(page.responseBytes, Buffer.byteLength(EMPTY_PAGE_BODY));
  } finally {
    await engine.close();
    await stub.close();
  }
});

// ── Transport reporting with an injected worker ──────────────────────────────

test("the selected transport is logged once selection leaves pending", async () => {
  let transport = "pending";
  const worker: OcaJobWorker = {
    get transport() {
      return transport;
    },
    start() {},
    stop() {},
  };
  const client: Partial<OcaClient> = { createJobWorker: () => worker };
  const { lines, log } = recorder();
  // biome-ignore lint/plugin: a partial fake — only createJobWorker is exercised by registerWorker.
  const engine = new SdkEngineClient(client as OcaClient, log);
  await engine.registerWorker("falcon-job", async () => ({}));
  assert.equal(lines.filter((l) => l.msg.includes("transport")).length, 0, "nothing logged while pending");
  transport = "falcon";
  await until(() => lines.some((l) => l.msg === "worker falcon-job transport: falcon"), "the falcon report");
  assert.equal(lines.find((l) => l.msg.includes("transport"))?.level, "info");
  await engine.close();
});

test("a worker that reports no transport logs nothing", async () => {
  const worker: OcaJobWorker = { start() {}, stop() {} };
  const client: Partial<OcaClient> = { createJobWorker: () => worker };
  const { lines, log } = recorder();
  // biome-ignore lint/plugin: a partial fake — only createJobWorker is exercised by registerWorker.
  const engine = new SdkEngineClient(client as OcaClient, log);
  await engine.registerWorker("quiet-job", async () => ({}));
  await new Promise((r) => setTimeout(r, 100));
  assert.equal(lines.filter((l) => l.msg.includes("transport")).length, 0);
  await engine.close();
});
