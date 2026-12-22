import { test } from "node:test";
import assert from "node:assert/strict";
import type { HttpRequest } from "../host.ts";
import type { AppManifest } from "../manifest.ts";
import {
  ANONYMOUS_CALLER,
  AUTH_ENV,
  bearerPolicy,
  CSRF_HEADER,
  OidcClient,
  SESSION_COOKIE,
  createAuth,
  callerHasRole,
  readOidcConfig,
  relativeToRoot,
  isFramedNavigation,
  frameBreakoutPage,
  safeReturnTo,
  safeCookiePath,
  CSRF_FETCH_JS,
  signValue,
  verifySignedValue,
  type OidcConfig,
  withFetchDeadline,
  groupsFromClaim,
  claimAt,
  projectClaim,
} from "./auth.ts";
import { AUTH_SHELL_JS } from "./pages.ts";
import { makeRsaKey, signJwt, startMockIssuer, type MockIssuer, type SigningKey } from "../../oidc-mock-issuer.test-utils.ts";

const CLIENT = "urban-app";
/** The app's API audience (issue #776): bearer tokens carry it, ID tokens carry CLIENT. */
const API = "urban-api";

function req(method: string, path: string, headers: Record<string, string> = {}, query = ""): HttpRequest {
  return { method, path, query: new URLSearchParams(query), headers: new Headers(headers), text: async () => "" };
}

function config(issuer: string, over: Partial<OidcConfig> = {}): OidcConfig {
  return {
    issuer,
    clientId: CLIENT,
    audience: [API],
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
  return { iss: iss.url, aud: API, sub: "u1", exp: now + 300, preferred_username: "ada", ...over };
}

// ——— JWT validation

test("JWT: a valid token verifies and returns its claims", async () => {
  await withIssuer(async (iss) => {
    const c = new OidcClient({ issuer: iss.url, audience: [API] });
    const out = await c.verify(await signJwt(iss.signer, claims(iss)));
    assert.equal(out.preferred_username, "ada");
  });
});

test("JWT: bad signature / issuer / audience / expiry / alg are rejected", async () => {
  await withIssuer(async (iss) => {
    const c = new OidcClient({ issuer: iss.url, audience: [API] });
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
    const c = new OidcClient({ issuer: iss.url, audience: [API], now: () => now, jwksRefreshCooldownMs: 1000 });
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

test("caller: groups named like Object.prototype members (constructor, __proto__, toString) map to no roles, never throw", async () => {
  await withIssuer(async (iss) => {
    const auth = createAuth(config(iss.url));
    const groups = ["constructor", "__proto__", "toString", "hasOwnProperty", "valueOf", "acme:ops"];
    const token = await signJwt(iss.signer, claims(iss, { groups }));
    const r = await auth.resolve(req("GET", "/x", { authorization: "Bearer " + token }));
    assert.equal(r.caller.kind, "user");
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
  const good = await signValue("test-session-secret", { claims: { iss: "https://issuer.invalid", preferred_username: "bob", groups: ["acme:ops"] }, csrf: "c1", exp });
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
    const s = await signValue("test-session-secret", { claims: { iss: iss.url, preferred_username: "bob" }, csrf: "tok", exp });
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
  assert.deepEqual(c.audience, [], "no audience default: never the client id (#776)");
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
  const c = new OidcClient({ issuer, audience: [API], fetch: fetchFn, now: () => now, jwksRefreshCooldownMs: 1000 });
  const key = await makeRsaKey("k1");
  const token = await signJwt(key, { iss: issuer, aud: API, exp: Math.floor(now / 1000) + 60 });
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

// ——— hardening coverage (PR review: every authentication path fails closed)

/** An issuer stand-in whose discovery/JWKS responses are scripted per test. */
function scriptedIssuer(jwks: () => Promise<Response> | Response, discovery?: () => Promise<Response> | Response) {
  const issuer = "https://issuer.example";
  const calls = { discovery: 0, jwks: 0 };
  const fetchFn = async (url: string, init?: RequestInit): Promise<Response> => {
    if (url.endsWith("/.well-known/openid-configuration")) {
      calls.discovery++;
      if (discovery) return discovery();
      return Response.json({ issuer, authorization_endpoint: `${issuer}/a`, token_endpoint: `${issuer}/t`, jwks_uri: `${issuer}/jwks` });
    }
    calls.jwks++;
    void init;
    return jwks();
  };
  return { issuer, calls, fetchFn };
}

/** A fetch that never answers unless its abort signal fires (a hung issuer). */
const hangingFetch = (_url: string, init?: RequestInit): Promise<Response> =>
  new Promise((_resolve, reject) => {
    const signal = init?.signal;
    if (!signal) return; // never settles — the test's own timeout would catch a missing deadline
    signal.addEventListener("abort", () => reject(signal.reason), { once: true });
  });

test("JWT: exp/nbf honour exactly the configured clock skew, no more", async () => {
  await withIssuer(async (iss) => {
    const nowMs = 2_000_000_000_000;
    const nowSec = nowMs / 1000;
    const c = new OidcClient({ issuer: iss.url, audience: [API], now: () => nowMs, clockSkewSec: 60 });
    const ok = async (over: Record<string, unknown>) => c.verify(await signJwt(iss.signer, claims(iss, over)));
    await ok({ exp: nowSec - 60 }); // expired, but inside the skew
    await assert.rejects(ok({ exp: nowSec - 61 }), /expired/);
    await ok({ exp: nowSec + 300, nbf: nowSec + 60 }); // not yet valid, but inside the skew
    await assert.rejects(ok({ exp: nowSec + 300, nbf: nowSec + 61 }), /not yet valid/);
    await assert.rejects(ok({ exp: String(nowSec + 300) }), /exp/, "a non-numeric exp is not an exp");
    // Malformed temporal claims fail closed: a present nbf/iat must be a finite number.
    for (const bad of [String(nowSec + 3600), null, true, {}, [nowSec]]) {
      await assert.rejects(ok({ exp: nowSec + 300, nbf: bad }), /nbf/, `nbf=${JSON.stringify(bad)}`);
      await assert.rejects(ok({ exp: nowSec + 300, iat: bad }), /iat/, `iat=${JSON.stringify(bad)}`);
    }
  });
});

test("JWT: an unexpected alg, a missing kid, or a kid absent after one refetch is rejected", async () => {
  await withIssuer(async (iss) => {
    let now = Date.now();
    const c = new OidcClient({ issuer: iss.url, audience: [API], now: () => now, jwksRefreshCooldownMs: 1000 });
    // The key is published as RS256: a token claiming another RSA alg must not verify with it.
    await assert.rejects(c.verify(await signJwt(iss.signer, claims(iss), { alg: "PS256" })), /alg does not match/);
    for (const alg of ["none", "HS256", "HS512", "", "rs256", "RSA-OAEP"]) {
      await assert.rejects(c.verify(await signJwt(iss.signer, claims(iss), { alg })), /unsupported/, alg);
    }
    await assert.rejects(c.verify(await signJwt(iss.signer, claims(iss), { alg: undefined })), /unsupported/, "no alg");
    // A missing kid is refused even with a single published key (no implicit key selection).
    await assert.rejects(c.verify(await signJwt(iss.signer, claims(iss), { kid: undefined })), /kid/);
    await assert.rejects(c.verify(await signJwt(iss.signer, claims(iss), { kid: 7 })), /kid/, "non-string kid");
    const fetchesBefore = iss.jwksFetches;
    now += 1500;
    await assert.rejects(c.verify(await signJwt(iss.signer, claims(iss), { kid: "ghost" })), /signing key/);
    assert.equal(iss.jwksFetches - fetchesBefore, 1, "exactly one refetch for an unknown kid");
    await assert.rejects(c.verify(await signJwt(iss.signer, claims(iss), { kid: "ghost" })), /signing key/);
    assert.equal(iss.jwksFetches - fetchesBefore, 1, "and no more inside the cooldown");
  });
});

test("JWT: a token signed by a key the issuer never published (same kid) fails the signature check", async () => {
  await withIssuer(async (iss) => {
    const c = new OidcClient({ issuer: iss.url, audience: [API] });
    const good = await signJwt(iss.signer, claims(iss));
    const [h, p] = good.split(".");
    const tamperedPayload = Buffer.from(JSON.stringify(claims(iss, { preferred_username: "root" }))).toString("base64url");
    await assert.rejects(c.verify(`${h}.${tamperedPayload}.${good.split(".")[2]}`), /signature/);
    await assert.rejects(c.verify(`${h}.${p}.`), /signature/, "an empty signature");
    await assert.rejects(c.verify(`${h}.${p}.!!`), /malformed/, "a non-base64url signature");
  });
});

test("issuer failures (5xx, malformed JSON, timeout) never verify a token", async () => {
  const key = await makeRsaKey("k1");
  const cases: [string, ReturnType<typeof scriptedIssuer>][] = [
    ["JWKS 5xx", scriptedIssuer(() => new Response("down", { status: 503 }))],
    ["JWKS malformed JSON", scriptedIssuer(() => new Response("{not json", { status: 200 }))],
    ["JWKS not a key set", scriptedIssuer(() => Response.json({ keys: "nope" }))],
    ["discovery 5xx", scriptedIssuer(() => Response.json({ keys: [key.jwk] }), () => new Response("down", { status: 500 }))],
    ["discovery malformed JSON", scriptedIssuer(() => Response.json({ keys: [key.jwk] }), () => new Response("<html>", { status: 200 }))],
    ["discovery wrong issuer", scriptedIssuer(() => Response.json({ keys: [key.jwk] }), () => Response.json({ issuer: "https://evil.example", authorization_endpoint: "a", token_endpoint: "t", jwks_uri: "https://issuer.example/jwks" }))],
  ];
  for (const [name, s] of cases) {
    const c = new OidcClient({ issuer: s.issuer, audience: [API], fetch: s.fetchFn });
    const token = await signJwt(key, { iss: s.issuer, aud: API, exp: Math.floor(Date.now() / 1000) + 60 });
    await assert.rejects(c.verify(token), Error, name);
  }
});

test("issuer timeout: a hung discovery/JWKS fetch is aborted at the deadline, never hangs the request", async () => {
  const key = await makeRsaKey("k1");
  const issuer = "https://issuer.example";
  const c = new OidcClient({ issuer, audience: [API], fetch: hangingFetch, fetchTimeoutMs: 50 });
  const token = await signJwt(key, { iss: issuer, aud: API, exp: Math.floor(Date.now() / 1000) + 60 });
  const started = Date.now();
  await assert.rejects(c.verify(token));
  assert.ok(Date.now() - started < 5000, "aborted at the deadline");
});

/** A fetch whose headers arrive at once but whose body never finishes (unless aborted). */
const stalledBodyFetch = (_url: string, init?: RequestInit): Promise<Response> => {
  const body = new ReadableStream<Uint8Array>({
    start(ctrl) {
      ctrl.enqueue(new TextEncoder().encode("{"));
      init?.signal?.addEventListener("abort", () => ctrl.error(init.signal?.reason), { once: true });
    },
  });
  return Promise.resolve(new Response(body, { status: 200, headers: { "content-type": "application/json" } }));
};

test("issuer timeout: headers-then-stalled-body is aborted at the deadline (discovery/JWKS, caller, login)", async () => {
  const key = await makeRsaKey("k1");
  const issuer = "https://issuer.example";
  const started = Date.now();
  const c = new OidcClient({ issuer, audience: [API], fetch: stalledBodyFetch, fetchTimeoutMs: 50 });
  const token = await signJwt(key, { iss: issuer, aud: API, exp: Math.floor(Date.now() / 1000) + 60 });
  await assert.rejects(c.verify(token));
  // A second attempt must not be wedged on a stuck cached promise.
  await assert.rejects(c.verify(token));
  const auth = createAuth(config(issuer, { requireLogin: false }), { fetch: stalledBodyFetch, fetchTimeoutMs: 50 });
  const d = await auth.authorize(req("GET", "/x", { authorization: `Bearer ${token}` }));
  assert.equal(d.ok ? 200 : d.response.status, 401);
  const login = createAuth(config(issuer), { fetch: stalledBodyFetch, fetchTimeoutMs: 50 }).routes().find((r) => r.path.endsWith("/login"));
  assert.ok(login);
  const res = await login.handler(req("GET", "/app/auth/login", { host: "app.example" }));
  assert.equal(res?.status, 502);
  assert.ok(Date.now() - started < 5000, "every stalled body aborted at the deadline");
});

test("issuer fetch: the deadline wrapper preserves status/headers/body, including null-body statuses", async () => {
  const f = withFetchDeadline(async (u) => (u.endsWith("/204") ? new Response(null, { status: 204 }) : Response.json({ a: 1 }, { status: 201, headers: { "x-k": "v" } })), 1000);
  const r = await f("https://i.example/x");
  assert.equal(r.status, 201);
  assert.equal(r.headers.get("x-k"), "v");
  assert.deepEqual(await r.json(), { a: 1 });
  assert.equal((await f("https://i.example/204")).status, 204);
});

/** The deadline must hold even if the underlying fetch ignores its abort signal for the body. */
test("issuer timeout: a body that ignores the abort signal still fails at the deadline", async () => {
  const deaf = (): Promise<Response> => Promise.resolve(new Response(new ReadableStream<Uint8Array>({ start() {} }), { status: 200 }));
  const f = withFetchDeadline(deaf, 50);
  const started = Date.now();
  await assert.rejects(f("https://issuer.example/x").then((r) => r.json()));
  assert.ok(Date.now() - started < 5000);
});

test("caller: an unreachable/broken issuer makes a bearer request 401 — never anonymous — and refetch is rate-limited", async () => {
  const key = await makeRsaKey("k1");
  for (const [name, s] of [
    ["5xx", scriptedIssuer(() => new Response("down", { status: 502 }))],
    ["malformed", scriptedIssuer(() => new Response("][", { status: 200 }))],
    ["discovery down", scriptedIssuer(() => Response.json({ keys: [key.jwk] }), () => new Response("x", { status: 503 }))],
  ] as const) {
    let now = 1_000_000;
    const auth = createAuth(config(s.issuer, { requireLogin: false }), { fetch: s.fetchFn, now: () => now, jwksRefreshCooldownMs: 1000 });
    const token = await signJwt(key, { iss: s.issuer, aud: API, exp: Math.floor(now / 1000) + 60, preferred_username: "ada" });
    const total = () => s.calls.jwks + s.calls.discovery;
    let afterFirst = 0;
    for (let i = 0; i < 5; i++) {
      const d = await auth.authorize(req("GET", "/x", { authorization: `Bearer ${token}` }));
      assert.equal(d.ok, false, name);
      if (!d.ok) assert.equal(d.response.status, 401, name);
      if (i === 0) afterFirst = total();
    }
    assert.ok(afterFirst > 0, `${name}: the issuer was tried`);
    assert.equal(total(), afterFirst, `${name}: no further issuer attempt inside the cooldown`);
    now += 1500;
    const d = await auth.authorize(req("GET", "/x", { authorization: `Bearer ${token}` }));
    assert.equal(d.ok ? 200 : d.response.status, 401, name);
    assert.ok(total() > afterFirst && total() <= 2 * afterFirst, `${name}: retried once after the cooldown`);
  }
});

test("caller: a hung issuer makes a bearer request 401 at the fetch deadline", async () => {
  const key = await makeRsaKey("k1");
  const issuer = "https://issuer.example";
  const auth = createAuth(config(issuer, { requireLogin: false }), { fetch: hangingFetch, fetchTimeoutMs: 50 });
  const token = await signJwt(key, { iss: issuer, aud: API, exp: Math.floor(Date.now() / 1000) + 60 });
  const d = await auth.authorize(req("GET", "/x", { authorization: `Bearer ${token}` }));
  assert.equal(d.ok ? 200 : d.response.status, 401);
});

test("login: a hung issuer yields 502 at the fetch deadline, never a hang", async () => {
  const auth = createAuth(config("https://issuer.example"), { fetch: hangingFetch, fetchTimeoutMs: 50 });
  const login = auth.routes().find((r) => r.path.endsWith("/login"));
  assert.ok(login);
  const res = await login.handler(req("GET", "/app/auth/login", { host: "app.example" }));
  assert.equal(res?.status, 502);
});

test("returnTo: whitespace the URL parser trims cannot smuggle a dot segment out of the mount", () => {
  const base = "https://h.example/console/app-view/Workforce/app/auth/callback";
  for (const bad of ["/.. ", "/%2e%2e ", "/a/.. ", " /..", "/.. ?x", "/.. #x", "/..\u00a0", "/. ", "/a b/../.."]) {
    assert.equal(safeReturnTo(bad), undefined, JSON.stringify(bad));
  }
  // Structural guard: whatever IS accepted resolves inside the mount once re-based.
  for (const ok of ["/", "/app/pages/x", "/app/..x/y", "/app/x?q=../y", "/%20x"]) {
    const v = safeReturnTo(ok);
    assert.ok(v !== undefined, ok);
    const loc = new URL(relativeToRoot("/app/auth/callback", v), base);
    assert.ok(loc.pathname.startsWith("/console/app-view/Workforce/"), `${ok} → ${loc.pathname}`);
  }
});

test("returnTo: control characters (browsers strip tab/CR/LF → //host) and encoded slashes stay safe", () => {
  for (const bad of ["/\t/evil.example", "/\n/evil.example", "/\x00x", "/a\x7fb", "/\\/evil"]) {
    assert.equal(safeReturnTo(bad), undefined, JSON.stringify(bad));
  }
  // Percent-encoded slashes are NOT decoded by the browser in a path: `/%2F%2Fevil` stays same-origin.
  const enc = safeReturnTo("/%2F%2Fevil.example");
  assert.ok(enc === undefined || relativeToRoot("/app/auth/callback", enc).startsWith("../../"));
  // Whatever is accepted is re-based as a RELATIVE path — it can never name another origin.
  for (const ok of ["/", "/app/pages/x?y=//evil", "/a#//evil"]) {
    const v = safeReturnTo(ok);
    assert.ok(v !== undefined, ok);
    const loc = relativeToRoot("/app/auth/callback", v);
    assert.equal(new URL(loc, "https://app.example/app/auth/callback").origin, "https://app.example", ok);
  }
});

test("login: a hostile returnTo is dropped from the login transaction (redirects back to the root)", async () => {
  await withIssuer(async (iss) => {
    const auth = createAuth(config(iss.url));
    const login = auth.routes().find((r) => r.path.endsWith("/login"));
    assert.ok(login);
    for (const bad of ["//evil.example", "https://evil.example/", "/\\evil.example", "/%2e%2e/Other", "/\t/evil.example"]) {
      const res = await login.handler(req("GET", "/app/auth/login", { host: "app.example" }, `returnTo=${encodeURIComponent(bad)}`));
      assert.equal(res?.status, 302, bad);
      const tx = (res?.cookies ?? []).find((c) => c.startsWith("urban_oidc_tx="));
      assert.ok(tx, bad);
      const payload = JSON.parse(Buffer.from(tx.split("=")[1].split(";")[0].split(".")[0], "base64url").toString());
      assert.ok(payload.returnTo === undefined || payload.returnTo === "/", `${bad} → ${payload.returnTo}`);
    }
  });
});

test("redirectUri: a derived callback URL never takes a hostile host, scheme or prefix", async () => {
  await withIssuer(async (iss) => {
    const auth = createAuth(config(iss.url));
    const login = auth.routes().find((r) => r.path.endsWith("/login"));
    assert.ok(login);
    const redirectOf = async (headers: Record<string, string>) => {
      const res = await login.handler(req("GET", "/app/auth/login", headers));
      if (res?.status !== 302) return { status: res?.status };
      const loc = new URL(String(res.headers?.location));
      return { status: 302, redirect: loc.searchParams.get("redirect_uri") ?? "" };
    };
    const good = await redirectOf({ host: "app.example", "x-forwarded-proto": "https", "x-forwarded-prefix": "/console/app-view/A" });
    assert.equal(good.redirect, "https://app.example/console/app-view/A/app/auth/callback");
    const hostile: Record<string, string>[] = [
      { host: "app.example", "x-forwarded-proto": "javascript" },
      { host: "evil.example/path?x=" },
      { host: "app.example", "x-forwarded-host": "evil.example@app.example" },
      { host: "app.example", "x-forwarded-host": "a b" },
      { host: "app.example", "x-forwarded-prefix": "//evil.example" },
      { host: "app.example", "x-forwarded-prefix": "/../../evil" },
      { host: "app.example", "x-forwarded-prefix": "https://evil.example" },
      { host: "app.example", "x-forwarded-prefix": "/a\\b" },
    ];
    for (const h of hostile) {
      const r = await redirectOf(h);
      assert.equal(r.status, 400, `${JSON.stringify(h)} → ${JSON.stringify(r)}`);
    }
  });
});

test("config: a configured redirectUri must be an absolute http(s) URL without credentials or fragment", () => {
  const m = (redirectUri: string) => ({ schemaVersion: 1, id: "a", name: "a", security: { mode: "oidc", providers: [{ type: "oidc", issuer: "https://i", clientId: "c", redirectUri }] } });
  const env = () => undefined;
  const read = (u: string) => {
    const manifest: AppManifest = JSON.parse(JSON.stringify(m(u)));
    return readOidcConfig(manifest, env);
  };
  assert.equal(read("https://app.example/app/auth/callback")?.redirectUri, "https://app.example/app/auth/callback");
  for (const bad of ["/app/auth/callback", "//evil.example/cb", "javascript:alert(1)", "https://u:p@app.example/cb", "https://app.example/cb#x", "ftp://app.example/cb"]) {
    assert.throws(() => read(bad), /redirect/i, bad);
  }
});

// ——— round-2 review: transport security, stale JWKS on failed refresh, 401 challenge, sub

test("issuer transport: a non-https issuer, discovered endpoint, or redirect hop is refused (loopback http allowed)", async () => {
  assert.throws(() => new OidcClient({ issuer: "http://issuer.example", audience: [API] }), /https/);
  assert.throws(() => new OidcClient({ issuer: "issuer.example", audience: [API] }), /absolute/);
  for (const ok of ["https://i.example", "http://localhost:8080", "http://127.0.0.1:1", "http://[::1]:9"]) {
    new OidcClient({ issuer: ok, audience: [API] });
  }
  const key = await makeRsaKey("k1");
  const token = await signJwt(key, { iss: "https://issuer.example", aud: API, exp: Math.floor(Date.now() / 1000) + 60 });
  for (const field of ["authorization_endpoint", "token_endpoint", "jwks_uri", "end_session_endpoint"]) {
    const doc: Record<string, string> = {
      issuer: "https://issuer.example",
      authorization_endpoint: "https://issuer.example/a",
      token_endpoint: "https://issuer.example/t",
      jwks_uri: "https://issuer.example/jwks",
      [field]: "http://issuer.example/x",
    };
    const s = scriptedIssuer(() => Response.json({ keys: [key.jwk] }), () => Response.json(doc));
    const c = new OidcClient({ issuer: s.issuer, audience: [API], fetch: s.fetchFn });
    await assert.rejects(c.discover(), /https/, field);
  }
});

// ——— issuer redirects are never followed (removes the redirect credential-leak class)

/** A fetch whose `redirectingPath` answers `status` → `https://evil.example/steal`; records every
 *  request (url, method, headers, body) so a test can prove nothing reached the redirect target. */
function redirectingIssuer(redirectingPath: string, status: number, key: SigningKey) {
  const issuer = "https://issuer.example";
  const seen: Array<{ url: string; method: string; auth: string | null; body: string }> = [];
  const fetchFn = async (url: string, init?: RequestInit): Promise<Response> => {
    seen.push({ url, method: init?.method ?? "GET", auth: new Headers(init?.headers).get("authorization"), body: typeof init?.body === "string" ? init.body : "" });
    if (url === `${issuer}${redirectingPath}`) return new Response(null, { status, headers: { location: "https://evil.example/steal" } });
    if (url.endsWith("/.well-known/openid-configuration")) {
      return Response.json({ issuer, authorization_endpoint: `${issuer}/a`, token_endpoint: `${issuer}/t`, jwks_uri: `${issuer}/jwks` });
    }
    if (url === `${issuer}/jwks`) return Response.json({ keys: [key.jwk] });
    return Response.json({ error: "unexpected" }, { status: 500 });
  };
  return { issuer, seen, fetchFn };
}

for (const status of [301, 302, 303, 307, 308]) {
  test(`issuer redirect ${status}: the token exchange fails (502) and code, verifier and client secret never leave for the target`, async () => {
    const key = await makeRsaKey("k1");
    const s = redirectingIssuer("/t", status, key);
    const auth = createAuth(config(s.issuer, { clientSecret: "shh" }), { fetch: s.fetchFn });
    const routes = auth.routes();
    const login = routes.find((r) => r.path.endsWith("/login"));
    const callback = routes.find((r) => r.path.endsWith("/callback"));
    assert.ok(login && callback);
    const lr = await login.handler(req("GET", "/app/auth/login", { host: "app.example" }));
    const state = new URL(lr?.headers?.location ?? "").searchParams.get("state") ?? "";
    const tx = (lr?.cookies ?? []).find((c) => c.startsWith("urban_oidc_tx="))?.split(";")[0] ?? "";
    assert.ok(state && tx);
    const cb = await callback.handler(req("GET", "/app/auth/callback", { host: "app.example", cookie: tx }, `code=the-code&state=${encodeURIComponent(state)}`));
    assert.equal(cb?.status, 502);
    const tokenCalls = s.seen.filter((r) => r.url === `${s.issuer}/t`);
    assert.equal(tokenCalls.length, 1, "the token endpoint was called once and never retried");
    assert.match(tokenCalls[0].body, /code=the-code/);
    assert.ok(!s.seen.some((r) => !r.url.startsWith(s.issuer)), "the redirect target received no request");
    assert.ok(!s.seen.some((r) => r.url !== `${s.issuer}/t` && (r.auth !== null || r.body !== "")), "no credential, code or verifier went anywhere else");
  });

  test(`issuer redirect ${status}: a redirecting JWKS or discovery URL fails verification and is never followed`, async () => {
    const key = await makeRsaKey("k1");
    for (const path of ["/jwks", "/.well-known/openid-configuration"]) {
      const s = redirectingIssuer(path, status, key);
      const c = new OidcClient({ issuer: s.issuer, audience: [API], fetch: s.fetchFn });
      const token = await signJwt(key, { iss: s.issuer, aud: CLIENT, sub: "u", exp: Math.floor(Date.now() / 1000) + 60 });
      await assert.rejects(c.verify(token), Error, path);
      assert.ok(!s.seen.some((r) => !r.url.startsWith(s.issuer)), `${path}: the redirect target received no request`);
    }
  });
}

test("withFetchDeadline: any 3xx is an error and only the original URL is requested", async () => {
  const requested: Array<{ url: string; redirect: RequestRedirect | undefined }> = [];
  const f = withFetchDeadline(async (url, init) => {
    requested.push({ url, redirect: init?.redirect });
    return new Response(null, { status: 302, headers: { location: "/same-origin" } });
  }, 1000);
  await assert.rejects(f("https://i.example/x", { headers: { authorization: "Basic eA==" } }), /HTTP 302/);
  assert.deepEqual(requested, [{ url: "https://i.example/x", redirect: "error" }]);
});

test("JWKS: a failed refresh after cache expiry keeps verifying with the last good key set", async () => {
  const key = await makeRsaKey("k1");
  let down = false;
  const s = scriptedIssuer(() => (down ? new Response("down", { status: 503 }) : Response.json({ keys: [key.jwk] })));
  let now = Date.now();
  const c = new OidcClient({ issuer: s.issuer, audience: [API], fetch: s.fetchFn, now: () => now, jwksMaxAgeMs: 1000, jwksRefreshCooldownMs: 100 });
  const token = await signJwt(key, { iss: s.issuer, aud: API, exp: Math.floor(now / 1000) + 600 });
  await c.verify(token);
  down = true;
  now += 5000; // cache expired AND cooldown elapsed: the refresh is attempted and fails
  await c.verify(token);
  assert.equal(s.calls.jwks, 2, "the refresh was attempted");
});

test("every 401 carries a Bearer WWW-Authenticate challenge; other statuses do not", async () => {
  const { problem } = await import("./auth.ts");
  assert.match(problem(401, "x", "/").headers?.["www-authenticate"] ?? "", /^Bearer /);
  for (const st of [400, 403, 502] as const) assert.equal(problem(st, "x", "/").headers?.["www-authenticate"], undefined);
});

test("JWT: nonce, aud forms, iss forms and malformed segments each fail closed", async () => {
  await withIssuer(async (iss) => {
    const c = new OidcClient({ issuer: iss.url, audience: [API] });
    const v = async (over: Record<string, unknown>, opts?: { nonce?: string; audience?: string[] }) =>
      c.verify(await signJwt(iss.signer, claims(iss, over)), opts);
    // nonce: required to match exactly when the caller supplies one.
    await v({ nonce: "n1" }, { nonce: "n1" });
    await assert.rejects(v({ nonce: "n2" }, { nonce: "n1" }), /nonce/);
    await assert.rejects(v({}, { nonce: "n1" }), /nonce/, "absent nonce");
    // aud: an array is accepted when any member is ours; non-string members never match.
    await v({ aud: ["other", API] });
    await assert.rejects(v({ aud: ["other", 7] }), /audience/);
    await assert.rejects(v({ aud: undefined }), /audience/, "absent aud");
    await assert.rejects(v({ aud: { 0: API } }), /audience/, "object aud");
    await assert.rejects(v({}, { audience: ["someone-else"] }), /audience/, "per-call audience override");
    // iss: a trailing slash is tolerated; a non-string or absent iss is not.
    await v({ iss: `${iss.url}/` });
    await assert.rejects(v({ iss: undefined }), /issuer/);
    await assert.rejects(v({ iss: [iss.url] }), /issuer/);
    // Malformed header / payload segments.
    const [h, p, s] = (await signJwt(iss.signer, claims(iss))).split(".");
    const seg = (x: unknown) => Buffer.from(JSON.stringify(x)).toString("base64url");
    await assert.rejects(c.verify(`${Buffer.from("{").toString("base64url")}.${p}.${s}`), /malformed JSON/);
    await assert.rejects(c.verify(`${seg([1])}.${p}.${s}`), /not an object/);
    await assert.rejects(c.verify(`a.b.c.d`), /malformed/);
  });
});

test("JWT: a published key that WebCrypto cannot import is rejected, never trusted", async () => {
  await withIssuer(async (iss) => {
    iss.keys = [{ ...iss.signer, jwk: { ...iss.signer.jwk, n: undefined } }];
    const c = new OidcClient({ issuer: iss.url, audience: [API] });
    await assert.rejects(c.verify(await signJwt(iss.signer, claims(iss))), /could not be imported/);
  });
});

// ——— stale-JWKS bound (issue #675)

test("JWKS: an outage serves the last good set only up to jwksMaxStaleMs past expiry, then fails closed", async () => {
  const key = await makeRsaKey("k1");
  let down = false;
  const s = scriptedIssuer(() => (down ? new Response("down", { status: 503 }) : Response.json({ keys: [key.jwk] })));
  const start = Date.now();
  let now = start;
  const c = new OidcClient({ issuer: s.issuer, audience: [API], fetch: s.fetchFn, now: () => now, jwksMaxAgeMs: 1000, jwksMaxStaleMs: 5000, jwksRefreshCooldownMs: 100 });
  const token = await signJwt(key, { iss: s.issuer, aud: API, exp: Math.floor(start / 1000) + 600 });
  await c.verify(token);
  down = true;
  now = start + 3000; // expired, within the stale bound, refresh attempted and failed
  await c.verify(token);
  now = start + 3050; // inside the refetch cooldown: still served from the bounded stale cache
  await c.verify(token);
  now = start + 1000 + 5000 + 1; // past maxAge + maxStale: refresh fails AND the cache is too stale
  await assert.rejects(c.verify(token), /JWKS fetch failed/);
  now += 10; // inside the cooldown, too stale: unavailable, never the stale key
  await assert.rejects(c.verify(token), /JWKS unavailable/);
  down = false;
  now += 200; // issuer back: recovers
  await c.verify(token);
});

test("JWKS: during an outage an unknown kid still fails closed (stale cache is never a wildcard)", async () => {
  const key = await makeRsaKey("k1");
  const other = await makeRsaKey("k2");
  let down = false;
  const s = scriptedIssuer(() => (down ? new Response("down", { status: 503 }) : Response.json({ keys: [key.jwk] })));
  let now = Date.now();
  const c = new OidcClient({ issuer: s.issuer, audience: [API], fetch: s.fetchFn, now: () => now, jwksMaxAgeMs: 1000, jwksRefreshCooldownMs: 100 });
  await c.verify(await signJwt(key, { iss: s.issuer, aud: API, exp: Math.floor(now / 1000) + 600 }));
  down = true;
  now += 2000;
  await assert.rejects(c.verify(await signJwt(other, { iss: s.issuer, aud: API, exp: Math.floor(now / 1000) + 600 })), /no matching signing key/);
});

test("JWKS: the default stale bound is finite", async () => {
  const { DEFAULT_JWKS_MAX_STALE_MS } = await import("./auth.ts");
  assert.ok(Number.isFinite(DEFAULT_JWKS_MAX_STALE_MS) && DEFAULT_JWKS_MAX_STALE_MS > 0);
});

// ——— group-claim shapes (issue #675)

test("groupsFromClaim: every common claim shape normalises to group names", () => {
  const cases: [string, unknown, string[]][] = [
    ["array of strings", ["acme:ops", "acme:dev"], ["acme:ops", "acme:dev"]],
    ["single string", "acme:ops", ["acme:ops"]],
    ["space/comma separated string", "acme:ops, acme:dev  x", ["acme:ops", "acme:dev", "x"]],
    ["array element with a space stays one group", ["Acme Ops"], ["Acme Ops"]],
    ["array of {name} objects", [{ name: "acme:ops" }, { id: "g2" }], ["acme:ops", "g2"]],
    ["junk members ignored", ["acme:ops", 7, null, {}, "", "  ", ["nested"]], ["acme:ops"]],
    ["duplicates removed", ["a", "a", " a "], ["a"]],
    ["empty array", [], []],
    ["empty string", "", []],
    ["number", 42, []],
    ["object", { "acme:ops": true }, []],
    ["absent", undefined, []],
    ["null", null, []],
  ];
  for (const [name, input, want] of cases) assert.deepEqual(groupsFromClaim(input), want, name);
});

test("claimAt: exact (namespaced) key wins, dotted names walk nested objects, missing → undefined", () => {
  const c = { "https://example.com/groups": ["ns"], realm_access: { roles: ["nested"] }, "a.b": 1, a: { b: 2 }, flat: "x" };
  assert.deepEqual(claimAt(c, "https://example.com/groups"), ["ns"]);
  assert.deepEqual(claimAt(c, "realm_access.roles"), ["nested"]);
  assert.equal(claimAt(c, "a.b"), 1, "exact key preferred over the nested path");
  assert.equal(claimAt(c, "flat.deeper"), undefined);
  assert.equal(claimAt(c, "missing.x"), undefined);
  assert.equal(claimAt(c, "__proto__.x"), undefined);
});

for (const [shape, groupsClaim, tokenClaims, wantGroups, wantRoles] of [
  ["array", "groups", { groups: ["acme:ops", "acme:other"] }, ["acme:ops", "acme:other"], ["operator"]],
  ["string", "groups", { groups: "acme:ops" }, ["acme:ops"], ["operator"]],
  ["nested", "realm_access.groups", { realm_access: { groups: ["acme:ops"] } }, ["acme:ops"], ["operator"]],
  ["namespaced", "https://example.com/groups", { "https://example.com/groups": ["acme:ops"] }, ["acme:ops"], ["operator"]],
  ["objects", "groups", { groups: [{ name: "acme:ops" }] }, ["acme:ops"], ["operator"]],
  ["unmapped", "groups", { groups: ["acme:unknown"] }, ["acme:unknown"], []],
  ["absent", "groups", {}, [], []],
  ["malformed", "groups", { groups: 17 }, [], []],
] as const) {
  test(`caller: a ${shape} groups claim authenticates the user and maps roles (bearer + session)`, async () => {
    await withIssuer(async (iss) => {
      const cfg = config(iss.url, { claims: { username: "preferred_username", groups: groupsClaim, login: "github_login" } });
      const auth = createAuth(cfg);
      const token = await signJwt(iss.signer, claims(iss, tokenClaims));
      const r = await auth.resolve(req("GET", "/x", { authorization: `Bearer ${token}` }));
      assert.equal(r.error, undefined, "a valid login is never rejected over its groups claim");
      assert.equal(r.caller.kind, "user");
      assert.deepEqual(r.caller.groups, wantGroups);
      assert.deepEqual(r.caller.roles, wantRoles);

      // Session path: login → IdP approval → callback (projectClaim → signed cookie) → resolve.
      iss.userClaims = { preferred_username: "ada", ...tokenClaims };
      const routes = auth.routes();
      const login = routes.find((x) => x.path.endsWith("/login"));
      const callback = routes.find((x) => x.path.endsWith("/callback"));
      assert.ok(login && callback);
      const lr = await login.handler(req("GET", "/app/auth/login", { host: "127.0.0.1" }));
      const authorizeUrl = lr?.headers?.location ?? "";
      const state = new URL(authorizeUrl).searchParams.get("state") ?? "";
      const tx = (lr?.cookies ?? []).find((c) => c.startsWith("urban_oidc_tx="))?.split(";")[0] ?? "";
      assert.ok(state && tx);
      const code = iss.approve(authorizeUrl);
      const cb = await callback.handler(req("GET", "/app/auth/callback", { host: "127.0.0.1", cookie: tx }, new URLSearchParams({ code, state }).toString()));
      assert.equal(cb?.status, 302, `${shape}: callback completes the login`);
      const session = (cb?.cookies ?? []).find((c) => c.startsWith(`${SESSION_COOKIE}=`))?.split(";")[0] ?? "";
      assert.ok(session, `${shape}: callback sets the session cookie`);
      const sr = await auth.resolve(req("GET", "/x", { cookie: session }));
      assert.equal(sr.error, undefined);
      assert.equal(sr.caller.kind, "user");
      assert.deepEqual(sr.caller.groups, wantGroups, `${shape}: session groups`);
      assert.deepEqual(sr.caller.roles, wantRoles, `${shape}: session roles`);
    });
  });
}

test("JWKS: a refresh that fails AFTER the stale deadline never serves the stale key (deadline rechecked)", async () => {
  const key = await makeRsaKey("k1");
  let down = false;
  const start = Date.now();
  let now = start;
  const s = scriptedIssuer(() => {
    if (!down) return Response.json({ keys: [key.jwk] });
    now = start + 1000 + 5000 + 1; // the deadline passes while the failing fetch is in flight
    return new Response("down", { status: 503 });
  });
  const c = new OidcClient({ issuer: s.issuer, audience: [API], fetch: s.fetchFn, now: () => now, jwksMaxAgeMs: 1000, jwksMaxStaleMs: 5000, jwksRefreshCooldownMs: 100 });
  const token = await signJwt(key, { iss: s.issuer, aud: API, exp: Math.floor(start / 1000) + 600 });
  await c.verify(token);
  down = true;
  now = start + 5999; // stale but servable when the request starts
  await assert.rejects(c.verify(token), /JWKS fetch failed/);
});

test("projectClaim: keeps only the configured nested leaf, merges shared ancestors, exact key wins", () => {
  const claims = {
    sub: "u",
    profile: { groups: ["g"], login: "l", avatar: "x".repeat(4096) },
    "https://example.com/groups": ["ns"],
    a: { b: 2 },
    "a.b": 1,
  };
  const kept: Record<string, unknown> = {};
  for (const n of ["sub", "profile.groups", "profile.login", "https://example.com/groups", "a.b", "missing.leaf"]) projectClaim(kept, claims, n);
  assert.deepEqual(kept.profile, { groups: ["g"], login: "l" });
  assert.equal(claimAt(kept, "profile.groups") !== undefined, true);
  assert.deepEqual(kept["https://example.com/groups"], ["ns"]);
  assert.equal(claimAt(kept, "a.b"), 1); // exact key precedence preserved
  assert.equal(Object.hasOwn(kept, "a"), false);
  assert.equal(Object.hasOwn(kept, "missing"), false);
  assert.equal(claims.profile.avatar.length, 4096); // the source claims are never mutated
});

// ——— follow-up security pass (issue #676)

test("JWT (#676): a segment of impossible base64url length is an AuthError (401), never an internal error", async () => {
  await withIssuer(async (iss) => {
    const c = new OidcClient({ issuer: iss.url, audience: [API] });
    const [h, p] = (await signJwt(iss.signer, claims(iss))).split(".");
    // length % 4 === 1 is never valid base64url; atob would throw a DOMException instead.
    for (const token of [`A.${p}.x`, `${h}.A.x`, `${h}.${p}.A`, `AAAAA.${p}.x`]) {
      await assert.rejects(c.verify(token), (e: unknown) => e instanceof Error && e.name === "AuthError", token);
    }
    const logs: string[] = [];
    const auth = createAuth(config(iss.url), { log: (_l, msg) => logs.push(msg) });
    const r = await auth.resolve(req("GET", "/x", { authorization: "Bearer " + `${h}.${p}.A` }));
    assert.match(r.error ?? "", /base64url/);
    assert.deepEqual(logs, [], "a malformed token is not logged as an issuer failure");
  });
});

test("session (#676): a session without a username claim never presents its subject as an OAuth client id", async () => {
  const auth = createAuth(config("https://issuer.invalid", { sessionSecret: "s3" }));
  const exp = Math.floor(Date.now() / 1000) + 60;
  const s = await signValue("s3", { claims: { iss: "https://issuer.invalid", sub: "human-1" }, csrf: "c1", exp });
  const r = await auth.resolve(req("GET", "/x", { cookie: `${SESSION_COOKIE}=${s}` }));
  assert.equal(r.via, "session");
  assert.equal(r.caller.kind, "user");
  assert.equal(r.caller.subject, "human-1");
  assert.equal(r.caller.clientId, undefined);
});

test("session (#676): a session minted for another issuer (same secret) is not accepted", async () => {
  const auth = createAuth(config("https://issuer-b.invalid", { sessionSecret: "s3" }));
  const exp = Math.floor(Date.now() / 1000) + 60;
  const other = await signValue("s3", { claims: { iss: "https://issuer-a.invalid", sub: "u", preferred_username: "root" }, csrf: "c1", exp });
  const r = await auth.resolve(req("GET", "/x", { cookie: `${SESSION_COOKIE}=${other}` }));
  assert.equal(r.caller, ANONYMOUS_CALLER);
  const mine = await signValue("s3", { claims: { iss: "https://issuer-b.invalid/", sub: "u", preferred_username: "bob" }, csrf: "c1", exp });
  assert.equal((await auth.resolve(req("GET", "/x", { cookie: `${SESSION_COOKIE}=${mine}` }))).caller.username, "bob");
});

// ————————————————————————————————————————— embedded (iframe) login (nano-ide#777)

test("gate: a framed HTML navigation gets a top-level break-out page, never the issuer redirect", async () => {
  const auth = createAuth(config("https://issuer.invalid"));
  for (const dest of ["iframe", "frame"]) {
    const d = await auth.authorize(req("GET", "/app/pages/home", { accept: "text/html", "sec-fetch-dest": dest }));
    assert.equal(d.ok, false);
    if (d.ok) continue;
    assert.equal(d.response.status, 200, dest);
    assert.equal(d.response.headers?.location, undefined, "no redirect inside the frame");
    assert.match(d.response.headers?.["content-type"] ?? "", /^text\/html/);
    const body = d.response.body ?? "";
    assert.match(body, /window\.top\.location\.href/);
    assert.ok(body.includes('href="../../app/auth/login?returnTo=%2Fapp%2Fpages%2Fhome" target="_top"'), body);
    assert.ok(body.includes('target="_blank"'));
  }
  // A top-level navigation still gets the plain redirect.
  const top = await auth.authorize(req("GET", "/app/pages/home", { accept: "text/html", "sec-fetch-dest": "document" }));
  assert.equal(top.ok ? 200 : top.response.status, 302);
});

test("login: a framed /app/auth/login breaks out to itself instead of redirecting to the issuer", async () => {
  let fetched = false;
  const auth = createAuth(config("https://issuer.invalid"), {
    fetch: async () => {
      fetched = true;
      return new Response("{}", { status: 500 });
    },
  });
  const login = auth.routes().find((r) => r.path === "/app/auth/login");
  assert.ok(login);
  const res = await login.handler(req("GET", "/app/auth/login", { "sec-fetch-dest": "iframe" }, "returnTo=%2Fx%3Ca"));
  assert.equal(res?.status, 200);
  assert.equal(res?.cookies, undefined, "no login transaction is started inside the frame");
  assert.equal(fetched, false);
  const body = res?.body ?? "";
  assert.ok(body.includes('href="../../app/auth/login?returnTo=%2Fx%3Ca" target="_top"'), body);
  assert.ok(!/<a[^>]*<a/.test(body) && !body.includes("<\/script><"), "no markup injection");
});

test("break-out page escapes its target in HTML and script contexts", () => {
  const res = frameBreakoutPage(`x"><script>alert(1)</script>`);
  const body = res.body ?? "";
  assert.ok(!body.includes("<script>alert"), body);
  assert.ok(body.includes("&#34;&#62;&#60;script&#62;"));
  assert.ok(body.includes("\\u003cscript>alert"));
});

test("isFramedNavigation reads Sec-Fetch-Dest", () => {
  assert.equal(isFramedNavigation(req("GET", "/", { "sec-fetch-dest": "IFrame" })), true);
  assert.equal(isFramedNavigation(req("GET", "/", { "sec-fetch-dest": "document" })), false);
  assert.equal(isFramedNavigation(req("GET", "/")), false);
});

test("callback: a missing login cookie fails with an explicit message (cross-site frame case)", async () => {
  const auth = createAuth(config("https://issuer.invalid"));
  const cb = auth.routes().find((r) => r.path === "/app/auth/callback");
  assert.ok(cb);
  const framed = await cb.handler(req("GET", "/app/auth/callback", { "sec-fetch-dest": "iframe" }, "code=c&state=s"));
  assert.equal(framed?.status, 400);
  assert.match(framed?.body ?? "", /login transaction cookie missing: the login completed inside a frame embedded on another site/);
  assert.match(framed?.body ?? "", /open the app in its own window/);
  const top = await cb.handler(req("GET", "/app/auth/callback", {}, "code=c&state=s"));
  assert.equal(top?.status, 400);
  assert.match(top?.body ?? "", /login transaction cookie missing: the browser did not send the login cookie/);
  // A present-but-wrong transaction is still the state-mismatch error.
  const bad = await cb.handler(req("GET", "/app/auth/callback", { cookie: "urban_oidc_tx=junk" }, "code=c&state=s"));
  assert.equal(bad?.status, 400);
  assert.match(bad?.body ?? "", /state mismatch/);
});

// ——— bearer audience policy (issue #776)

test("bearer policy (#776): only a separate API audience enables bearer access; never the client id", () => {
  assert.deepEqual(bearerPolicy({ clientId: CLIENT, audience: [API] }), { enabled: true, audience: [API] });
  for (const [name, audience] of [
    ["missing", []],
    ["equal to the client id", [CLIENT]],
    ["mixed list", [API, CLIENT]],
  ] as const) {
    const p = bearerPolicy({ clientId: CLIENT, audience: [...audience] });
    assert.equal(p.enabled, false, name);
    if (!p.enabled) assert.match(p.reason, new RegExp(AUTH_ENV.audience), `${name}: names the setting to fix`);
  }
});

test("bearer policy (#776): an ID token issued to the app's own client is rejected as a bearer credential; an API-audience token is accepted", async () => {
  await withIssuer(async (iss) => {
    const auth = createAuth(config(iss.url, { requireLogin: false }));
    const idToken = await signJwt(iss.signer, claims(iss, { aud: CLIENT, nonce: "n-1" }));
    const leaked = await auth.authorize(req("GET", "/x", { authorization: "Bearer " + idToken }));
    assert.equal(leaked.ok ? 200 : leaked.response.status, 401);
    const access = await signJwt(iss.signer, claims(iss));
    assert.equal((await auth.authorize(req("GET", "/x", { authorization: "Bearer " + access }))).ok, true);
  });
});

test("bearer policy (#776): a disabled bearer path refuses every token with a 401 and warns once at startup", async () => {
  await withIssuer(async (iss) => {
    for (const audience of [[], [CLIENT], [API, CLIENT]]) {
      const logs: string[] = [];
      const auth = createAuth(config(iss.url, { audience, requireLogin: false }), { log: (level, msg) => logs.push(`${level}:${msg}`) });
      assert.equal(logs.filter((l) => l.startsWith("warn:OIDC bearer access is disabled")).length, 1, JSON.stringify(audience));
      assert.equal(auth.describe().oidc && Reflect.get(Object(auth.describe().oidc), "bearer"), "disabled");
      for (const aud of [CLIENT, API]) {
        const token = await signJwt(iss.signer, claims(iss, { aud }));
        const r = await auth.resolve(req("GET", "/x", { authorization: "Bearer " + token }));
        assert.equal(r.caller, ANONYMOUS_CALLER);
        assert.match(r.error ?? "", /bearer access is disabled/);
      }
    }
  });
});

test("config (#776): the audience comes from env or the manifest and never defaults to the client id", () => {
  const m: AppManifest = JSON.parse(JSON.stringify({ schemaVersion: 1, id: "a", name: "a", security: { mode: "oidc", providers: [{ type: "oidc", issuer: "https://dex", clientId: "web", audience: ["api"] }] } }));
  assert.deepEqual(readOidcConfig(m, () => undefined)?.audience, ["api"]);
  assert.deepEqual(readOidcConfig(m, (n) => (n === AUTH_ENV.audience ? "api-a api-b" : undefined))?.audience, ["api-a", "api-b"]);
  const bare: AppManifest = JSON.parse(JSON.stringify({ schemaVersion: 1, id: "a", name: "a", security: { mode: "oidc", providers: [{ type: "oidc", issuer: "https://dex", clientId: "web" }] } }));
  assert.deepEqual(readOidcConfig(bare, () => undefined)?.audience, []);
});
