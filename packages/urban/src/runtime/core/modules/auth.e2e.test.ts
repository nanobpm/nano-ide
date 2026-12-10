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

async function makeApp(security: Record<string, unknown> | undefined): Promise<{ app: UrbanApp; dir: string; base: string }> {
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
  const host = createNodeHost({ cwd: dir, log: () => {} });
  const app = await createUrbanApp({ host, engine, root: ".", port: 0 });
  await app.start();
  return { app, dir, base: `http://127.0.0.1:${app.httpPort}` };
}

function oidcSecurity(iss: MockIssuer): Record<string, unknown> {
  return {
    mode: "oidc",
    providers: [
      {
        id: "dex",
        type: "oidc",
        issuer: iss.url,
        clientId: CLIENT,
        clientSecret: SECRET,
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
    const tok = (c: Record<string, unknown>) => signJwt(iss.signer, { iss: iss.url, aud: CLIENT, sub: "s", exp: now + 60, ...c });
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
    // A hostile prefix (attribute injection) falls back to Path=/.
    const evil = await fetch(`${base}/app/auth/login`, { redirect: "manual", headers: { "x-forwarded-prefix": "/x; Domain=evil.example" } });
    assert.ok(evil.headers.getSetCookie()[0].includes("Path=/;"));
    assert.ok(!evil.headers.getSetCookie()[0].includes("evil.example"));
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
