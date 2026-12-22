// framing — the clickjacking policy for an Urban app's HTML responses (issue nano-ide#777).
//
// A cookie-authenticated app page (pages shell, inbox, Swagger UI, …) that any site may frame is a
// clickjacking target. Every `text/html` response therefore carries a `frame-ancestors` CSP (and
// the matching legacy `X-Frame-Options` where one can express it). The default allows the app's own
// origin — the console embeds apps through its same-origin proxy — plus the console origin when it is
// configured, and denies every other site. `URBAN_FRAME_ANCESTORS` / `security.frameAncestors`
// overrides the source list.
//
// The policy is applied by default whenever OIDC auth is enabled (cookie sessions exist to be
// abused). Without auth it is applied only when explicitly configured, so zero-config apps framed by
// a local host (e.g. the Studio webview) are unchanged.

import type { AppManifest } from "../manifest.ts";
import { isRecord } from "../guards.ts";
import type { HttpHandler, HttpResponse } from "../host.ts";

/** The environment keys the framing policy reads. */
export const FRAMING_ENV = {
  frameAncestors: "URBAN_FRAME_ANCESTORS",
  consoleOrigin: "URBAN_CONSOLE_ORIGIN",
} as const;

export interface FramingPolicy {
  /** The `frame-ancestors` source list, e.g. `["'self'", "https://console.example.com"]`. */
  readonly sources: readonly string[];
}

const SAFE_HOST = /^(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)*)$/;

/** One CSP host-source for an origin: an absolute http(s) origin with no path, or a keyword. */
function checkedSource(raw: string, what: string): string {
  if (raw === "'self'" || raw === "'none'") return raw;
  let u: URL | undefined;
  try {
    u = new URL(raw);
  } catch {
    u = undefined;
  }
  if (!u || (u.protocol !== "https:" && u.protocol !== "http:") || u.username || u.password || u.origin === "null") {
    throw new Error(`invalid frame ancestor ${JSON.stringify(raw)} (${what}): use 'self', 'none' or an absolute http(s) origin`);
  }
  if (u.pathname !== "/" || u.search || u.hash || /[?#]/.test(raw) || !/^https?:\/\/[^/]+\/?$/i.test(raw)) {
    throw new Error(`invalid frame ancestor ${JSON.stringify(raw)} (${what}): must be a bare origin (no path, query or fragment)`);
  }
  // CSP host-source grammar has no IPv6-literal form: browsers drop such a source, silently
  // blocking the frame. Fail startup instead.
  if (u.hostname.startsWith("[")) {
    throw new Error(`invalid frame ancestor ${JSON.stringify(raw)} (${what}): IPv6 literal hosts are not valid in CSP frame-ancestors; use a hostname`);
  }
  // Allowlist the host grammar (DNS labels, IPv4) instead of trusting `URL`, which
  // accepts CSP metacharacters such as `*`, `;`, `,` and `'` in hostnames — those would widen the
  // policy (`https://*`) or inject a directive delimiter into the emitted header.
  if (!SAFE_HOST.test(u.hostname)) {
    throw new Error(`invalid frame ancestor ${JSON.stringify(raw)} (${what}): host must be a plain DNS name or IP address (no wildcards or CSP metacharacters)`);
  }
  return u.origin;
}

function list(v: unknown, what: string): string[] | undefined {
  if (v === undefined || v === null) return undefined;
  let parts: string[];
  if (typeof v === "string") parts = v.split(/[\s,]+/);
  else if (Array.isArray(v)) {
    parts = v.map((s) => {
      if (typeof s !== "string") throw new Error(`invalid ${what}: every entry must be a string, got ${JSON.stringify(s)}`);
      return s;
    });
  } else throw new Error(`invalid ${what}: expected a string or an array of strings, got ${JSON.stringify(v)}`);
  const out = parts.map((s) => s.trim()).filter((s) => s.length > 0);
  return out.length > 0 ? out : undefined;
}

/**
 * Resolve the framing policy. `URBAN_FRAME_ANCESTORS` (or manifest `security.frameAncestors`)
 * replaces the source list; otherwise, when `authEnabled`, the default is `'self'` plus
 * `URBAN_CONSOLE_ORIGIN` (or `security.consoleOrigin`) when set. Returns `undefined` (no policy)
 * when auth is off and nothing is configured. Throws on a malformed source (fail closed at start).
 */
export function readFramingPolicy(
  manifest: AppManifest,
  env: (name: string) => string | undefined,
  authEnabled: boolean,
): FramingPolicy | undefined {
  const sec: unknown = Reflect.get(manifest, "security");
  const security = isRecord(sec) ? sec : {};
  const explicit = list(env(FRAMING_ENV.frameAncestors), FRAMING_ENV.frameAncestors) ?? list(security.frameAncestors, "security.frameAncestors");
  const consoleRaw = list(env(FRAMING_ENV.consoleOrigin), FRAMING_ENV.consoleOrigin) ?? list(security.consoleOrigin, "security.consoleOrigin");
  if (explicit) {
    const sources = explicit.map((s) => checkedSource(s, `${FRAMING_ENV.frameAncestors} / security.frameAncestors`));
    if (sources.includes("'none'") && sources.length > 1) {
      throw new Error(`invalid frame ancestors (${FRAMING_ENV.frameAncestors}): 'none' cannot be combined with other sources`);
    }
    return { sources: [...new Set(sources)] };
  }
  if (!authEnabled && !consoleRaw) return undefined;
  const consoleSources = (consoleRaw ?? []).map((s) => checkedSource(s, `${FRAMING_ENV.consoleOrigin} / security.consoleOrigin`));
  return { sources: [...new Set(["'self'", ...consoleSources])] };
}

/** The headers a policy puts on an HTML response. `X-Frame-Options` only where it is exact. */
export function framingHeaders(policy: FramingPolicy): Record<string, string> {
  const headers: Record<string, string> = { "content-security-policy": `frame-ancestors ${policy.sources.join(" ")}` };
  if (policy.sources.length === 1 && policy.sources[0] === "'none'") headers["x-frame-options"] = "DENY";
  else if (policy.sources.length === 1 && policy.sources[0] === "'self'") headers["x-frame-options"] = "SAMEORIGIN";
  return headers;
}

function isHtml(res: HttpResponse): boolean {
  for (const [k, v] of Object.entries(res.headers ?? {})) {
    if (k.toLowerCase() === "content-type" && /^\s*text\/html\b/i.test(v)) return true;
  }
  return false;
}

/** Wrap a handler so every HTML response carries the framing policy. A handler-set
 *  `content-security-policy` is extended (never replaced) with the `frame-ancestors` directive. */
export function withFramingPolicy(handler: HttpHandler, policy: FramingPolicy): HttpHandler {
  const add = framingHeaders(policy);
  return async (req) => {
    const res = await handler(req);
    if (!isHtml(res)) return res;
    for (const [k, v] of Object.entries(res.headers ?? {})) {
      // The handler chose its own framing policy deliberately: keep the response untouched
      // (including any X-Frame-Options it set alongside).
      if (k.toLowerCase() === "content-security-policy" && /(?:^|;)\s*frame-ancestors\b/i.test(v)) return res;
    }
    const headers: Record<string, string> = {};
    let existingCsp: string | undefined;
    for (const [k, v] of Object.entries(res.headers ?? {})) {
      const lk = k.toLowerCase();
      if (lk === "content-security-policy") existingCsp = v;
      else if (lk !== "x-frame-options") headers[k] = v;
    }
    const csp = add["content-security-policy"];
    headers["content-security-policy"] = existingCsp ? `${existingCsp.replace(/;\s*$/, "")}; ${csp}` : csp;
    if (add["x-frame-options"]) headers["x-frame-options"] = add["x-frame-options"];
    return { ...res, headers };
  };
}
