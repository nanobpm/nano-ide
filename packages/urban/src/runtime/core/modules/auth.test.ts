import { test } from "node:test";
import assert from "node:assert/strict";
import type { HttpRequest } from "../host.ts";
import type { AppManifest } from "../manifest.ts";
import {
  ANONYMOUS_CALLER,
  AUTH_ENV,
  CSRF_HEADER,
  OidcClient,
  SESSION_COOKIE,
  createAuth,
  callerHasRole,
  readOidcConfig,
  relativeToRoot,
  safeReturnTo,
  safeCookiePath,
  CSRF_FETCH_JS,
  signValue,
  verifySignedValue,
  type OidcConfig,
} from "./auth.ts";
import { AUTH_SHELL_JS } from "./pages.ts";
import { makeRsaKey, signJwt, startMockIssuer, type MockIssuer } from "../../oidc-mock-issuer.test-utils.ts";

const CLIENT = "urban-app";

function req(method: string, path: string, headers: Record<string, string> = {}, query = ""): HttpRequest {
  return { method, path, query: new URLSearchParams(query), headers: new Headers(headers), text: async () => "" };
}

function config(issuer: string, over: Partial<OidcConfig> = {}): OidcConfig {
  return {
    issuer,
    clientId: CLIENT,
    audience: [CLIENT],
    scopes: ["openid"],
    claims: { username: "preferred_username", groups: "groups", login: "github_login" },
    groupRoles: { "acme:ops": ["operator"] },
    requireLogin: true,
    sessionSecret: "test-session-secret",
    sessionSecretEphemeral: false,
    sessionTtlSeconds: 3600,
    ...over,
  };
}

async function withIssuer(fn: (iss: MockIssuer) => Promise<void>): Promise<void> {
  const iss = await startMockIssuer({ clientId: CLIENT });
  try {
    await fn(iss);
  } finally {
    await iss.close();
  }
}

function claims(iss: MockIssuer, over: Record<string, unknown> = {}): Record<string, unknown> {
  const now = Math.floor(Date.now() / 1000);
  return { iss: iss.url, aud: CLIENT, sub: "u1", exp: now + 300, preferred_username: "ada", ...over };
}

// ——— JWT validation

test("JWT: a valid token verifies and returns its claims", async () => {
  await withIssuer(async (iss) => {
    const c = new OidcClient({ issuer: iss.url, audience: [CLIENT] });
    const out = await c.verify(await signJwt(iss.signer, claims(iss)));
    assert.equal(out.preferred_username, "ada");
  });
});

test("JWT: bad signature / issuer / audience / expiry / alg are rejected", async () => {
  await withIssuer(async (iss) => {
    const c = new OidcClient({ issuer: iss.url, audience: [CLIENT] });
    const stranger = await makeRsaKey("k1"); // same kid, different key → signature fails
    const cases: [string, Promise<string>, RegExp][] = [
      ["bad signature", signJwt(stranger, claims(iss)), /signature/],
      ["wrong iss", signJwt(iss.signer, claims(iss, { iss: "https://evil.example" })), /issuer/],
      ["wrong aud", signJwt(iss.signer, claims(iss, { aud: "other-app" })), /audience/],
      ["expired", signJwt(iss.signer, claims(iss, { exp: Math.floor(Date.now() / 1000) - 3600 })), /expired/],
      ["no exp", signJwt(iss.signer, claims(iss, { exp: undefined })), /exp/],
      ["alg none", signJwt(iss.signer, claims(iss), { alg: "none" }), /unsupported/],
      ["alg HS256", signJwt(iss.signer, claims(iss), { alg: "HS256" }), /unsupported/],
      ["unknown kid", signJwt(iss.signer, claims(iss), { kid: "nope" }), /signing key/],
    ];
    for (const [name, token, re] of cases) {
      await assert.rejects(c.verify(await token), re, name);
    }
    await assert.rejects(c.verify("not.a"), /malformed/);
  });
});

test("JWT: JWKS is cached, and an unknown kid after rotation triggers one refetch", async () => {
  await withIssuer(async (iss) => {
    let now = Date.now();
    const c = new OidcClient({ issuer: iss.url, audience: [CLIENT], now: () => now, jwksRefreshCooldownMs: 1000 });
    await c.verify(await signJwt(iss.signer, claims(iss)));
    await c.verify(await signJwt(iss.signer, claims(iss)));
    assert.equal(iss.jwksFetches, 1, "the key set is cached");

    const rotated = await makeRsaKey("k2");
    iss.keys = [rotated];
    // Inside the cooldown an unknown kid does NOT hammer the issuer.
    await assert.rejects(c.verify(await signJwt(rotated, claims(iss))), /signing key/);
    assert.equal(iss.jwksFetches, 1);
    now += 1500;
    const out = await c.verify(await signJwt(rotated, claims(iss)));
    assert.equal(out.sub, "u1");
    assert.equal(iss.jwksFetches, 2, "rotation refetched once");
    // The retired key no longer verifies.
    await assert.rejects(c.verify(await signJwt(iss.signer, claims(iss))), /signing key/);
  });
});

// ——— signed cookie values

test("signed values: round-trip, tamper and expiry are rejected", async () => {
  const now = Date.now();
  const v = await signValue("k", { a: 1, exp: Math.floor(now / 1000) + 60 });
  assert.equal((await verifySignedValue("k", v, now))?.a, 1);
  assert.equal(await verifySignedValue("other", v, now), undefined, "wrong key");
  const [body, sig] = v.split(".");
  const forged = `${Buffer.from(JSON.stringify({ a: 2, exp: 9e9 })).toString("base64url")}.${sig}`;
  assert.equal(await verifySignedValue("k", forged, now), undefined, "tampered body");
  assert.equal(await verifySignedValue("k", `${body}.`, now), undefined, "no sig");
  assert.equal(await verifySignedValue("k", v, now + 120_000), undefined, "expired");
});

// ——— caller resolution

test("caller: bearer user token → user caller with groups mapped to roles", async () => {
  await withIssuer(async (iss) => {
    const auth = createAuth(config(iss.url));
    const token = await signJwt(iss.signer, claims(iss, { groups: ["acme:ops"], github_login: "ada-gh" }));
    const r = await auth.resolve(req("GET", "/x", { authorization: `Bearer ${token}` }));
    assert.equal(r.via, "bearer");
    assert.equal(r.caller.kind, "user");
    assert.equal(r.caller.username, "ada");
    assert.equal(r.caller.login, "ada-gh");
    assert.deepEqual(r.caller.groups, ["acme:ops"]);
    assert.deepEqual(r.caller.roles, ["operator"]);
  });
});

test("caller: a client-credentials token (no username claim) → client caller", async () => {
  await withIssuer(async (iss) => {
    const auth = createAuth(config(iss.url));
    const token = await signJwt(iss.signer, claims(iss, { preferred_username: undefined, sub: "svc", azp: "worker-1" }));
    const r = await auth.resolve(req("GET", "/x", { authorization: `Bearer ${token}` }));
    assert.equal(r.caller.kind, "client");
    assert.equal(r.caller.clientId, "worker-1");
    assert.equal(r.caller.username, undefined);
  });
});

test("caller: a valid session cookie → user caller; a forged one → anonymous", async () => {
  const auth = createAuth(config("https://issuer.invalid"));
  const exp = Math.floor(Date.now() / 1000) + 60;
  const good = await signValue("test-session-secret", { claims: { preferred_username: "bob", groups: ["acme:ops"] }, csrf: "c1", exp });
  const r = await auth.resolve(req("GET", "/x", { cookie: `other=1; ${SESSION_COOKIE}=${good}` }));
  assert.equal(r.via, "session");
  assert.equal(r.caller.username, "bob");
  assert.deepEqual(r.caller.roles, ["operator"]);
  const forged = await signValue("attacker", { claims: { preferred_username: "root" }, csrf: "c1", exp });
  const f = await auth.resolve(req("GET", "/x", { cookie: `${SESSION_COOKIE}=${forged}` }));
  assert.equal(f.caller, ANONYMOUS_CALLER);
});

test("caller: an invalid bearer is a 401, never a silent anonymous fallback", async () => {
  await withIssuer(async (iss) => {
    const auth = createAuth(config(iss.url, { requireLogin: false }));
    const token = await signJwt(iss.signer, claims(iss, { aud: "nope" }));
    const d = await auth.authorize(req("GET", "/x", { authorization: `Bearer ${token}` }));
    assert.equal(d.ok, false);
    if (!d.ok) {
      assert.equal(d.response.status, 401);
      assert.equal(d.response.headers?.["content-type"], "application/problem+json");
      const body = JSON.parse(d.response.body ?? "{}");
      assert.equal(body.title, "UNAUTHORIZED");
      assert.equal(body.status, 401);
    }
  });
});

// ——— gate: login, roles, CSRF

test("gate: 401 when unauthenticated, 403 when lacking the role, ok with it", async () => {
  await withIssuer(async (iss) => {
    const auth = createAuth(config(iss.url, { requireLogin: false }));
    const anon = await auth.authorize(req("GET", "/app/api/x"), { requiredRoles: ["operator"] });
    assert.equal(anon.ok ? 200 : anon.response.status, 401);
    const plain = await signJwt(iss.signer, claims(iss, { groups: ["acme:dev"] }));
    const lacking = await auth.authorize(req("GET", "/app/api/x", { authorization: `Bearer ${plain}` }), { requiredRoles: ["operator"] });
    assert.equal(lacking.ok ? 200 : lacking.response.status, 403);
    if (!lacking.ok) assert.equal(JSON.parse(lacking.response.body ?? "{}").title, "FORBIDDEN");
    const ops = await signJwt(iss.signer, claims(iss, { groups: ["acme:ops"] }));
    const ok = await auth.authorize(req("GET", "/app/api/x", { authorization: `Bearer ${ops}` }), { requiredRoles: ["operator"] });
    assert.equal(ok.ok, true);
    // A role gate may also name a group directly.
    const byGroup = await auth.authorize(req("GET", "/app/api/x", { authorization: `Bearer ${plain}` }), { requiredRoles: ["acme:dev"] });
    assert.equal(byGroup.ok, true);
    // No role gate and requireLogin off → anonymous is allowed.
    assert.equal((await auth.authorize(req("GET", "/app/api/x"))).ok, true);
  });
});

test("gate: requireLogin redirects an HTML navigation to login (proxy-safe relative URL)", async () => {
  const auth = createAuth(config("https://issuer.invalid"));
  const d = await auth.authorize(req("GET", "/app/pages/home", { accept: "text/html" }));
  assert.equal(d.ok, false);
  if (!d.ok) {
    assert.equal(d.response.status, 302);
    assert.equal(d.response.headers?.location, "../../app/auth/login?returnTo=%2Fapp%2Fpages%2Fhome");
  }
  const api = await auth.authorize(req("GET", "/app/data"));
  assert.equal(api.ok ? 200 : api.response.status, 401);
});

test("gate: cookie-authenticated state changes need the CSRF header; bearer ones don't", async () => {
  await withIssuer(async (iss) => {
    const auth = createAuth(config(iss.url));
    const exp = Math.floor(Date.now() / 1000) + 60;
    const s = await signValue("test-session-secret", { claims: { preferred_username: "bob" }, csrf: "tok", exp });
    const cookie = `${SESSION_COOKIE}=${s}`;
    assert.equal((await auth.authorize(req("GET", "/x", { cookie }))).ok, true, "safe method needs no token");
    const missing = await auth.authorize(req("POST", "/x", { cookie }));
    assert.equal(missing.ok ? 200 : missing.response.status, 403);
    const wrong = await auth.authorize(req("POST", "/x", { cookie, [CSRF_HEADER]: "nope" }));
    assert.equal(wrong.ok ? 200 : wrong.response.status, 403);
    assert.equal((await auth.authorize(req("POST", "/x", { cookie, [CSRF_HEADER]: "tok" }))).ok, true);
    const bearer = await signJwt(iss.signer, claims(iss));
    assert.equal((await auth.authorize(req("POST", "/x", { authorization: `Bearer ${bearer}` }))).ok, true);
  });
});

test("callerHasRole: empty requirement passes; matches roles or groups", () => {
  assert.equal(callerHasRole(ANONYMOUS_CALLER, []), true);
  assert.equal(callerHasRole(ANONYMOUS_CALLER, ["x"]), false);
});

// ——— config / disabled mode

const base: AppManifest = { schemaVersion: 1, id: "a", name: "A" };

test("config: zero-config (no issuer, no oidc mode) → disabled", () => {
  assert.equal(readOidcConfig(base, () => undefined), undefined);
  assert.equal(readOidcConfig({ ...base, security: { mode: "local" } }, () => undefined), undefined);
});

test("config: declared oidc without issuer/client id fails closed", () => {
  assert.throws(() => readOidcConfig({ ...base, security: { mode: "oidc" } }, () => undefined), /incomplete/);
  assert.throws(() => readOidcConfig(base, (n) => (n === AUTH_ENV.issuer ? "https://i" : undefined)), /incomplete/);
});

test("config: manifest provider + env overlay, secret env template resolved", () => {
  // JSON.parse: the provider carries ADR 0069 keys (`issuer`) the schema type doesn't name yet.
  const m: AppManifest = JSON.parse(
    JSON.stringify({
      ...base,
      security: {
        mode: "oidc",
        providers: [{ id: "dex", type: "oidc", issuer: "https://dex/", clientId: "m-client", clientSecret: "${DEX_SECRET}" }],
      },
    }),
  );
  const env: Record<string, string> = { DEX_SECRET: "s3", [AUTH_ENV.clientId]: "env-client", [AUTH_ENV.sessionSecret]: "k" };
  const c = readOidcConfig(m, (n) => env[n]);
  assert.ok(c);
  assert.equal(c.issuer, "https://dex");
  assert.equal(c.clientId, "env-client", "env overrides the manifest");
  assert.equal(c.clientSecret, "s3");
  assert.deepEqual(c.audience, ["env-client"]);
  assert.equal(c.requireLogin, true);
  assert.equal(c.sessionSecretEphemeral, false);
});

test("redirect helpers: relative-to-root and returnTo hardening", () => {
  assert.equal(relativeToRoot("/", "/app/auth/login"), "./app/auth/login");
  assert.equal(relativeToRoot("/app/auth/callback", "/"), "../../");
  assert.equal(relativeToRoot("/app/auth/callback", "/app/pages/x"), "../../app/pages/x");
  assert.equal(safeReturnTo("/app/x"), "/app/x");
  assert.equal(safeReturnTo("/app/x?q=../y"), "/app/x?q=../y", "dots in the query are not path segments");
  assert.equal(safeReturnTo("/app/..x/y"), "/app/..x/y");
  for (const bad of [
    "//evil.example",
    "https://evil.example",
    "/\\evil",
    "x",
    "/a\r\nSet-Cookie: x",
    "/../Other/",
    "/..",
    "/a/./b",
    "/%2e%2e/Other/",
    "/%2E%2e/Other",
    "/.%2e/Other",
    "/%2e/x",
  ]) {
    assert.equal(safeReturnTo(bad), undefined, bad);
  }
});

test("JWT: a FAILED JWKS fetch also starts the cooldown (no issuer hammering)", async () => {
  let now = 1_000_000;
  let jwksCalls = 0;
  const issuer = "https://issuer.example";
  const fetchFn = async (url: string): Promise<Response> => {
    if (url.endsWith("/.well-known/openid-configuration")) {
      return Response.json({ issuer, authorization_endpoint: `${issuer}/a`, token_endpoint: `${issuer}/t`, jwks_uri: `${issuer}/jwks` });
    }
    jwksCalls++;
    return new Response("down", { status: 503 });
  };
  const c = new OidcClient({ issuer, audience: [CLIENT], fetch: fetchFn, now: () => now, jwksRefreshCooldownMs: 1000 });
  const key = await makeRsaKey("k1");
  const token = await signJwt(key, { iss: issuer, aud: CLIENT, exp: Math.floor(now / 1000) + 60 });
  await assert.rejects(c.verify(token), /JWKS fetch failed/);
  for (let i = 0; i < 5; i++) await assert.rejects(c.verify(token), /JWKS unavailable/);
  assert.equal(jwksCalls, 1, "failures inside the cooldown do not refetch");
  now += 1500;
  await assert.rejects(c.verify(token), /JWKS fetch failed/);
  assert.equal(jwksCalls, 2, "retried once after the cooldown");
});

test("caller: an empty bearer credential is a 401, never anonymous", async () => {
  await withIssuer(async (iss) => {
    const auth = createAuth(config(iss.url, { requireLogin: false }));
    for (const h of ["Bearer", "Bearer ", "bearer   ", " Bearer"]) {
      const d = await auth.authorize(req("GET", "/x", { authorization: h }));
      assert.equal(d.ok, false, JSON.stringify(h));
      if (!d.ok) assert.equal(d.response.status, 401);
    }
  });
});

test("config: cookie path from env/manifest is validated; safeCookiePath rejects injection", () => {
  const m = { schemaVersion: 1, id: "a", name: "a", security: { mode: "oidc", providers: [{ type: "oidc", issuer: "https://i", clientId: "c", cookiePath: "/console/app-view/A/" }] } };
  const manifest: AppManifest = JSON.parse(JSON.stringify(m));
  assert.equal(readOidcConfig(manifest, () => undefined)?.cookiePath, "/console/app-view/A");
  assert.equal(readOidcConfig(manifest, (k) => (k === AUTH_ENV.cookiePath ? "/B" : undefined))?.cookiePath, "/B");
  assert.throws(() => readOidcConfig(manifest, (k) => (k === AUTH_ENV.cookiePath ? "/x; Domain=evil" : undefined)), /cookie path/);
  assert.equal(safeCookiePath("/"), "/");
  for (const bad of ["x", "/a;b", "/a b", "/../x", "/%2e%2e/x", "/a\r\n"]) assert.equal(safeCookiePath(bad), undefined, bad);
});

test("CSRF client: one shared snippet, inlined in every built-in HTML client", () => {
  assert.ok(CSRF_FETCH_JS.includes(CSRF_HEADER));
  assert.ok(AUTH_SHELL_JS.startsWith(CSRF_FETCH_JS), "the pages shell reuses the shared CSRF client");
});
