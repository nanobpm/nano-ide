// auth — Urban as an OIDC relying party on the engine's issuer (ADR 0069, issue #673).
//
// An Urban app serves its own HTTP port; nothing in front of it injects identity. This module gives
// every request a verified `Caller`:
//
//   * `Authorization: Bearer <jwt>` — validated against the issuer's JWKS (signature, `iss`, `aud`,
//     `exp`/`nbf`), with a cached key set that refetches on an unknown `kid` (key rotation). Covers
//     machine callers (CLI, workers, MCP via client-credentials) and the console proxy, which
//     forwards `Authorization`/`Cookie` unchanged.
//   * a signed, HttpOnly, `SameSite=Lax`, `Secure` session cookie set by the browser login flow
//     (authorization code + PKCE at `/app/auth/login` → `/app/auth/callback`; `/app/auth/logout`,
//     `/app/auth/me`). Cookie-authenticated state-changing requests must echo the CSRF token
//     (double-submit: the readable `urban_csrf` cookie in the `x-urban-csrf` header).
//
// Disabled by default: with no issuer configured the module is not mounted, every caller is
// `ANONYMOUS_CALLER`, and behaviour is unchanged (zero-config). Core stays host-agnostic: only the
// WebCrypto global (`crypto.subtle`) and `fetch` are used — no `node:*` imports.

import type { AppManifest } from "../manifest.ts";
import { expandEnvString } from "../manifest.ts";
import { isRecord } from "../guards.ts";
import type { HttpRequest, HttpResponse } from "../host.ts";
import type { Route } from "../router.ts";

// ————————————————————————————————————————————————————————————————— caller

/** Who made a request. `user` = a human (browser session or a user's bearer token); `client` = a
 *  machine (client-credentials token, no username claim); `anonymous` = no credential. */
export interface Caller {
  readonly kind: "user" | "client" | "anonymous";
  /** The username claim (default `preferred_username`) for a `user`. */
  readonly username?: string;
  /** The OAuth client (`client_id` / `azp`) for a `client` (and, when present, a `user` token). */
  readonly clientId?: string;
  /** The GitHub login claim when the issuer federates GitHub (e.g. Dex's GitHub connector). */
  readonly login?: string;
  /** The token subject (`sub`). */
  readonly subject?: string;
  /** Group memberships from the groups claim (e.g. `org:team` from Dex's GitHub connector). */
  readonly groups: readonly string[];
  /** App roles derived from `groups` through the configured group → role mapping. */
  readonly roles: readonly string[];
  /** The verified claims (a bounded subset for browser sessions). */
  readonly claims: Readonly<Record<string, unknown>>;
}

/** The caller every request has when auth is disabled or no credential was presented. */
export const ANONYMOUS_CALLER: Caller = Object.freeze({
  kind: "anonymous",
  groups: Object.freeze([]),
  roles: Object.freeze([]),
  claims: Object.freeze({}),
});

/** True when the caller holds ANY of `required` as a role or a group. Empty `required` → true. */
export function callerHasRole(caller: Caller, required: readonly string[]): boolean {
  if (required.length === 0) return true;
  return required.some((r) => caller.roles.includes(r) || caller.groups.includes(r));
}

// ————————————————————————————————————————————————————————————————— config

export interface OidcClaimNames {
  username: string;
  groups: string;
  login: string;
}

export interface OidcConfig {
  issuer: string;
  clientId: string;
  clientSecret?: string;
  /** Accepted `aud` values for bearer tokens: the app's own API audience (no default). Bearer
   *  access is disabled when it is empty or names the client id — see {@link bearerPolicy}. */
  audience: string[];
  scopes: string[];
  /** Absolute callback URL registered with the issuer. Derived from the request when unset. */
  redirectUri?: string;
  claims: OidcClaimNames;
  /** group → roles. */
  groupRoles: Record<string, string[]>;
  /** Require a caller on every guarded route (default true when auth is enabled). */
  requireLogin: boolean;
  /** HMAC key for the session + login-transaction cookies. */
  sessionSecret: string;
  /** True when `sessionSecret` was generated (sessions do not survive a restart). */
  sessionSecretEphemeral: boolean;
  sessionTtlSeconds: number;
  /** Cookie `Path` (the app's public mount path, e.g. `/console/app-view/Workforce`). When unset it
   *  is derived per request from `X-Forwarded-Prefix`, else `/`. Scoping it per app stops apps behind
   *  one host from overwriting (or receiving) each other's session/CSRF/login cookies. */
  cookiePath?: string;
}

/** The environment keys the auth module reads. Single source for the README/ADR table and tests. */
export const AUTH_ENV = {
  issuer: "URBAN_OIDC_ISSUER",
  clientId: "URBAN_OIDC_CLIENT_ID",
  clientSecret: "URBAN_OIDC_CLIENT_SECRET",
  audience: "URBAN_OIDC_AUDIENCE",
  scopes: "URBAN_OIDC_SCOPES",
  redirectUri: "URBAN_OIDC_REDIRECT_URI",
  sessionSecret: "URBAN_SESSION_SECRET",
  cookiePath: "URBAN_SESSION_COOKIE_PATH",
} as const;

const DEFAULT_CLAIMS: OidcClaimNames = {
  username: "preferred_username",
  groups: "groups",
  login: "preferred_username",
};
const DEFAULT_SCOPES = ["openid", "profile", "email", "groups"];
const DEFAULT_SESSION_TTL = 8 * 60 * 60;

function str(v: unknown): string | undefined {
  return typeof v === "string" && v.trim().length > 0 ? v.trim() : undefined;
}

function strList(v: unknown): string[] | undefined {
  if (typeof v === "string") {
    const parts = v.split(/[\s,]+/).filter((s) => s.length > 0);
    return parts.length > 0 ? parts : undefined;
  }
  if (Array.isArray(v)) {
    const parts = v.filter((s): s is string => typeof s === "string" && s.length > 0);
    return parts.length > 0 ? parts : undefined;
  }
  return undefined;
}

function modeIncludesOidc(mode: unknown): boolean {
  return mode === "oidc" || (Array.isArray(mode) && mode.includes("oidc"));
}

function randomBytes(n: number): Uint8Array {
  const b = new Uint8Array(n);
  crypto.getRandomValues(b);
  return b;
}

/**
 * Resolve the OIDC relying-party config from the manifest `security` block (the first
 * `providers[]` entry of `type: "oidc"`) overlaid by the `URBAN_OIDC_*` env keys. Returns
 * `undefined` when OIDC is not configured (zero-config: auth disabled). Throws when OIDC is
 * declared (`security.mode` includes `oidc`) but the issuer or client id is missing — fail closed
 * rather than silently serving an unauthenticated app the author meant to protect.
 */
export function readOidcConfig(manifest: AppManifest, env: (name: string) => string | undefined): OidcConfig | undefined {
  const sec: unknown = Reflect.get(manifest, "security");
  const security = isRecord(sec) ? sec : {};
  const providers = Array.isArray(security.providers) ? security.providers : [];
  const found: unknown = providers.find((p) => isRecord(p) && p.type === "oidc");
  const p: Record<string, unknown> = isRecord(found) ? found : {};
  const e = (k: string) => str(env(k));
  const issuer = e(AUTH_ENV.issuer) ?? str(p.issuer);
  const clientId = e(AUTH_ENV.clientId) ?? str(p.clientId);
  const declared = modeIncludesOidc(security.mode) || isRecord(found);
  if (!issuer && !clientId && !declared) return undefined;
  if (!issuer || !clientId) {
    // Declared, or half-configured via env: refuse to start unprotected.
    if (!declared && !issuer && !clientId) return undefined;
    throw new Error(
      `OIDC auth is configured but incomplete: set the issuer (${AUTH_ENV.issuer} or security.providers[].issuer) and client id (${AUTH_ENV.clientId} or security.providers[].clientId)`,
    );
  }
  const rawSecret = e(AUTH_ENV.clientSecret) ?? str(p.clientSecret);
  const clientSecret = rawSecret ? str(expandEnvString(rawSecret, env)) : undefined;
  const claimsRaw = isRecord(p.claims) ? p.claims : {};
  const groupRolesRaw = isRecord(p.groupRoles) ? p.groupRoles : {};
  // Null-prototype map: a group named like an Object.prototype member never resolves to an inherited value.
  const groupRoles: Record<string, string[]> = Object.create(null);
  for (const [g, r] of Object.entries(groupRolesRaw)) {
    const roles = strList(r);
    if (roles) groupRoles[g] = roles;
  }
  const sessionSecretRaw = e(AUTH_ENV.sessionSecret);
  const ttl = typeof p.sessionTtlSeconds === "number" && p.sessionTtlSeconds > 0 ? p.sessionTtlSeconds : DEFAULT_SESSION_TTL;
  const username = str(claimsRaw.username) ?? DEFAULT_CLAIMS.username;
  const cookiePathRaw = e(AUTH_ENV.cookiePath) ?? str(p.cookiePath);
  const cookiePath = cookiePathRaw === undefined ? undefined : safeCookiePath(cookiePathRaw);
  if (cookiePathRaw !== undefined && cookiePath === undefined) {
    throw new Error(`invalid session cookie path ${JSON.stringify(cookiePathRaw)} (${AUTH_ENV.cookiePath} / security.providers[].cookiePath): must be an absolute URL path`);
  }
  return {
    issuer: issuer.replace(/\/+$/, ""),
    clientId,
    clientSecret,
    // No default (issue #776): defaulting to the client id let an ID token act as a bearer token.
    audience: strList(e(AUTH_ENV.audience)) ?? strList(p.audience) ?? [],
    scopes: strList(e(AUTH_ENV.scopes)) ?? strList(p.scopes) ?? DEFAULT_SCOPES,
    redirectUri: checkedRedirectUri(e(AUTH_ENV.redirectUri) ?? str(p.redirectUri)),
    claims: {
      username,
      groups: str(claimsRaw.groups) ?? DEFAULT_CLAIMS.groups,
      login: str(claimsRaw.login) ?? username,
    },
    groupRoles,
    requireLogin: p.requireLogin !== false,
    sessionSecret: sessionSecretRaw ?? b64url(randomBytes(32)),
    sessionSecretEphemeral: sessionSecretRaw === undefined,
    sessionTtlSeconds: ttl,
    ...(cookiePath ? { cookiePath } : {}),
  };
}

/** A configured callback URL must be an absolute http(s) URL with no credentials or fragment. */
function checkedRedirectUri(v: string | undefined): string | undefined {
  if (v === undefined) return undefined;
  let u: URL | undefined;
  try {
    u = new URL(v);
  } catch {
    u = undefined;
  }
  if (!u || (u.protocol !== "https:" && u.protocol !== "http:") || u.username || u.password || u.hash || v.includes("#") || !/^https?:\/\/[^/\\]/i.test(v)) {
    throw new Error(`invalid OIDC redirect URI ${JSON.stringify(v)} (${AUTH_ENV.redirectUri} / security.providers[].redirectUri): must be an absolute http(s) URL without credentials or a fragment`);
  }
  return v;
}

/** Whether bearer access is on, and the audience it accepts (issue #776, ADR 0069). */
export type BearerPolicy = { enabled: true; audience: readonly string[] } | { enabled: false; reason: string };

/**
 * The bearer-token policy derived from the config — the single rule for both the runtime check
 * and the startup message. A bearer token must carry the app's own API audience, which must
 * differ from the client id: the issuer mints the browser login's ID token for the client id, so
 * accepting that audience would let an ID token (for example one leaked from a browser) act as an
 * access token. With no audience configured, or a list that contains the client id, bearer
 * access is disabled (browser login is unaffected). There is deliberately no switch to restore
 * the old client-id default.
 */
export function bearerPolicy(config: Pick<OidcConfig, "clientId" | "audience">): BearerPolicy {
  if (config.audience.length === 0) {
    return { enabled: false, reason: `no API audience is configured; set ${AUTH_ENV.audience} (or security.providers[].audience) to the audience your issuer puts in access tokens for this API` };
  }
  if (config.audience.includes(config.clientId)) {
    return {
      enabled: false,
      reason: `the API audience (${AUTH_ENV.audience} / security.providers[].audience) contains the client id "${config.clientId}", which ID tokens also carry; configure a separate API audience and remove the client id from the list`,
    };
  }
  return { enabled: true, audience: config.audience };
}

// ————————————————————————————————————————————————————————————————— encoding

const enc = new TextEncoder();
const dec = new TextDecoder();

export function b64url(bytes: Uint8Array): string {
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export function b64urlDecode(s: string): Uint8Array<ArrayBuffer> {
  // `length % 4 === 1` is never valid base64url: reject it here as an AuthError (→ 401) instead of
  // letting `atob` throw a DOMException that reads as an issuer failure (#676).
  if (!/^[A-Za-z0-9_-]*$/.test(s) || s.length % 4 === 1) throw new AuthError("malformed base64url");
  const pad = s.length % 4 === 0 ? "" : "=".repeat(4 - (s.length % 4));
  const bin = atob(s.replace(/-/g, "+").replace(/_/g, "/") + pad);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function parseJsonRecord(bytes: Uint8Array): Record<string, unknown> {
  let v: unknown;
  try {
    v = JSON.parse(dec.decode(bytes));
  } catch {
    throw new AuthError("malformed JSON segment");
  }
  if (!isRecord(v)) throw new AuthError("JSON segment is not an object");
  return v;
}

/** A credential was presented but is invalid (→ 401). The message never echoes the credential. */
export class AuthError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AuthError";
  }
}

// ————————————————————————————————————————————————————————————————— JWT / JWKS

type VerifyAlg = AlgorithmIdentifier | RsaPssParams | EcdsaParams;
interface AlgSpec {
  kty: string;
  importAlg: RsaHashedImportParams | EcKeyImportParams | AlgorithmIdentifier;
  verifyAlg: VerifyAlg;
}

/** The JWS algorithms accepted. `none` and the symmetric `HS*` family are deliberately absent. */
const ALGS: Record<string, AlgSpec> = {
  RS256: { kty: "RSA", importAlg: { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, verifyAlg: "RSASSA-PKCS1-v1_5" },
  RS384: { kty: "RSA", importAlg: { name: "RSASSA-PKCS1-v1_5", hash: "SHA-384" }, verifyAlg: "RSASSA-PKCS1-v1_5" },
  RS512: { kty: "RSA", importAlg: { name: "RSASSA-PKCS1-v1_5", hash: "SHA-512" }, verifyAlg: "RSASSA-PKCS1-v1_5" },
  PS256: { kty: "RSA", importAlg: { name: "RSA-PSS", hash: "SHA-256" }, verifyAlg: { name: "RSA-PSS", saltLength: 32 } },
  PS384: { kty: "RSA", importAlg: { name: "RSA-PSS", hash: "SHA-384" }, verifyAlg: { name: "RSA-PSS", saltLength: 48 } },
  PS512: { kty: "RSA", importAlg: { name: "RSA-PSS", hash: "SHA-512" }, verifyAlg: { name: "RSA-PSS", saltLength: 64 } },
  ES256: { kty: "EC", importAlg: { name: "ECDSA", namedCurve: "P-256" }, verifyAlg: { name: "ECDSA", hash: "SHA-256" } },
  ES384: { kty: "EC", importAlg: { name: "ECDSA", namedCurve: "P-384" }, verifyAlg: { name: "ECDSA", hash: "SHA-384" } },
  ES512: { kty: "EC", importAlg: { name: "ECDSA", namedCurve: "P-521" }, verifyAlg: { name: "ECDSA", hash: "SHA-512" } },
  EdDSA: { kty: "OKP", importAlg: { name: "Ed25519" }, verifyAlg: { name: "Ed25519" } },
};

export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

/** Default deadline for every issuer round-trip (discovery, JWKS, token exchange). */
export const DEFAULT_ISSUER_FETCH_TIMEOUT_MS = 10_000;

/** Wrap `fetchFn` so every call carries an abort deadline: a hung issuer must fail the request
 *  (401/502) instead of holding it open forever. A caller-supplied `signal` is combined with it.
 *  The deadline covers the WHOLE round-trip, body included: `fetch` settles at the headers, so the
 *  body is read to completion under the same deadline and handed back as a fully buffered
 *  `Response` — a headers-then-stalled-body issuer cannot hang a caller's later `res.json()`. */
export function withFetchDeadline(fetchFn: FetchLike, timeoutMs: number): FetchLike {
  return async (input, init = {}) => {
    // A ref'd timer (not AbortSignal.timeout, whose timer is unref'd): the deadline must fire
    // even when nothing else keeps the event loop alive, and is cleared once the body is read.
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    // Rejects at the deadline even if the underlying fetch/body ignores its abort signal.
    const deadline = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => {
        const reason = new DOMException("issuer fetch timed out", "TimeoutError");
        controller.abort(reason);
        reject(reason);
      }, timeoutMs);
    });
    const signal = init.signal ? AbortSignal.any([init.signal, controller.signal]) : controller.signal;
    try {
      // Issuer redirects are NEVER followed (discovery, JWKS and token exchange alike): the
      // discovery document must name final URLs, so a 3xx is a misconfiguration and fails closed.
      // `redirect: "error"` stops a real fetch; the status check covers any fetch that ignores it,
      // so no credential, authorization code or PKCE verifier can ever reach a redirect target.
      const res = await Promise.race([fetchFn(input, { ...init, signal, redirect: "error" }), deadline]);
      if (res.type === "opaqueredirect" || (res.status >= 300 && res.status < 400)) {
        throw new Error(`OIDC issuer answered HTTP ${res.status} (redirects are not followed; configure the final URL)`);
      }
      const body = await Promise.race([res.arrayBuffer(), deadline]);
      const nullBody = res.status === 204 || res.status === 205 || res.status === 304;
      return new Response(nullBody ? null : body, { status: res.status, statusText: res.statusText, headers: res.headers });
    } finally {
      clearTimeout(timer);
      // The deadline promise may never be awaited again; keep its later rejection handled.
      deadline.catch(() => {});
    }
  };
}

/** True for a loopback host (local development is the only place plain HTTP is tolerated). */
function isLoopbackHost(hostname: string): boolean {
  const h = hostname.replace(/^\[|\]$/g, "").toLowerCase();
  return h === "localhost" || h.endsWith(".localhost") || h === "::1" || /^127(\.\d{1,3}){3}$/.test(h);
}

/**
 * Fail closed on an issuer URL that would carry credentials or signing keys in the clear: it must
 * be absolute `https:`, or `http:` to a loopback host (local development). Applied to the issuer,
 * and every discovered endpoint (issuer redirects are never followed, see {@link withFetchDeadline}).
 */
export function assertSecureIssuerUrl(raw: string, what: string): string {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    throw new Error(`OIDC ${what} is not an absolute URL`);
  }
  if (u.protocol === "https:" || (u.protocol === "http:" && isLoopbackHost(u.hostname))) return raw;
  throw new Error(`OIDC ${what} must use https (plain http is allowed only for loopback hosts)`);
}

interface Discovery {
  authorization_endpoint: string;
  token_endpoint: string;
  jwks_uri: string;
  end_session_endpoint?: string;
}

export interface OidcClientOptions {
  issuer: string;
  /** Accepted `aud` values. */
  audience: readonly string[];
  fetch?: FetchLike;
  /** Clock in ms (default `Date.now`). */
  now?: () => number;
  /** Minimum ms between JWKS refetches triggered by an unknown `kid` (default 30s). */
  jwksRefreshCooldownMs?: number;
  /** Max age in ms of a cached JWKS before it is refetched (default 10 min). */
  jwksMaxAgeMs?: number;
  /** How long PAST `jwksMaxAgeMs` an expired JWKS may still be served while the issuer's JWKS
   *  endpoint is failing (default {@link DEFAULT_JWKS_MAX_STALE_MS}). Beyond it verification fails
   *  closed: a long outage must not keep a possibly revoked key trusted forever. */
  jwksMaxStaleMs?: number;
  /** Allowed clock skew in seconds for `exp`/`nbf`/`iat` (default 60). */
  clockSkewSec?: number;
  /** Deadline in ms for each issuer fetch (default {@link DEFAULT_ISSUER_FETCH_TIMEOUT_MS}). */
  fetchTimeoutMs?: number;
}

/** Default bound on serving an expired JWKS during an issuer outage (1 hour past expiry). */
export const DEFAULT_JWKS_MAX_STALE_MS = 60 * 60_000;

/** The issuer-facing half of the relying party: discovery + a rotating JWKS cache + JWT checks. */
export class OidcClient {
  readonly issuer: string;
  private readonly audience: readonly string[];
  private readonly fetchFn: FetchLike;
  private readonly now: () => number;
  private readonly cooldownMs: number;
  private readonly maxAgeMs: number;
  private readonly maxStaleMs: number;
  private readonly skew: number;
  private discovery: Promise<Discovery> | undefined;
  private jwks: { keys: Record<string, unknown>[]; fetchedAt: number } | undefined;
  private jwksInflight: Promise<Record<string, unknown>[]> | undefined;
  /** When the last JWKS fetch was STARTED (success or failure) — the refetch cooldown's clock, so a
   *  failing issuer is not retried on every unknown-kid request. */
  private jwksAttemptAt: number | undefined;

  constructor(opts: OidcClientOptions) {
    this.issuer = assertSecureIssuerUrl(opts.issuer, "issuer").replace(/\/+$/, "");
    this.audience = opts.audience;
    this.fetchFn = withFetchDeadline(opts.fetch ?? ((input, init) => fetch(input, init)), opts.fetchTimeoutMs ?? DEFAULT_ISSUER_FETCH_TIMEOUT_MS);
    this.now = opts.now ?? Date.now;
    this.cooldownMs = opts.jwksRefreshCooldownMs ?? 30_000;
    this.maxAgeMs = opts.jwksMaxAgeMs ?? 10 * 60_000;
    this.maxStaleMs = opts.jwksMaxStaleMs ?? DEFAULT_JWKS_MAX_STALE_MS;
    this.skew = opts.clockSkewSec ?? 60;
  }

  /** The issuer's OpenID discovery document (cached; a failure is not cached). */
  discover(): Promise<Discovery> {
    if (!this.discovery) {
      this.discovery = (async () => {
        const res = await this.fetchFn(`${this.issuer}/.well-known/openid-configuration`);
        if (!res.ok) throw new Error(`OIDC discovery failed: HTTP ${res.status}`);
        const d: unknown = await res.json();
        if (!isRecord(d)) throw new Error("OIDC discovery document is not an object");
        const authz = str(d.authorization_endpoint);
        const token = str(d.token_endpoint);
        const jwks = str(d.jwks_uri);
        if (!authz || !token || !jwks) throw new Error("OIDC discovery document lacks endpoints");
        if (str(d.issuer) !== undefined && str(d.issuer)?.replace(/\/+$/, "") !== this.issuer) {
          throw new Error("OIDC discovery issuer does not match the configured issuer");
        }
        const endSession = str(d.end_session_endpoint);
        return {
          authorization_endpoint: assertSecureIssuerUrl(authz, "authorization_endpoint"),
          token_endpoint: assertSecureIssuerUrl(token, "token_endpoint"),
          jwks_uri: assertSecureIssuerUrl(jwks, "jwks_uri"),
          end_session_endpoint: endSession === undefined ? undefined : assertSecureIssuerUrl(endSession, "end_session_endpoint"),
        };
      })().catch((e) => {
        this.discovery = undefined;
        throw e;
      });
    }
    return this.discovery;
  }

  private async fetchJwks(): Promise<Record<string, unknown>[]> {
    if (!this.jwksInflight) {
      this.jwksAttemptAt = this.now();
      this.jwksInflight = (async () => {
        const { jwks_uri } = await this.discover();
        const res = await this.fetchFn(jwks_uri);
        if (!res.ok) throw new Error(`JWKS fetch failed: HTTP ${res.status}`);
        const body: unknown = await res.json();
        const keys = isRecord(body) && Array.isArray(body.keys) ? body.keys.filter(isRecord) : [];
        this.jwks = { keys, fetchedAt: this.now() };
        return keys;
      })().finally(() => {
        this.jwksInflight = undefined;
      });
    }
    return this.jwksInflight;
  }

  private static pick(keys: Record<string, unknown>[], kid: string, kty: string): Record<string, unknown> | undefined {
    return keys.find((k) => k.kid === kid && k.kty === kty && (k.use === undefined || k.use === "sig"));
  }

  private async keyFor(kid: string, kty: string): Promise<Record<string, unknown>> {
    const jwks = this.jwks;
    const age = jwks === undefined ? Number.POSITIVE_INFINITY : this.now() - jwks.fetchedAt;
    const fresh = age < this.maxAgeMs;
    // An expired cache may still be served during an issuer outage, but only up to the stale bound.
    // Re-evaluated at each use: a refresh can fail AFTER the stale deadline even if it started before.
    const servableStale = () =>
      jwks !== undefined && this.now() - jwks.fetchedAt < this.maxAgeMs + this.maxStaleMs ? jwks.keys : undefined;
    // The cooldown runs from the last fetch ATTEMPT (success or failure), so neither a stream of junk
    // kids nor a failing issuer turns every request into an issuer round-trip.
    const mayFetch = () =>
      this.jwksInflight !== undefined || this.jwksAttemptAt === undefined || this.now() - this.jwksAttemptAt >= this.cooldownMs;
    let keys: Record<string, unknown>[];
    if (fresh && jwks) keys = jwks.keys;
    else if (mayFetch()) {
      try {
        keys = await this.fetchJwks();
      } catch (e) {
        // A failed refresh of an expired cache keeps serving the last good set — within the bound.
        const stale = servableStale();
        if (!stale) throw e;
        keys = stale;
      }
    } else if (servableStale()) keys = jwks?.keys ?? []; // a refresh just failed: keep serving, within the bound
    else throw new Error("JWKS unavailable (a recent fetch failed; retrying after the cooldown)");
    let key = OidcClient.pick(keys, kid, kty);
    // Rotation: an unknown kid triggers ONE refetch, rate-limited as above.
    if (!key && mayFetch()) {
      keys = await this.fetchJwks();
      key = OidcClient.pick(keys, kid, kty);
    }
    if (!key) throw new AuthError("no matching signing key in the issuer JWKS");
    return key;
  }

  /**
   * Verify a compact JWS: signature against the issuer JWKS, `iss`, `aud` (any of `audience`, or
   * `opts.audience`), `exp`, `nbf`, and (when given) `nonce`. Returns the claims; throws
   * {@link AuthError} on any failure.
   */
  async verify(token: string, opts: { audience?: readonly string[]; nonce?: string } = {}): Promise<Record<string, unknown>> {
    const parts = token.split(".");
    if (parts.length !== 3) throw new AuthError("malformed JWT");
    const [h, p, s] = parts;
    const header = parseJsonRecord(b64urlDecode(h));
    const alg = typeof header.alg === "string" ? header.alg : "";
    const spec = Object.hasOwn(ALGS, alg) ? ALGS[alg] : undefined;
    if (!spec) throw new AuthError(`unsupported JWT alg "${alg}"`);
    // Fail closed on a missing kid: never select a key implicitly (the issuer always names it).
    const kid = typeof header.kid === "string" && header.kid.length > 0 ? header.kid : undefined;
    if (kid === undefined) throw new AuthError("JWT has no kid");
    const jwk = await this.keyFor(kid, spec.kty);
    if (typeof jwk.alg === "string" && jwk.alg !== alg) throw new AuthError("JWT alg does not match the key");
    let key: CryptoKey;
    try {
      key = await crypto.subtle.importKey("jwk", jwkForImport(jwk), spec.importAlg, false, ["verify"]);
    } catch {
      throw new AuthError("issuer signing key could not be imported");
    }
    const ok = await crypto.subtle.verify(spec.verifyAlg, key, b64urlDecode(s), enc.encode(`${h}.${p}`));
    if (!ok) throw new AuthError("bad JWT signature");
    const claims = parseJsonRecord(b64urlDecode(p));
    if (!sameIssuer(claims.iss, this.issuer)) {
      throw new AuthError("JWT issuer mismatch");
    }
    const accepted = opts.audience ?? this.audience;
    const aud = typeof claims.aud === "string" ? [claims.aud] : Array.isArray(claims.aud) ? claims.aud : [];
    if (!aud.some((a) => typeof a === "string" && accepted.includes(a))) throw new AuthError("JWT audience mismatch");
    const nowSec = Math.floor(this.now() / 1000);
    // Temporal claims fail closed: `exp` is required and a present `nbf`/`iat` must be a finite
    // number — a malformed claim is never silently skipped.
    const exp = numericDate(claims, "exp", true);
    if (exp === undefined || nowSec > exp + this.skew) throw new AuthError("JWT expired");
    const nbf = numericDate(claims, "nbf", false);
    if (nbf !== undefined && nowSec + this.skew < nbf) throw new AuthError("JWT not yet valid");
    numericDate(claims, "iat", false);
    if (opts.nonce !== undefined && claims.nonce !== opts.nonce) throw new AuthError("ID token nonce mismatch");
    return claims;
  }
}

/** True when `iss` names `issuer` (a trailing slash tolerated, as in {@link OidcClient.verify}). */
function sameIssuer(iss: unknown, issuer: string): boolean {
  return typeof iss === "string" && iss.replace(/\/+$/, "") === issuer.replace(/\/+$/, "");
}

/** Read a JWT NumericDate claim: absent → undefined (or an error when `required`); present but
 *  not a finite number → always an error. */
function numericDate(claims: Record<string, unknown>, name: string, required: boolean): number | undefined {
  const v = claims[name];
  if (v === undefined) {
    if (required) throw new AuthError(`JWT has no ${name}`);
    return undefined;
  }
  if (typeof v !== "number" || !Number.isFinite(v)) throw new AuthError(`JWT ${name} is not a numeric date`);
  return v;
}

/** Strip fields WebCrypto rejects/doesn't need (`kid`, `use`, `x5c`, …) and pin `ext`. */
function jwkForImport(jwk: Record<string, unknown>): JsonWebKey {
  const out: JsonWebKey = {};
  for (const k of ["kty", "n", "e", "crv", "x", "y"] as const) {
    const v = jwk[k];
    if (typeof v === "string") out[k] = v;
  }
  return out;
}

// ————————————————————————————————————————————————————————————————— claim shapes

/**
 * Read a configured claim by name. An exact top-level key wins (namespaced claims such as
 * `https://example.com/groups` contain dots); otherwise a dotted name walks nested objects
 * (`realm_access.roles`). Missing or non-object intermediates → undefined.
 */
export function claimAt(claims: Readonly<Record<string, unknown>>, name: string): unknown {
  if (Object.hasOwn(claims, name)) return claims[name];
  let cur: unknown = claims;
  for (const seg of name.split(".")) {
    if (!isRecord(cur) || !Object.hasOwn(cur, seg)) return undefined;
    cur = cur[seg];
  }
  return cur;
}

function setOwn(target: Record<string, unknown>, key: string, value: unknown): void {
  Object.defineProperty(target, key, { value, enumerable: true, writable: true, configurable: true });
}

/**
 * Copy ONLY the claim `name` from `claims` into `kept` so that {@link claimAt} on `kept` reads the
 * same value: an exact top-level key is copied as-is; a nested leaf is projected along its path
 * (shared ancestors merged, siblings dropped) so unrelated nested data never bloats the session.
 */
export function projectClaim(kept: Record<string, unknown>, claims: Readonly<Record<string, unknown>>, name: string): void {
  if (Object.hasOwn(claims, name)) {
    if (claims[name] !== undefined) setOwn(kept, name, claims[name]);
    return;
  }
  const value = claimAt(claims, name);
  if (value === undefined) return;
  const segs = name.split(".");
  let cur = kept;
  for (const seg of segs.slice(0, -1)) {
    const next = Object.hasOwn(cur, seg) ? cur[seg] : undefined;
    const copy: Record<string, unknown> = isRecord(next) ? { ...next } : {};
    setOwn(cur, seg, copy);
    cur = copy;
  }
  setOwn(cur, segs[segs.length - 1], value);
}

/**
 * Normalise a groups claim of any common shape to a de-duplicated list of group names:
 * a single string (one group, or a space/comma-separated list), an array of strings, or an array
 * of objects carrying a `name` (or `id`) string. Non-string junk is ignored, never coerced;
 * anything else yields no groups (the caller is still authenticated, just unmapped).
 */
export function groupsFromClaim(v: unknown): string[] {
  // Only a bare string claim is a list; an array element is one group even if it contains a space.
  const items = typeof v === "string" ? v.split(/[\s,]+/) : Array.isArray(v) ? v : [];
  const out = new Set<string>();
  for (const item of items) {
    const name = typeof item === "string" ? str(item) : isRecord(item) ? (str(item.name) ?? str(item.id)) : undefined;
    if (name === undefined) continue;
    out.add(name);
  }
  return [...out];
}

// ————————————————————————————————————————————————————————————————— signed cookies

async function hmacKey(secret: string): Promise<CryptoKey> {
  return crypto.subtle.importKey("raw", enc.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, [
    "sign",
    "verify",
  ]);
}

/** `base64url(json).base64url(hmac)` — tamper-evident, not encrypted (store no secrets in it). */
export async function signValue(secret: string, payload: Record<string, unknown>): Promise<string> {
  const body = b64url(enc.encode(JSON.stringify(payload)));
  const sig = new Uint8Array(await crypto.subtle.sign("HMAC", await hmacKey(secret), enc.encode(body)));
  return `${body}.${b64url(sig)}`;
}

/** Verify a {@link signValue} token and its `exp` (seconds). `undefined` on any failure. */
export async function verifySignedValue(
  secret: string,
  value: string,
  nowMs: number,
): Promise<Record<string, unknown> | undefined> {
  const dot = value.indexOf(".");
  if (dot <= 0) return undefined;
  const body = value.slice(0, dot);
  try {
    const ok = await crypto.subtle.verify(
      "HMAC",
      await hmacKey(secret),
      b64urlDecode(value.slice(dot + 1)),
      enc.encode(body),
    );
    if (!ok) return undefined;
    const payload = parseJsonRecord(b64urlDecode(body));
    if (typeof payload.exp !== "number" || payload.exp * 1000 <= nowMs) return undefined;
    return payload;
  } catch {
    return undefined;
  }
}

export function parseCookies(header: string | null): Record<string, string> {
  const out: Record<string, string> = {};
  if (!header) return out;
  for (const part of header.split(";")) {
    const eq = part.indexOf("=");
    if (eq <= 0) continue;
    const k = part.slice(0, eq).trim();
    if (!(k in out)) out[k] = part.slice(eq + 1).trim();
  }
  return out;
}

export const SESSION_COOKIE = "urban_session";
export const CSRF_COOKIE = "urban_csrf";
export const CSRF_HEADER = "x-urban-csrf";
const TX_COOKIE = "urban_oidc_tx";
export const AUTH_BASE = "/app/auth";

/** Browsers drop a cookie whose `name=value` exceeds ~4096 bytes; refuse to emit one that large. */
export const MAX_COOKIE_BYTES = 4000;

/** An absolute URL path safe to use as a cookie `Path` (no `;`, controls, or dot segments), with
 *  trailing slashes trimmed (`/` stays `/`). `undefined` when unusable. */
export function safeCookiePath(v: string): string | undefined {
  if (!v.startsWith("/") || !/^[A-Za-z0-9._~!$&'()*+,=:@%/-]*$/.test(v)) return undefined;
  if (v.split("/").some((seg) => isDotSegment(seg))) return undefined;
  const trimmed = v.replace(/\/+$/, "");
  return trimmed === "" ? "/" : trimmed;
}

// Cookies are scoped to the app's PUBLIC mount path: under the console proxy the browser path
// carries a prefix (`/console/app-view/<name>/…`) the app never sees, so the path comes from config
// or the proxy's `X-Forwarded-Prefix`, falling back to `/` for a directly served app.
function cookie(name: string, value: string, opts: { maxAge: number; path: string; httpOnly?: boolean }): string {
  return [
    `${name}=${value}`,
    `Path=${opts.path}`,
    `Max-Age=${opts.maxAge}`,
    "SameSite=Lax",
    "Secure",
    ...(opts.httpOnly === false ? [] : ["HttpOnly"]),
  ].join("; ");
}

// ————————————————————————————————————————————————————————————————— responses

/** A Camunda-shaped RFC 9457 problem body (`title` is the upper-snake status name). */
export function problem(status: 401 | 403 | 400 | 502, detail: string, instance: string): HttpResponse {
  const title = { 400: "INVALID_ARGUMENT", 401: "UNAUTHORIZED", 403: "FORBIDDEN", 502: "BAD_GATEWAY" }[status];
  return {
    status,
    // RFC 9110 §15.5.2: every 401 carries a challenge naming the scheme (RFC 6750 Bearer).
    headers: status === 401 ? { "content-type": "application/problem+json", "www-authenticate": 'Bearer realm="urban"' } : { "content-type": "application/problem+json" },
    body: JSON.stringify({ type: "about:blank", title, status, detail, instance }),
  };
}

/** A path-relative URL from `reqPath` back to the app mount root, so redirects survive a reverse
 *  proxy prefix (the console's `/console/app-view/<name>`) the app never sees. */
export function relativeToRoot(reqPath: string, target: string): string {
  const depth = Math.max(0, reqPath.split("/").length - 2);
  return `${depth === 0 ? "./" : "../".repeat(depth)}${target.replace(/^\/+/, "")}`;
}

/** Accept only app-absolute paths (`/…`, re-based onto the mount root on redirect) as a post-login
 *  destination — never a scheme, a protocol-relative `//host`, or a header-splitting value. */
export function safeReturnTo(v: string | null | undefined): string | undefined {
  if (!v || !v.startsWith("/") || v.startsWith("//") || v.includes("\\") || /[\x00-\x1f\x7f]/.test(v)) return undefined;
  // A `.`/`..` segment (raw or percent-encoded) would climb out of the app's proxy mount once the
  // path is re-based relative to the callback (`/../Other/` → another app). Only the path part
  // matters; the query/fragment are not resolved as segments.
  const path = v.split(/[?#]/, 1)[0];
  if (path.split("/").some((seg) => isDotSegment(seg))) return undefined;
  // The URL parser trims surrounding whitespace (`/.. ` → `/..`) and segment checks cannot see
  // every such normalisation, so whitespace is refused outright (encode it as `%20`), and the
  // destination must provably resolve inside the mount: re-base it from a deep sentinel callback
  // and fail closed unless it lands under the sentinel mount.
  if (/\s/.test(v)) return undefined;
  const mount = "https://returnto.invalid/m/";
  let resolved: URL;
  try {
    resolved = new URL(relativeToRoot("/app/auth/callback", v), `${mount}app/auth/callback`);
  } catch {
    return undefined;
  }
  if (!resolved.href.startsWith(mount)) return undefined;
  return v;
}

/** True for a `.` or `..` path segment, including any percent-encoded spelling (`%2e`, `.%2E`, …). */
function isDotSegment(seg: string): boolean {
  return /^(?:\.|%2e){1,2}$/i.test(seg);
}

/**
 * The ONE browser-side CSRF client (double-submit, ADR 0069), inlined into every built-in HTML
 * client (pages shell, task inbox, Swagger UI) so none can drift from the server check above. It
 * wraps `fetch` so same-origin state-changing requests echo the readable `urban_csrf` cookie in the
 * `x-urban-csrf` header, and exposes the token reader as `window.__urbanCsrf`. A no-op when the
 * cookie is absent (auth disabled / bearer callers), so it is safe to inline unconditionally.
 */
export const CSRF_FETCH_JS = `(function () {
  if (window.__urbanCsrf) return;
  var csrf = function () { var m = document.cookie.match(/(?:^|;\\s*)${CSRF_COOKIE}=([^;]*)/); return m ? decodeURIComponent(m[1]) : null; };
  window.__urbanCsrf = csrf;
  // The ONE rule for attaching the token: a non-safe method to the page's own origin. Every client
  // (this fetch wrapper, Swagger UI's requestInterceptor) asks this helper, so the rule exists once.
  var csrfFor = function (target, method) {
    var url;
    try { url = new URL(String(target), document.baseURI); } catch (e) { return null; }
    var m = String(method || "GET").toUpperCase();
    if (url.origin !== location.origin || m === "GET" || m === "HEAD" || m === "OPTIONS") return null;
    return csrf();
  };
  window.__urbanCsrfFor = csrfFor;
  var orig = window.fetch.bind(window);
  window.fetch = function (input, init) {
    init = init || {};
    var req = typeof input === "string" || input instanceof URL ? null : input;
    var t = csrfFor(req ? req.url : input, init.method || (req && req.method));
    if (t) { var h = new Headers(init.headers || (req && req.headers) || undefined); h.set("${CSRF_HEADER}", t); init.headers = h; }
    return orig(input, init);
  };
})();`;

const SAFE_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);

// ————————————————————————————————————————————————————————————————— embedded (iframe) login

/** True when the browser says this navigation loads a (i)frame (`Sec-Fetch-Dest`). Issuers refuse
 *  to be framed and a cross-site frame never receives the `SameSite=Lax` login cookie, so an OIDC
 *  login must never run inside one (nano-ide#777). */
export function isFramedNavigation(req: HttpRequest): boolean {
  const dest = (req.headers.get("sec-fetch-dest") ?? "").trim().toLowerCase();
  return dest === "iframe" || dest === "frame";
}

function escapeHtml(s: string): string {
  return s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
}

/**
 * The page a framed login navigation gets instead of the issuer redirect: it breaks out of the
 * frame by navigating the TOP window to `target` (a path relative to the framed request), and —
 * because browsers may block a cross-origin frame from navigating its parent without a user
 * gesture — offers the same top-level navigation as a link (and a new-window fallback).
 */
export function frameBreakoutPage(target: string): HttpResponse {
  const href = escapeHtml(target);
  const js = JSON.stringify(target).replace(/</g, "\\u003c");
  return {
    status: 200,
    // This page exists to be rendered INSIDE the frame (it is the breakout), so it owns a framing
    // policy that lets any ancestor render it; the app-wide policy (framing.ts) honours a
    // handler-owned `frame-ancestors`. It carries no state-changing action, only top-level links.
    headers: {
      "content-type": "text/html; charset=utf-8",
      "cache-control": "no-store",
      "content-security-policy": "frame-ancestors *",
    },
    body: `<!doctype html>
<html><head><meta charset="utf-8"><title>Sign in required</title></head>
<body data-urban-frame-breakout>
<p>Sign-in cannot run inside an embedded frame.</p>
<p><a href="${href}" target="_top">Sign in</a> · <a href="${href}" target="_blank" rel="noopener">Sign in in a new window</a></p>
<script>(function () { var u = new URL(${js}, location.href).href; try { window.top.location.href = u; } catch (e) { /* blocked: the links above remain */ } })();</script>
</body></html>`,
  };
}

// ————————————————————————————————————————————————————————————————— the auth service

export interface Resolution {
  caller: Caller;
  via: "bearer" | "session" | "none";
  /** Set when a bearer credential was presented but is invalid (→ 401, never anonymous). */
  error?: string;
  /** The session's CSRF token (cookie sessions only). */
  csrf?: string;
}

export interface AuthorizeOptions {
  /** Override the config's `requireLogin` (an op guarded by its own ADR 0059 scheme passes false). */
  requireLogin?: boolean;
  /** Any-of role/group names the caller must hold. */
  requiredRoles?: readonly string[];
}

export type AuthDecision = { ok: true; caller: Caller } | { ok: false; response: HttpResponse };

export interface AuthService {
  readonly config: OidcConfig;
  readonly oidc: OidcClient;
  /** Resolve the caller (memoized per request object). */
  resolve(req: HttpRequest): Promise<Resolution>;
  /** Caller + 401 (bad/missing credential) / 403 (CSRF, role) decision for one request. */
  authorize(req: HttpRequest, opts?: AuthorizeOptions): Promise<AuthDecision>;
  /** The `/app/auth/*` routes (login, callback, logout, me). */
  routes(): Route[];
  describe(): Record<string, unknown>;
}

export interface CreateAuthOptions {
  fetch?: FetchLike;
  now?: () => number;
  log?: (level: "info" | "warn" | "error", msg: string, fields?: Record<string, unknown>) => void;
  jwksRefreshCooldownMs?: number;
  /** See {@link OidcClientOptions.jwksMaxAgeMs}. */
  jwksMaxAgeMs?: number;
  /** See {@link OidcClientOptions.jwksMaxStaleMs}. */
  jwksMaxStaleMs?: number;
  /** Deadline in ms for each issuer fetch (default {@link DEFAULT_ISSUER_FETCH_TIMEOUT_MS}). */
  fetchTimeoutMs?: number;
}

export function createAuth(config: OidcConfig, opts: CreateAuthOptions = {}): AuthService {
  const now = opts.now ?? Date.now;
  const rawFetch: FetchLike = opts.fetch ?? ((input, init) => fetch(input, init));
  const fetchFn = withFetchDeadline(rawFetch, opts.fetchTimeoutMs ?? DEFAULT_ISSUER_FETCH_TIMEOUT_MS);
  const log = opts.log ?? (() => {});
  const bearer = bearerPolicy(config);
  if (!bearer.enabled) log("warn", `OIDC bearer access is disabled: ${bearer.reason}. Browser login still works.`, {});
  const oidc = new OidcClient({
    issuer: config.issuer,
    // A disabled bearer path accepts no audience at all; browser login passes its own (the client id).
    audience: bearer.enabled ? bearer.audience : [],
    fetch: rawFetch, // OidcClient applies the same deadline itself
    fetchTimeoutMs: opts.fetchTimeoutMs,
    now,
    jwksRefreshCooldownMs: opts.jwksRefreshCooldownMs,
    jwksMaxAgeMs: opts.jwksMaxAgeMs,
    jwksMaxStaleMs: opts.jwksMaxStaleMs,
  });
  const memo = new WeakMap<HttpRequest, Promise<Resolution>>();

  const rolesFor = (groups: readonly string[]): string[] => {
    const roles = new Set<string>();
    for (const g of groups) for (const r of Object.hasOwn(config.groupRoles, g) ? config.groupRoles[g] : []) roles.add(r);
    return [...roles];
  };

  /** Build a caller from verified claims (bearer or ID token). */
  const callerFromClaims = (claims: Record<string, unknown>, human = false): Caller => {
    const username = str(claimAt(claims, config.claims.username));
    const groups = groupsFromClaim(claimAt(claims, config.claims.groups));
    const clientId = str(claims.client_id) ?? str(claims.azp);
    const user = human || username !== undefined;
    return {
      kind: user ? "user" : "client",
      username,
      // A human's subject is never presented as an OAuth client id (#676).
      clientId: clientId ?? (user ? undefined : str(claims.sub)),
      login: str(claimAt(claims, config.claims.login)),
      subject: str(claims.sub),
      groups,
      roles: rolesFor(groups),
      claims,
    };
  };

  const resolveInner = async (req: HttpRequest): Promise<Resolution> => {
    const authz = req.headers.get("authorization");
    // The scheme alone (`Bearer`, `Bearer `) is still a presented — and invalid — credential: it
    // must 401, never fall through to the session/anonymous caller.
    if (authz !== null && /^bearer(?:\s|$)/i.test(authz.trim())) {
      const token = authz.trim().replace(/^bearer\s*/i, "");
      if (token.length === 0) return { caller: ANONYMOUS_CALLER, via: "none", error: "empty bearer token" };
      if (!bearer.enabled) return { caller: ANONYMOUS_CALLER, via: "none", error: "bearer access is disabled on this app (no separate API audience is configured)" };
      try {
        return { caller: callerFromClaims(await oidc.verify(token)), via: "bearer" };
      } catch (e) {
        const reason = e instanceof AuthError ? e.message : "token could not be validated";
        if (!(e instanceof AuthError)) log("warn", "bearer token validation failed (issuer unreachable?)", { error: String(e) });
        return { caller: ANONYMOUS_CALLER, via: "none", error: reason };
      }
    }
    const raw = parseCookies(req.headers.get("cookie"))[SESSION_COOKIE];
    if (raw) {
      const s = await verifySignedValue(config.sessionSecret, raw, now());
      // A session is bound to the issuer that minted it (#676): one sharing the session secret but
      // minted against another issuer (reconfigured app, sibling app) is not this app's identity.
      if (s && isRecord(s.claims) && typeof s.csrf === "string" && sameIssuer(s.claims.iss, config.issuer)) {
        return { caller: callerFromClaims(s.claims, true), via: "session", csrf: s.csrf };
      }
    }
    return { caller: ANONYMOUS_CALLER, via: "none" };
  };

  const resolve = (req: HttpRequest): Promise<Resolution> => {
    let p = memo.get(req);
    if (!p) {
      p = resolveInner(req);
      memo.set(req, p);
    }
    return p;
  };

  const wantsHtml = (req: HttpRequest) =>
    req.method.toUpperCase() === "GET" && (req.headers.get("accept") ?? "").includes("text/html");

  const authorize = async (req: HttpRequest, o: AuthorizeOptions = {}): Promise<AuthDecision> => {
    const r = await resolve(req);
    if (r.error) return { ok: false, response: problem(401, `invalid bearer token: ${r.error}`, req.path) };
    if (r.via === "session" && !SAFE_METHODS.has(req.method.toUpperCase())) {
      const presented = req.headers.get(CSRF_HEADER);
      if (!presented || presented !== r.csrf) {
        return { ok: false, response: problem(403, `missing or invalid CSRF token (send the ${CSRF_COOKIE} cookie value in the ${CSRF_HEADER} header)`, req.path) };
      }
    }
    const required = o.requiredRoles ?? [];
    const mustLogin = (o.requireLogin ?? config.requireLogin) || required.length > 0;
    if (mustLogin && r.caller.kind === "anonymous") {
      if (wantsHtml(req)) {
        const back = encodeURIComponent(req.path + (req.query.size > 0 ? `?${req.query.toString()}` : ""));
        const loginUrl = `${relativeToRoot(req.path, `${AUTH_BASE}/login`)}?returnTo=${back}`;
        // Inside a frame the issuer redirect would be refused / lose its cookie: break out instead.
        if (isFramedNavigation(req)) return { ok: false, response: frameBreakoutPage(loginUrl) };
        // A path-relative redirect so it resolves under a proxy prefix the app never sees.
        return { ok: false, response: { status: 302, headers: { location: loginUrl } } };
      }
      return { ok: false, response: problem(401, "authentication required", req.path) };
    }
    if (!callerHasRole(r.caller, required)) {
      return { ok: false, response: problem(403, `requires one of the roles: ${required.join(", ")}`, req.path) };
    }
    return { ok: true, caller: r.caller };
  };

  /** The callback URL: configured, else derived from the (forwarded) request origin + prefix;
   *  `undefined` when a forwarded/Host header is malformed: the callback URL is derived from
   *  request headers, so each part is validated (scheme, a bare host[:port], an absolute path
   *  prefix) rather than concatenated — a hostile value must not shape the URL. */
  const redirectUriFor = (req: HttpRequest): string | undefined => {
    if (config.redirectUri) return config.redirectUri;
    const proto = req.headers.get("x-forwarded-proto")?.split(",")[0]?.trim().toLowerCase() || "http";
    const host = req.headers.get("x-forwarded-host")?.split(",")[0]?.trim() || req.headers.get("host") || "localhost";
    const rawPrefix = req.headers.get("x-forwarded-prefix")?.split(",")[0]?.trim() ?? "";
    if (proto !== "http" && proto !== "https") return undefined;
    if (!/^(?:[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*|\[[0-9A-Fa-f:.]+\])(?::\d{1,5})?$/.test(host)) return undefined;
    let prefix = "";
    if (rawPrefix !== "") {
      const p = safeCookiePath(rawPrefix);
      if (p === undefined || p.startsWith("//")) return undefined;
      prefix = p === "/" ? "" : p;
    }
    return `${proto}://${host}${prefix}${AUTH_BASE}/callback`;
  };

  /** The cookie `Path` for this request: configured, else the proxy's forwarded prefix, else `/`. */
  const cookiePathFor = (req: HttpRequest): string =>
    config.cookiePath ?? safeCookiePath(req.headers.get("x-forwarded-prefix")?.split(",")[0]?.trim() || "/") ?? "/";

  const login = async (req: HttpRequest): Promise<HttpResponse> => {
    if (isFramedNavigation(req)) {
      // Re-enter this same login URL as a top-level navigation.
      const self = `${relativeToRoot(req.path, `${AUTH_BASE}/login`)}${req.query.size > 0 ? `?${req.query.toString()}` : ""}`;
      return frameBreakoutPage(self);
    }
    let d: Discovery;
    try {
      d = await oidc.discover();
    } catch (e) {
      log("error", "OIDC discovery failed", { error: String(e) });
      return problem(502, "the identity provider is unreachable", req.path);
    }
    const state = b64url(randomBytes(16));
    const nonce = b64url(randomBytes(16));
    const verifier = b64url(randomBytes(32));
    const challenge = b64url(new Uint8Array(await crypto.subtle.digest("SHA-256", enc.encode(verifier))));
    const redirectUri = redirectUriFor(req);
    if (redirectUri === undefined) return problem(400, "malformed Host / X-Forwarded-* header", req.path);
    const returnTo = safeReturnTo(req.query.get("returnTo"));
    const tx = await signValue(config.sessionSecret, {
      state,
      nonce,
      verifier,
      redirectUri,
      returnTo,
      exp: Math.floor(now() / 1000) + 600,
    });
    const url = new URL(d.authorization_endpoint);
    url.searchParams.set("response_type", "code");
    url.searchParams.set("client_id", config.clientId);
    url.searchParams.set("redirect_uri", redirectUri);
    url.searchParams.set("scope", config.scopes.join(" "));
    url.searchParams.set("state", state);
    url.searchParams.set("nonce", nonce);
    url.searchParams.set("code_challenge", challenge);
    url.searchParams.set("code_challenge_method", "S256");
    return {
      status: 302,
      headers: {
        location: url.toString(),
        "cache-control": "no-store",
      },
      cookies: [cookie(TX_COOKIE, tx, { maxAge: 600, path: cookiePathFor(req) })],
    };
  };

  const callback = async (req: HttpRequest): Promise<HttpResponse> => {
    const txRaw = parseCookies(req.headers.get("cookie"))[TX_COOKIE];
    const tx = await verifySignedValue(config.sessionSecret, txRaw ?? "", now());
    const code = req.query.get("code");
    const state = req.query.get("state");
    if (req.query.get("error")) return problem(401, `login failed at the identity provider: ${req.query.get("error")}`, req.path);
    if (txRaw === undefined) {
      // The SameSite=Lax login cookie was not sent: the callback ran inside a frame embedded on
      // another site (or the browser drops cookies). Say so instead of a bare state mismatch.
      const where = isFramedNavigation(req)
        ? "the login completed inside a frame embedded on another site, where the browser withholds the login cookie"
        : "the browser did not send the login cookie (cookies blocked, or the login was started elsewhere)";
      return problem(400, `login transaction cookie missing: ${where}; open the app in its own window and sign in again`, req.path);
    }
    if (!tx || !code || !state || state !== tx.state || typeof tx.verifier !== "string" || typeof tx.nonce !== "string") {
      return problem(400, "invalid or expired login transaction (state mismatch)", req.path);
    }
    let claims: Record<string, unknown>;
    try {
      const d = await oidc.discover();
      const form = new URLSearchParams({
        grant_type: "authorization_code",
        code,
        redirect_uri: typeof tx.redirectUri === "string" ? tx.redirectUri : (redirectUriFor(req) ?? ""),
        client_id: config.clientId,
        code_verifier: tx.verifier,
      });
      const headers: Record<string, string> = { "content-type": "application/x-www-form-urlencoded", accept: "application/json" };
      if (config.clientSecret) {
        headers.authorization = `Basic ${btoa(`${encodeURIComponent(config.clientId)}:${encodeURIComponent(config.clientSecret)}`)}`;
      }
      const res = await fetchFn(d.token_endpoint, { method: "POST", headers, body: form.toString() });
      const body: unknown = await res.json().catch(() => undefined);
      const idToken = isRecord(body) ? str(body.id_token) : undefined;
      if (!res.ok || !idToken) {
        log("warn", "OIDC token exchange failed", { status: res.status });
        return problem(401, "the identity provider rejected the login", req.path);
      }
      claims = await oidc.verify(idToken, { audience: [config.clientId], nonce: tx.nonce });
      // OIDC Core §2: an ID token MUST carry a non-empty string subject.
      if (typeof claims.sub !== "string" || claims.sub.trim() === "") throw new AuthError("ID token has no subject");
    } catch (e) {
      if (e instanceof AuthError) return problem(401, `invalid ID token: ${e.message}`, req.path);
      log("error", "OIDC callback failed", { error: String(e) });
      return problem(502, "the identity provider is unreachable", req.path);
    }
    // Keep the cookie small and bounded: only the claims the caller model reads.
    const kept: Record<string, unknown> = {};
    for (const n of new Set(["sub", "iss", "name", "email", config.claims.username, config.claims.groups, config.claims.login])) {
      projectClaim(kept, claims, n);
    }
    const ttl = config.sessionTtlSeconds;
    const csrf = b64url(randomBytes(18));
    const session = await signValue(config.sessionSecret, { claims: kept, csrf, exp: Math.floor(now() / 1000) + ttl });
    const path = cookiePathFor(req);
    const sessionCookie = cookie(SESSION_COOKIE, session, { maxAge: ttl, path });
    if (sessionCookie.split(";", 1)[0].length > MAX_COOKIE_BYTES) {
      // The browser would silently drop it and loop back to login. Fail loudly instead — never
      // truncate the groups claim (that would silently change authorization).
      log("error", "session too large for a cookie (groups claim?)", { bytes: sessionCookie.length });
      return problem(400, "the signed-in identity is too large for a session cookie (too many groups); use a bearer token or narrow the groups claim at the issuer", req.path);
    }
    const caller = callerFromClaims(kept);
    log("info", "user signed in", { username: caller.username, groups: caller.groups.length });
    return {
      status: 302,
      headers: {
        // `returnTo` is an APP path (no proxy prefix): re-base it relative to the callback so it
        // resolves under the console proxy prefix too.
        location: relativeToRoot(req.path, typeof tx.returnTo === "string" ? tx.returnTo : "/"),
        "cache-control": "no-store",
      },
      cookies: [
        sessionCookie,
        cookie(CSRF_COOKIE, csrf, { maxAge: ttl, path, httpOnly: false }),
        cookie(TX_COOKIE, "", { maxAge: 0, path }),
      ],
    };
  };

  const logout = async (req: HttpRequest): Promise<HttpResponse> => {
    const decision = await authorize(req, { requireLogin: false });
    if (!decision.ok) return decision.response;
    let redirect = relativeToRoot(req.path, "/");
    try {
      const d = await oidc.discover();
      if (d.end_session_endpoint) redirect = d.end_session_endpoint;
    } catch {
      // Logging out locally must not depend on the issuer being reachable.
    }
    return {
      status: 200,
      headers: {
        "content-type": "application/json",
        "cache-control": "no-store",
      },
      cookies: [
        cookie(SESSION_COOKIE, "", { maxAge: 0, path: cookiePathFor(req) }),
        cookie(CSRF_COOKIE, "", { maxAge: 0, path: cookiePathFor(req), httpOnly: false }),
      ],
      body: JSON.stringify({ redirect }),
    };
  };

  const me = async (req: HttpRequest): Promise<HttpResponse> => {
    const r = await resolve(req);
    if (r.error) return problem(401, `invalid bearer token: ${r.error}`, req.path);
    const { claims: _claims, ...caller } = r.caller;
    return {
      status: 200,
      headers: { "content-type": "application/json", "cache-control": "no-store" },
      body: JSON.stringify({ caller, loginUrl: relativeToRoot(req.path, `${AUTH_BASE}/login`) }),
    };
  };

  return {
    config,
    oidc,
    resolve,
    authorize,
    routes: () => [
      { method: "GET", path: `${AUTH_BASE}/login`, source: "auth", handler: login },
      { method: "GET", path: `${AUTH_BASE}/callback`, source: "auth", handler: callback },
      { method: "POST", path: `${AUTH_BASE}/logout`, source: "auth", handler: logout },
      { method: "GET", path: `${AUTH_BASE}/me`, source: "auth", handler: me },
    ],
    describe: () => ({
      oidc: {
        issuer: config.issuer,
        clientId: config.clientId,
        audience: config.audience,
        bearer: bearer.enabled ? "enabled" : "disabled",
        requireLogin: config.requireLogin,
        groupRoles: config.groupRoles,
        sessionSecret: config.sessionSecretEphemeral ? "ephemeral" : "configured",
      },
    }),
  };
}
