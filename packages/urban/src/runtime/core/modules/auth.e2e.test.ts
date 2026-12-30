// End-to-end OIDC test (ADR 0069, issue #673): a real Urban app on the node host against a mock
// OIDC issuer — login → callback → authenticated page data fetch, bearer callers, the role gate,
// CSRF, MCP-free operation dispatch, and the zero-config (disabled) mode.

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createNodeHost } from "../../adapters/node.ts";
import { createUrbanApp, type UrbanApp } from "../runtime.ts";
import type { EngineClient } from "../host.ts";
import { CSRF_COOKIE, CSRF_HEADER, SESSION_COOKIE } from "./auth.ts";
import { signJwt, startMockIssuer, type MockIssuer } from "../../oidc-mock-issuer.test-utils.ts";
import { AUTH_SHELL_JS } from "./pages.ts";

const CLIENT = "urban-app";
const SECRET = "client-s3cret";
/** The API audience bearer tokens must carry (issue #776): never the browser client id. */
const API = "urban-api";

// A no-op engine double: this app never touches the engine seam.
const engine: EngineClient = {
  deployResources: async () => ({ deployed: 0 }),
  createInstance: async () => ({ processInstanceKey: "pi" }),
  cancelInstance: async () => {},
  publishMessage: async () => {},
  searchUserTasks: async () => [],
  openUserTasks: async () => [],
  getForm: async () => null,
  searchProcessInstances: async () => [],
  searchElementInstances: async () => [],
  searchElementInstanceWaitStates: async () => [],
  getElementInstance: async () => null,
  searchIncidents: async () => [],
  searchVariables: async () => [],
  searchJobs: async () => [],
  getProcessDefinitionXml: async () => null,
  searchAgentInstances: async () => [],
  searchAgentInstanceHistory: async () => [],
  searchAgentInstancesPage: async () => ({ items: [], page: { totalItems: 0, hasMoreTotalItems: false, startCursor: null, endCursor: null } }),
  searchUserTasksPage: async () => ({ items: [], page: { totalItems: 0, hasMoreTotalItems: false, startCursor: null, endCursor: null } }),
  searchProcessInstancesPage: async () => ({ items: [], page: { totalItems: 0, hasMoreTotalItems: false, startCursor: null, endCursor: null } }),
  searchVariablesPage: async () => ({ items: [], page: { totalItems: 0, hasMoreTotalItems: false, startCursor: null, endCursor: null } }),
  searchElementInstancesPage: async () => ({ items: [], page: { totalItems: 0, hasMoreTotalItems: false, startCursor: null, endCursor: null } }),
  searchElementInstanceWaitStatesPage: async () => ({ items: [], page: { totalItems: 0, hasMoreTotalItems: false, startCursor: null, endCursor: null } }),
  searchIncidentsPage: async () => ({ items: [], page: { totalItems: 0, hasMoreTotalItems: false, startCursor: null, endCursor: null } }),
  searchJobsPage: async () => ({ items: [], page: { totalItems: 0, hasMoreTotalItems: false, startCursor: null, endCursor: null } }),
  searchAgentInstanceHistoryPage: async () => ({ items: [], page: { totalItems: 0, hasMoreTotalItems: false, startCursor: null, endCursor: null } }),
  getAgentInstance: async () => null,
  resolveIncident: async () => {},
  updateJobRetries: async () => {},
  setVariables: async () => {},
  completeUserTask: async () => {},
  registerWorker: async (jobType) => ({ jobType, unsubscribe: async () => {} }),
  close: async () => {},
};

const spec = {
  openapi: "3.0.0",
  info: { title: "t", version: "1" },
  paths: {
    "/whoami": { get: { operationId: "whoami", responses: { "200": { description: "ok" } } } },
    // An anonymous security alternative must not switch off requireLogin (it enforces nothing).
    "/openalt": { get: { operationId: "openalt", security: [{}], responses: { "200": { description: "ok" } } } },
    "/answer": {
      post: {
        operationId: "answer",
        "x-urban-required-role": "operator",
        responses: { "200": { description: "ok" } },
      },
    },
  },
};

type LogSink = (level: string, msg: string, fields?: Record<string, unknown>) => void;

async function makeApp(security: Record<string, unknown> | undefined, log: LogSink = () => {}): Promise<{ app: UrbanApp; dir: string; base: string }> {
  const dir = await mkdtemp(join(tmpdir(), "urban-auth-"));
  await mkdir(join(dir, "operations"));
  await mkdir(join(dir, "pages"));
  await writeFile(join(dir, "openapi.json"), JSON.stringify(spec));
  const echo = `export default ({ caller }) => ({ body: { kind: caller.kind, username: caller.username ?? null, clientId: caller.clientId ?? null, roles: caller.roles } });\n`;
  await writeFile(join(dir, "operations", "whoami.ts"), echo);
  await writeFile(join(dir, "operations", "answer.ts"), echo);
  await writeFile(join(dir, "operations", "openalt.ts"), echo);
  await mkdir(join(dir, "actions"));
  await writeFile(join(dir, "actions", "who.ts"), echo);
  await writeFile(join(dir, "pages", "home.page.json"), JSON.stringify({ title: "Home", nodes: [] }));
  const manifest = {
    schemaVersion: 1,
    id: "auth-app",
    name: "Auth App",
    api: { spec: "openapi.json", dir: "operations" },
    actions: [{ path: "/app/actions/who", module: "actions/who.ts" }],
    surfaces: { pages: { enabled: true } },
    triggers: [{ id: "hook", type: "webhook", path: "/hooks/ping", action: { message: "ping" } }],
    data: { default: "app", sources: { app: { driver: "sqlite", url: "file:./app.db" } } },
    ...(security ? { security } : {}),
  };
  await writeFile(join(dir, "nano.app.json"), JSON.stringify(manifest));
  const host = createNodeHost({ cwd: dir, log });
  const app = await createUrbanApp({ host, engine, root: ".", port: 0 });
  await app.start();
  return { app, dir, base: `http://127.0.0.1:${app.httpPort}` };
}

/** `audience: null` leaves it unconfigured (bearer access disabled). */
function oidcSecurity(iss: MockIssuer, audience: string[] | null = [API]): Record<string, unknown> {
  return {
    mode: "oidc",
    providers: [
      {
        id: "dex",
        type: "oidc",
        issuer: iss.url,
        clientId: CLIENT,
        clientSecret: SECRET,
        ...(audience ? { audience } : {}),
        claims: { login: "github_login" },
        groupRoles: { "acme:ops": ["operator"] },
      },
    ],
  };
}

/** Collect `name=value` pairs from a response's Set-Cookie headers. */
function cookieJar(res: Response): Record<string, string> {
  const jar: Record<string, string> = {};
  for (const line of res.headers.getSetCookie()) {
    const [pair] = line.split(";");
    const eq = pair.indexOf("=");
    jar[pair.slice(0, eq)] = pair.slice(eq + 1);
  }
  return jar;
}

test("OIDC e2e: login → callback → authenticated page data fetch, logout", async () => {
  const iss = await startMockIssuer({ clientId: CLIENT, clientSecret: SECRET });
  const { app, dir, base } = await makeApp(oidcSecurity(iss)).catch(async (e) => {
    await iss.close();
    throw e;
  });
  try {
    iss.userClaims = { preferred_username: "ada", github_login: "ada-gh", groups: ["acme:ops"] };

    // Anonymous: data fetch 401 (Camunda problem body), page navigation redirected to login.
    const anon = await fetch(`${base}/app/api/whoami`);
    assert.equal(anon.status, 401);
    assert.equal((await anon.json()).title, "UNAUTHORIZED");
    const nav = await fetch(`${base}/`, { headers: { accept: "text/html" }, redirect: "manual" });
    assert.equal(nav.status, 302);
    assert.match(nav.headers.get("location") ?? "", /^\.\/app\/auth\/login/);

    // Login: 302 to the issuer with PKCE S256 + state + nonce, and a signed transaction cookie.
    const login = await fetch(`${base}/app/auth/login?returnTo=%2F`, { redirect: "manual" });
    assert.equal(login.status, 302);
    const authorizeUrl = login.headers.get("location") ?? "";
    const au = new URL(authorizeUrl);
    assert.equal(au.origin + au.pathname, `${iss.url}/authorize`);
    assert.equal(au.searchParams.get("code_challenge_method"), "S256");
    assert.equal(au.searchParams.get("client_id"), CLIENT);
    assert.equal(au.searchParams.get("redirect_uri"), `${base}/app/auth/callback`);
    const txJar = cookieJar(login);
    const txCookie = Object.entries(txJar).map(([k, v]) => `${k}=${v}`).join("; ");
    assert.ok(login.headers.getSetCookie()[0].includes("HttpOnly"));

    // The user approves at the IdP; the browser comes back to the callback.
    const code = iss.approve(authorizeUrl);
    const state = au.searchParams.get("state") ?? "";
    // A forged state is rejected.
    const forged = await fetch(`${base}/app/auth/callback?code=${code}&state=forged`, { headers: { cookie: txCookie }, redirect: "manual" });
    assert.equal(forged.status, 400);
    const cb = await fetch(`${base}/app/auth/callback?code=${code}&state=${state}`, { headers: { cookie: txCookie }, redirect: "manual" });
    assert.equal(cb.status, 302, await cb.clone().text());
    assert.equal(cb.headers.get("location"), "../../");
    const setCookies = cb.headers.getSetCookie();
    const sessionLine = setCookies.find((c) => c.startsWith(`${SESSION_COOKIE}=`)) ?? "";
    for (const attr of ["HttpOnly", "Secure", "SameSite=Lax", "Path=/"]) assert.ok(sessionLine.includes(attr), attr);
    const jar = cookieJar(cb);
    const cookie = `${SESSION_COOKIE}=${jar[SESSION_COOKIE]}; ${CSRF_COOKIE}=${jar[CSRF_COOKIE]}`;

    // Authenticated page + page data fetch.
    const page = await fetch(`${base}/`, { headers: { cookie, accept: "text/html" } });
    assert.equal(page.status, 200);
    assert.ok((await page.text()).includes(AUTH_SHELL_JS), "the shell carries the auth glue");
    const who = await fetch(`${base}/app/api/whoami`, { headers: { cookie } });
    assert.equal(who.status, 200);
    assert.deepEqual(await who.json(), { kind: "user", username: "ada", clientId: null, roles: ["operator"] });
    const me = await (await fetch(`${base}/app/auth/me`, { headers: { cookie } })).json();
    assert.equal(me.caller.login, "ada-gh");

    // Role-gated, state-changing op: CSRF enforced for the cookie session.
    const noCsrf = await fetch(`${base}/app/api/answer`, { method: "POST", headers: { cookie } });
    assert.equal(noCsrf.status, 403);
    const withCsrf = await fetch(`${base}/app/api/answer`, { method: "POST", headers: { cookie, [CSRF_HEADER]: jar[CSRF_COOKIE] } });
    assert.equal(withCsrf.status, 200);

    // Logout clears the session cookies and points at the issuer's end-session endpoint.
    const out = await fetch(`${base}/app/auth/logout`, { method: "POST", headers: { cookie, [CSRF_HEADER]: jar[CSRF_COOKIE] } });
    assert.equal(out.status, 200);
    assert.equal((await out.json()).redirect, `${iss.url}/logout`);
    assert.ok(out.headers.getSetCookie().some((c) => c.startsWith(`${SESSION_COOKIE}=;`) && c.includes("Max-Age=0")));
  } finally {
    await app.stop();
    await iss.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("OIDC e2e: bearer callers — user, client, role gate 401/403, bad token 401", async () => {
  const iss = await startMockIssuer({ clientId: CLIENT });
  const { app, dir, base } = await makeApp(oidcSecurity(iss)).catch(async (e) => {
    await iss.close();
    throw e;
  });
  try {
    const now = Math.floor(Date.now() / 1000);
    const tok = (c: Record<string, unknown>) => signJwt(iss.signer, { iss: iss.url, aud: API, sub: "s", exp: now + 60, ...c });
    const bearer = async (t: string) => ({ authorization: `Bearer ${t}` });
    const opsToken = await tok({ preferred_username: "ada", groups: ["acme:ops"] });
    const ops0 = () => ({ authorization: `Bearer ${opsToken}` });

    // Action handlers get the same verified caller.
    const act = await fetch(`${base}/app/actions/who`, { method: "POST", headers: await bearer(await tok({ preferred_username: "eve" })) });
    assert.equal((await act.json()).username, "eve");

    const client = await fetch(`${base}/app/api/whoami`, { headers: await bearer(await tok({ azp: "nwf-worker" })) });
    assert.deepEqual(await client.json(), { kind: "client", username: null, clientId: "nwf-worker", roles: [] });

    const dev = await bearer(await tok({ preferred_username: "bob", groups: ["acme:dev"] }));
    assert.equal((await fetch(`${base}/app/api/answer`, { method: "POST", headers: dev })).status, 403);
    assert.equal((await fetch(`${base}/app/api/answer`, { method: "POST" })).status, 401);
    // `security: [{}]` is an anonymous alternative, not a hook credential: login still required.
    assert.equal((await fetch(`${base}/app/api/openalt`)).status, 401);
    assert.equal((await fetch(`${base}/app/api/openalt`, { headers: ops0() })).status, 200);
    // The bare scheme is a presented-but-invalid credential: 401, never anonymous.
    for (const h of ["Bearer", "Bearer   ", "bearer"]) {
      assert.equal((await fetch(`${base}/app/api/whoami`, { headers: { authorization: h } })).status, 401, h);
    }
    const ops = await bearer(await tok({ preferred_username: "ada", groups: ["acme:ops"] }));
    const ok = await fetch(`${base}/app/api/answer`, { method: "POST", headers: ops });
    assert.equal(ok.status, 200);
    assert.equal((await ok.json()).username, "ada");

    const expired = await bearer(await tok({ preferred_username: "ada", exp: now - 3600 }));
    const bad = await fetch(`${base}/app/api/whoami`, { headers: expired });
    assert.equal(bad.status, 401);
    assert.equal(bad.headers.get("content-type"), "application/problem+json");

    // Liveness and the app's trigger routes (own hook auth) stay reachable behind the pages
    // root catch-all — the gate must not shadow routes registered after it.
    assert.equal((await fetch(`${base}/healthz`)).status, 200);
    const hook = await fetch(`${base}/hooks/ping`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
    assert.equal(hook.status, 200, await hook.text());
  } finally {
    await app.stop();
    await iss.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("disabled mode (no issuer): behaviour unchanged — anonymous caller, nothing gated", async () => {
  const { app, dir, base } = await makeApp(undefined);
  try {
    const who = await fetch(`${base}/app/api/whoami`);
    assert.equal(who.status, 200);
    assert.deepEqual(await who.json(), { kind: "anonymous", username: null, clientId: null, roles: [] });
    // A role-gated op is allowed when auth is disabled (zero-config).
    assert.equal((await fetch(`${base}/app/api/answer`, { method: "POST" })).status, 200);
    // No auth routes, no auth glue in the shell.
    assert.equal((await fetch(`${base}/app/auth/me`)).status, 404);
    const page = await (await fetch(`${base}/`, { headers: { accept: "text/html" } })).text();
    assert.ok(!page.includes(AUTH_SHELL_JS));
    assert.equal(app.inspect().auth, undefined);
  } finally {
    await app.stop();
    await rm(dir, { recursive: true, force: true });
  }
});

/** Drive login → callback for `claims`, optionally behind a proxy prefix; returns the callback. */
async function signIn(base: string, iss: MockIssuer, headers: Record<string, string> = {}): Promise<{ login: Response; cb: Response }> {
  const login = await fetch(`${base}/app/auth/login?returnTo=%2F`, { redirect: "manual", headers });
  const authorizeUrl = login.headers.get("location") ?? "";
  const state = new URL(authorizeUrl).searchParams.get("state") ?? "";
  const tx = Object.entries(cookieJar(login)).map(([k, v]) => `${k}=${v}`).join("; ");
  const code = iss.approve(authorizeUrl);
  const cb = await fetch(`${base}/app/auth/callback?code=${code}&state=${state}`, { headers: { ...headers, cookie: tx }, redirect: "manual" });
  return { login, cb };
}

test("OIDC e2e (nano-ide#777): HTML responses carry the default framing policy; a framed login breaks out", async () => {
  const iss = await startMockIssuer({ clientId: CLIENT, clientSecret: SECRET });
  const { app, dir, base } = await makeApp(oidcSecurity(iss)).catch(async (e) => {
    await iss.close();
    throw e;
  });
  try {
    const { cb } = await signIn(base, iss);
    const jar = cookieJar(cb);
    const cookie = `${SESSION_COOKIE}=${jar[SESSION_COOKIE]}`;
    // Pages shell and Swagger UI: same-origin framing only (the console proxies apps same-origin).
    for (const path of ["/", "/app/api-docs"]) {
      const res = await fetch(`${base}${path}`, { headers: { cookie, accept: "text/html" } });
      assert.equal(res.status, 200, path);
      assert.match(res.headers.get("content-type") ?? "", /^text\/html/, path);
      assert.equal(res.headers.get("content-security-policy"), "frame-ancestors 'self'", path);
      assert.equal(res.headers.get("x-frame-options"), "SAMEORIGIN", path);
    }
    // JSON is not a framing target: untouched.
    const json = await fetch(`${base}/app/api/whoami`, { headers: { cookie } });
    assert.equal(json.headers.get("content-security-policy"), null);

    // Anonymous framed navigation: a break-out page, not the issuer redirect. It must RENDER inside
    // the frame (that is its job), so it owns a permissive framing policy the app-wide one honours.
    const framed = await fetch(`${base}/`, { headers: { accept: "text/html", "sec-fetch-dest": "iframe" }, redirect: "manual" });
    assert.equal(framed.status, 200);
    assert.equal(framed.headers.get("location"), null);
    assert.equal(framed.headers.get("content-security-policy"), "frame-ancestors *");
    assert.equal(framed.headers.get("x-frame-options"), null);
    assert.match(await framed.text(), /window\.top\.location\.href/);
    const framedLogin = await fetch(`${base}/app/auth/login?returnTo=%2F`, { headers: { "sec-fetch-dest": "iframe" }, redirect: "manual" });
    assert.equal(framedLogin.status, 200);
    assert.deepEqual(framedLogin.headers.getSetCookie(), []);
    assert.match(await framedLogin.text(), /target="_top"/);
  } finally {
    await app.stop();
    await iss.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("framing policy: the console origin and an override are honoured; zero-config apps are unchanged", async () => {
  const saved = { a: process.env.URBAN_FRAME_ANCESTORS, c: process.env.URBAN_CONSOLE_ORIGIN };
  const iss = await startMockIssuer({ clientId: CLIENT, clientSecret: SECRET });
  try {
    const plain = await makeApp(undefined);
    try {
      const page = await fetch(`${plain.base}/`, { headers: { accept: "text/html" } });
      assert.equal(page.headers.get("content-security-policy"), null, "no policy without auth or config");
    } finally {
      await plain.app.stop();
      await rm(plain.dir, { recursive: true, force: true });
    }
    process.env.URBAN_CONSOLE_ORIGIN = "https://console.example.com";
    const withConsole = await makeApp(oidcSecurity(iss));
    try {
      const { cb } = await signIn(withConsole.base, iss);
      const cookie = `${SESSION_COOKIE}=${cookieJar(cb)[SESSION_COOKIE]}`;
      const res = await fetch(`${withConsole.base}/`, { headers: { cookie, accept: "text/html" } });
      assert.equal(res.headers.get("content-security-policy"), "frame-ancestors 'self' https://console.example.com");
      assert.equal(res.headers.get("x-frame-options"), null);
    } finally {
      await withConsole.app.stop();
      await rm(withConsole.dir, { recursive: true, force: true });
    }
    process.env.URBAN_FRAME_ANCESTORS = "'none'";
    const denied = await makeApp(oidcSecurity(iss));
    try {
      const { cb } = await signIn(denied.base, iss);
      const cookie = `${SESSION_COOKIE}=${cookieJar(cb)[SESSION_COOKIE]}`;
      const res = await fetch(`${denied.base}/`, { headers: { cookie, accept: "text/html" } });
      assert.equal(res.headers.get("content-security-policy"), "frame-ancestors 'none'");
      assert.equal(res.headers.get("x-frame-options"), "DENY");
    } finally {
      await denied.app.stop();
      await rm(denied.dir, { recursive: true, force: true });
    }
  } finally {
    for (const [k, v] of [["URBAN_FRAME_ANCESTORS", saved.a], ["URBAN_CONSOLE_ORIGIN", saved.c]] as const) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    await iss.close();
  }
});

test("OIDC e2e: cookies are scoped to the app's proxy mount (X-Forwarded-Prefix)", async () => {
  const iss = await startMockIssuer({ clientId: CLIENT, clientSecret: SECRET });
  const { app, dir, base } = await makeApp(oidcSecurity(iss)).catch(async (e) => {
    await iss.close();
    throw e;
  });
  try {
    iss.userClaims = { preferred_username: "ada", groups: ["acme:ops"] };
    const prefix = { "x-forwarded-prefix": "/console/app-view/Workforce" };
    const { login, cb } = await signIn(base, iss, prefix);
    assert.equal(cb.status, 302, await cb.clone().text());
    for (const line of [...login.headers.getSetCookie(), ...cb.headers.getSetCookie()]) {
      assert.ok(line.includes("Path=/console/app-view/Workforce;"), line);
    }
    const jar = cookieJar(cb);
    const cookie = `${SESSION_COOKIE}=${jar[SESSION_COOKIE]}; ${CSRF_COOKIE}=${jar[CSRF_COOKIE]}`;
    const out = await fetch(`${base}/app/auth/logout`, { method: "POST", headers: { ...prefix, cookie, [CSRF_HEADER]: jar[CSRF_COOKIE] } });
    for (const line of out.headers.getSetCookie()) assert.ok(line.includes("Path=/console/app-view/Workforce;"), line);
    // A hostile prefix (attribute injection) is refused outright: it would shape both the cookie
    // and the derived callback URL, so login fails closed and sets no cookie.
    const evil = await fetch(`${base}/app/auth/login`, { redirect: "manual", headers: { "x-forwarded-prefix": "/x; Domain=evil.example" } });
    assert.equal(evil.status, 400);
    assert.deepEqual(evil.headers.getSetCookie(), []);
    // On logout (no callback URL involved) it still falls back to Path=/, never injected.
    const evilOut = await fetch(`${base}/app/auth/logout`, { method: "POST", headers: { "x-forwarded-prefix": "/x; Domain=evil.example" } });
    for (const line of evilOut.headers.getSetCookie()) {
      assert.ok(line.includes("Path=/;") && !line.includes("evil.example"), line);
    }
  } finally {
    await app.stop();
    await iss.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("OIDC e2e: an identity too large for a session cookie fails loudly, never truncated", async () => {
  const iss = await startMockIssuer({ clientId: CLIENT, clientSecret: SECRET });
  const { app, dir, base } = await makeApp(oidcSecurity(iss)).catch(async (e) => {
    await iss.close();
    throw e;
  });
  try {
    iss.userClaims = { preferred_username: "ada", groups: Array.from({ length: 400 }, (_, i) => `acme:team-${i}`) };
    const { cb } = await signIn(base, iss);
    assert.equal(cb.status, 400);
    assert.match((await cb.json()).detail, /too large/);
    assert.ok(!cb.headers.getSetCookie().some((c) => c.startsWith(`${SESSION_COOKIE}=`)));
  } finally {
    await app.stop();
    await iss.close();
    await rm(dir, { recursive: true, force: true });
  }
});

/** Parse an MCP Streamable-HTTP response (JSON, or a single SSE `data:` event). */
async function mcpBody(res: Response): Promise<Record<string, unknown>> {
  const text = await res.text();
  const data = text.trimStart().startsWith("{") ? text : (text.split("\n").find((l) => l.startsWith("data:")) ?? "data:{}").slice(5);
  return JSON.parse(data);
}

test("OIDC e2e: MCP refuses a missing/invalid token and sees the SAME caller as the REST path", async () => {
  const iss = await startMockIssuer({ clientId: CLIENT });
  const { app, dir, base } = await makeApp(oidcSecurity(iss)).catch(async (e) => {
    await iss.close();
    throw e;
  });
  try {
    const now = Math.floor(Date.now() / 1000);
    const good = await signJwt(iss.signer, { iss: iss.url, aud: API, sub: "s", exp: now + 60, preferred_username: "ada", groups: ["acme:ops"] });
    const mcp = (body: unknown, headers: Record<string, string> = {}) =>
      fetch(`${base}/app/mcp`, {
        method: "POST",
        headers: { "content-type": "application/json", accept: "application/json, text/event-stream", ...headers },
        body: JSON.stringify(body),
      });
    const init = { jsonrpc: "2.0", id: 0, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "1" } } };

    // No credential, a bad one, the bare scheme, or a forged session cookie: refused before MCP runs.
    const expired = await signJwt(iss.signer, { iss: iss.url, aud: API, sub: "s", exp: now - 3600 });
    const wrongAud = await signJwt(iss.signer, { iss: iss.url, aud: "other", sub: "s", exp: now + 60 });
    for (const [name, h] of [
      ["none", {}],
      ["garbage", { authorization: "Bearer not-a-jwt" }],
      ["bare scheme", { authorization: "Bearer" }],
      ["expired", { authorization: `Bearer ${expired}` }],
      ["wrong aud", { authorization: `Bearer ${wrongAud}` }],
      ["forged session", { cookie: `${SESSION_COOKIE}=eyJ4IjoxfQ.AAAA` }],
    ] as const) {
      const res = await mcp(init, h);
      assert.equal(res.status, 401, name);
      assert.equal(res.headers.get("mcp-session-id"), null, `${name}: no MCP session minted`);
    }

    // A valid token: the tool call's operation sees exactly the caller the REST route sees.
    const auth = { authorization: `Bearer ${good}` };
    const ini = await mcp(init, auth);
    assert.equal(ini.status, 200, await ini.clone().text());
    const sid = ini.headers.get("mcp-session-id") ?? "";
    assert.ok(sid);
    const session = { ...auth, "mcp-session-id": sid, "mcp-protocol-version": "2025-06-18" };
    await mcp({ jsonrpc: "2.0", method: "notifications/initialized" }, session);
    const call = await mcpBody(await mcp({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "whoami", arguments: {} } }, session));
    const result = call.result;
    assert.ok(result && typeof result === "object" && "content" in result && Array.isArray(result.content), JSON.stringify(call));
    const viaMcp = JSON.parse(result.content[0].text);
    const viaRest = await (await fetch(`${base}/app/api/whoami`, { headers: auth })).json();
    assert.deepEqual(viaMcp, viaRest);
    assert.deepEqual(viaMcp, { kind: "user", username: "ada", clientId: null, roles: ["operator"] });

    // The session id alone is not a credential: dropping the token mid-session is refused.
    const { authorization: _drop, ...noAuth } = session;
    const hijack = await mcp({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "whoami", arguments: {} } }, noAuth);
    assert.equal(hijack.status, 401);
  } finally {
    await app.stop();
    await iss.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("OIDC e2e: an ID token with a missing, empty, or non-string sub gets no session", async () => {
  const iss = await startMockIssuer({ clientId: CLIENT, clientSecret: SECRET });
  const { app, dir, base } = await makeApp(oidcSecurity(iss)).catch(async (e) => {
    await iss.close();
    throw e;
  });
  try {
    for (const sub of [undefined, "", "  ", 42, null]) {
      iss.userClaims = { preferred_username: "ada", sub };
      const { cb } = await signIn(base, iss);
      assert.equal(cb.status, 401, String(sub));
      assert.match(cb.headers.get("www-authenticate") ?? "", /^Bearer /);
      assert.ok(!cb.headers.getSetCookie().some((c) => c.startsWith(`${SESSION_COOKIE}=`)), String(sub));
    }
  } finally {
    await app.stop();
    await iss.close();
    await rm(dir, { recursive: true, force: true });
  }
});

// Issue #776: bearer tokens need their own API audience. An ID token issued to the app's own
// client (for example one leaked from a browser login) must never authenticate as a bearer
// credential, whatever the audience configuration — and browser login keeps working in every case.
for (const [name, audience, bearerEnabled] of [
  ["missing audience", null, false],
  ["audience equal to the client id", [CLIENT], false],
  ["mixed list (API audience + client id)", [API, CLIENT], false],
  ["separate API audience", [API], true],
] as const) {
  test(`OIDC e2e (#776): ${name} — ID token refused as bearer, API token ${bearerEnabled ? "accepted" : "refused (bearer disabled)"}, browser login works`, async () => {
    const iss = await startMockIssuer({ clientId: CLIENT, clientSecret: SECRET });
    const logs: { level: string; msg: string }[] = [];
    const { app, dir, base } = await makeApp(oidcSecurity(iss, audience ? [...audience] : null), (level, msg) => logs.push({ level, msg })).catch(async (e) => {
      await iss.close();
      throw e;
    });
    try {
      const now = Math.floor(Date.now() / 1000);
      const claims = { iss: iss.url, sub: "s", exp: now + 60, preferred_username: "ada", groups: ["acme:ops"] };
      // What the issuer hands the browser login: aud = the app's client id, with a nonce.
      const idToken = await signJwt(iss.signer, { ...claims, aud: CLIENT, nonce: "n-1" });
      const apiToken = await signJwt(iss.signer, { ...claims, aud: API });
      const asBearer = (t: string) => fetch(`${base}/app/api/whoami`, { headers: { authorization: `Bearer ${t}` } });

      const leaked = await asBearer(idToken);
      assert.equal(leaked.status, 401, "an ID token issued to the app's own client is not a bearer credential");
      assert.equal((await asBearer(apiToken)).status, bearerEnabled ? 200 : 401);

      const warned = logs.some((l) => l.level === "warn" && l.msg.includes("bearer access is disabled") && l.msg.includes("URBAN_OIDC_AUDIENCE"));
      assert.equal(warned, !bearerEnabled, "a disabled bearer path names the setting to fix at startup");

      // Browser login still validates its ID token against the client id and yields a session.
      iss.userClaims = { preferred_username: "ada", groups: ["acme:ops"] };
      const { cb } = await signIn(base, iss);
      assert.equal(cb.status, 302, await cb.clone().text());
      const jar = cookieJar(cb);
      const who = await fetch(`${base}/app/api/whoami`, { headers: { cookie: `${SESSION_COOKIE}=${jar[SESSION_COOKIE]}` } });
      assert.equal(who.status, 200);
      assert.deepEqual(await who.json(), { kind: "user", username: "ada", clientId: null, roles: ["operator"] });
    } finally {
      await app.stop();
      await iss.close();
      await rm(dir, { recursive: true, force: true });
    }
  });
}
