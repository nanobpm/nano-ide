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
