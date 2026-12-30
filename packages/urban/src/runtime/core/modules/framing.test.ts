import { test } from "node:test";
import assert from "node:assert/strict";
import type { HttpRequest, HttpResponse } from "../host.ts";
import type { AppManifest } from "../manifest.ts";
import { FRAMING_ENV, framingHeaders, readFramingPolicy, withFramingPolicy } from "./framing.ts";

const manifest = (security?: unknown): AppManifest => JSON.parse(JSON.stringify({ id: "a", security }));
const env = (vars: Record<string, string>) => (n: string) => vars[n];
const req: HttpRequest = { method: "GET", path: "/", query: new URLSearchParams(), headers: new Headers(), text: async () => "" };

test("default policy (auth on): same origin only — denies every other site", () => {
  const p = readFramingPolicy(manifest(), env({}), true);
  assert.deepEqual(p?.sources, ["'self'"]);
  assert.deepEqual(framingHeaders(p ?? { sources: [] }), { "content-security-policy": "frame-ancestors 'self'", "x-frame-options": "SAMEORIGIN" });
});

test("default policy allows the configured console origin", () => {
  const p = readFramingPolicy(manifest(), env({ [FRAMING_ENV.consoleOrigin]: "https://console.example.com/" }), true);
  assert.deepEqual(p?.sources, ["'self'", "https://console.example.com"]);
  const h = framingHeaders(p ?? { sources: [] });
  assert.equal(h["content-security-policy"], "frame-ancestors 'self' https://console.example.com");
  assert.equal(h["x-frame-options"], undefined, "XFO cannot express a list");
  assert.deepEqual(readFramingPolicy(manifest({ consoleOrigin: "https://c.example.com" }), env({}), true)?.sources, ["'self'", "https://c.example.com"]);
});

test("override: env beats manifest; 'none' denies all", () => {
  const m = manifest({ frameAncestors: ["https://m.example.com"] });
  assert.deepEqual(readFramingPolicy(m, env({}), true)?.sources, ["https://m.example.com"]);
  const none = readFramingPolicy(m, env({ [FRAMING_ENV.frameAncestors]: "'none'" }), true);
  assert.deepEqual(none?.sources, ["'none'"]);
  assert.equal(framingHeaders(none ?? { sources: [] })["x-frame-options"], "DENY");
});

test("no policy when auth is off and nothing is configured; explicit config applies without auth", () => {
  assert.equal(readFramingPolicy(manifest(), env({}), false), undefined);
  assert.deepEqual(readFramingPolicy(manifest(), env({ [FRAMING_ENV.frameAncestors]: "'self'" }), false)?.sources, ["'self'"]);
});

test("malformed sources fail closed", () => {
  for (const bad of ["https://x.example.com/path", "javascript:alert(1)", "*", "x; script-src *", "'self' 'none'", "https://u:p@x.example.com"]) {
    assert.throws(() => readFramingPolicy(manifest(), env({ [FRAMING_ENV.frameAncestors]: bad }), true), /frame ancestor/, bad);
  }
});

test("withFramingPolicy: HTML responses get the headers, others are untouched", async () => {
  const policy = { sources: ["'self'"] };
  const html = (headers: Record<string, string>): HttpResponse => ({ status: 200, headers, body: "<p>" });
  const h = await withFramingPolicy(() => html({ "Content-Type": "text/html; charset=utf-8", "X-Frame-Options": "ALLOWALL" }), policy)(req);
  assert.equal(h.headers?.["content-security-policy"], "frame-ancestors 'self'");
  assert.equal(h.headers?.["x-frame-options"], "SAMEORIGIN");
  assert.equal(h.headers?.["X-Frame-Options"], undefined);
  const json = await withFramingPolicy(() => ({ status: 200, headers: { "content-type": "application/json" }, body: "{}" }), policy)(req);
  assert.equal(json.headers?.["content-security-policy"], undefined);
  const extended = await withFramingPolicy(() => html({ "content-type": "text/html", "content-security-policy": "default-src 'self';" }), policy)(req);
  assert.equal(extended.headers?.["content-security-policy"], "default-src 'self'; frame-ancestors 'self'");
  const own = await withFramingPolicy(() => html({ "content-type": "text/html", "content-security-policy": "frame-ancestors 'none'" }), policy)(req);
  assert.equal(own.headers?.["content-security-policy"], "frame-ancestors 'none'");
  assert.equal(own.headers?.["x-frame-options"], undefined);
});

test("valid origins with default ports or mixed-case hosts are accepted and normalized", () => {
  const p = readFramingPolicy(manifest(), env({ [FRAMING_ENV.frameAncestors]: "https://CONSOLE.example.com:443 http://x.example.com:80/ https://y.example.com:8443" }), true);
  assert.deepEqual(p?.sources, ["https://console.example.com", "http://x.example.com", "https://y.example.com:8443"]);
});

test("malformed manifest value types fail startup instead of being ignored", () => {
  for (const bad of [[null], ["https://a.example.com", 3], 42, { a: 1 }]) {
    assert.throws(() => readFramingPolicy(manifest({ frameAncestors: bad }), env({}), false), /security\.frameAncestors/, JSON.stringify(bad));
    assert.throws(() => readFramingPolicy(manifest({ consoleOrigin: bad }), env({}), false), /security\.consoleOrigin/, JSON.stringify(bad));
  }
});

test("a handler-owned framing policy is preserved verbatim, including its X-Frame-Options", async () => {
  const res: HttpResponse = { status: 200, headers: { "content-type": "text/html", "content-security-policy": "frame-ancestors 'none'", "X-Frame-Options": "DENY" }, body: "<p>" };
  const out = await withFramingPolicy(() => res, { sources: ["'self'"] })(req);
  assert.deepEqual(out.headers, res.headers);
});

test("the login breakout page stays renderable inside any frame under every policy", async () => {
  const { frameBreakoutPage } = await import("./auth.ts");
  for (const sources of [["'self'"], ["'none'"], ["https://console.example.com"]]) {
    const out = await withFramingPolicy(() => frameBreakoutPage("/login"), { sources })(req);
    assert.equal(out.headers?.["content-security-policy"], "frame-ancestors *");
    assert.equal(out.headers?.["x-frame-options"], undefined);
  }
});

test("origins whose host carries CSP metacharacters fail startup for both framing settings", () => {
  for (const bad of ["https://*", "https://*.example.com", "https://console.example.com;", "https://a;b.example.com", "https://a,b.example.com", "https://a'b.example.com", "https://a!b.example.com"]) {
    assert.throws(() => readFramingPolicy(manifest(), env({ [FRAMING_ENV.frameAncestors]: bad }), true), /frame ancestor/, bad);
    assert.throws(() => readFramingPolicy(manifest(), env({ [FRAMING_ENV.consoleOrigin]: bad }), true), /frame ancestor/, bad);
    assert.throws(() => readFramingPolicy(manifest({ consoleOrigin: bad }), env({}), false), /security\.consoleOrigin/, bad);
  }
  const ok = readFramingPolicy(manifest(), env({ [FRAMING_ENV.frameAncestors]: "http://127.0.0.1:3000 https://a-b.example.com" }), true);
  assert.deepEqual(ok?.sources, ["http://127.0.0.1:3000", "https://a-b.example.com"]);
});

test("IPv6 literal hosts fail startup for both framing settings, env and manifest, telling the operator to use a hostname", () => {
  for (const bad of ["http://[::1]:8080", "https://[2001:db8::1]"]) {
    assert.throws(() => readFramingPolicy(manifest(), env({ [FRAMING_ENV.frameAncestors]: bad }), true), /use a hostname/, bad);
    assert.throws(() => readFramingPolicy(manifest(), env({ [FRAMING_ENV.consoleOrigin]: bad }), true), /use a hostname/, bad);
    assert.throws(() => readFramingPolicy(manifest({ frameAncestors: [bad] }), env({}), true), /security\.frameAncestors.*use a hostname/, bad);
    assert.throws(() => readFramingPolicy(manifest({ consoleOrigin: bad }), env({}), false), /security\.consoleOrigin.*use a hostname/, bad);
  }
});
