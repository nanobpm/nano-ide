# ADR 0069 — App-side auth: Urban as an OIDC relying party on the engine's issuer

Status: Accepted
Date: 2026-12-10
Relates to: ADR 0028 (the manifest `security` block), ADR 0058/0059 (one HTTP surface, OpenAPI
operations and their apiKey hook secrets), ADR 0067 (runtime-served MCP surface).
Repo: nanobpm/nano-ide (`packages/urban`). Issue: https://github.com/nanobpm/nano-ide/issues/673.
First consumer: nanobpm/nano-workforce (multi-player Workforce,
https://github.com/nanobpm/nano-workforce/issues/1189).

## Context

An Urban app serves its own HTTP port. The Nano console's App-View proxy only forwards to it and
injects no auth ("the app authenticates itself"). Until now Urban had no notion of a caller: an
operation delegate got `{ req, params, query, body }`, the only auth was ADR 0059's
apiKey/shared-secret check, and apps took "who did this" from the request body (nwf's escalation
answer defaulted `body.operator` to `"operator"`). Anyone who can reach the port can claim any
identity.

## Decision

**Urban is an OIDC relying party on the same issuer the engine trusts** (e.g. Dex or Keycloak with
a GitHub connector). The app's caller is therefore the same principal the engine authorizes: no
second identity system, no GitHub OAuth app per Urban app.

Implementation: `packages/urban/src/runtime/core/modules/auth.ts` (host-agnostic: WebCrypto +
`fetch`, no `node:*`).

### Configuration (disabled by default)

The manifest's existing ADR 0028 `security` block carries it — `mode: "oidc"` and a
`providers[]` entry of `type: "oidc"` — overlaid by env:

| manifest (`security.providers[type=oidc]`) | env override               | default                                  |
| ------------------------------------------ | -------------------------- | ---------------------------------------- |
| `issuer`                                   | `URBAN_OIDC_ISSUER`        | — (required to enable)                   |
| `clientId`                                 | `URBAN_OIDC_CLIENT_ID`     | — (required to enable)                   |
| `clientSecret` (an `${ENV}` template)      | `URBAN_OIDC_CLIENT_SECRET` | none (public client, PKCE only)          |
| `audience` (the API audience, ≠ `clientId`) | `URBAN_OIDC_AUDIENCE`      | none — bearer access disabled (#776)     |
| `scopes`                                   | `URBAN_OIDC_SCOPES`        | `openid profile email groups`            |
| `redirectUri`                              | `URBAN_OIDC_REDIRECT_URI`  | derived from the (forwarded) request     |
| —                                          | `URBAN_SESSION_SECRET`     | ephemeral random key (warned at boot)    |
| `cookiePath`                               | `URBAN_SESSION_COOKIE_PATH`| `X-Forwarded-Prefix`, else `/`           |
| `claims.{username,groups,login}`           | —                          | `preferred_username`, `groups`, username |
| `groupRoles` (group → role or role list)   | —                          | `{}`                                     |
| `requireLogin`                             | —                          | `true`                                   |
| `sessionTtlSeconds`                        | —                          | 8 h                                      |

With no issuer and no client id configured, the module is not mounted: every caller is
`anonymous`, nothing is gated, and behaviour is byte-for-byte unchanged (zero-config). A manifest
that **declares** OIDC (`mode: "oidc"` or an oidc provider) but lacks the issuer or client id fails
at `start()` — fail closed rather than silently serve an app its author meant to protect. Secrets
are never logged or echoed (`inspect()` reports only `sessionSecret: "configured" | "ephemeral"`).

### Credentials

1. **Bearer** — `Authorization: Bearer <jwt>` is verified against the issuer's JWKS (from OpenID
   discovery): signature (RS/PS/ES 256–512, EdDSA; never `none` or `HS*`), `iss`, `aud`, `exp`,
   `nbf`, 60 s skew. The JWKS is cached (10 min) and an unknown `kid` triggers one refetch,
   rate-limited (30 s) — key rotation without an issuer round-trip per request. If a refresh
   fails during an issuer outage, the expired set keeps verifying known keys for at most 1 h past
   expiry (`jwksMaxStaleMs`), then fails closed; an unknown `kid` always fails closed. An **invalid**
   bearer is a 401, never a silent fallback to anonymous. This covers machine callers (CLI,
   workers, MCP via client-credentials) and requests through the console proxy, which forwards
   `Authorization`/`Cookie` unchanged.
   Bearer tokens must carry the app's own **API audience** — see "Bearer audience policy" below.
2. **Browser session** — authorization code + PKCE (S256) with `state` and `nonce`:
   `GET /app/auth/login` → issuer → `GET /app/auth/callback` (code exchange, ID-token verification)
   → a session cookie `urban_session`: HMAC-SHA256-signed, `HttpOnly; Secure; SameSite=Lax;
   Path=<mount>`, holding a bounded claim subset (a session that would exceed ~4 KB fails the
   login with an explicit 400 rather than being truncated) and a CSRF token. `POST /app/auth/logout` clears it and
   returns the issuer's `end_session_endpoint`; `GET /app/auth/me` returns the caller.
   **CSRF**: a cookie-authenticated request with a state-changing method must echo the readable
   `urban_csrf` cookie in the `x-urban-csrf` header (double submit) — else 403. Bearer requests are
   exempt (a browser never attaches them ambiently).

### Bearer audience policy (issue #776)

The issuer mints the browser login's **ID token** with `aud` = the client id. If the bearer path
also accepted the client id (the original default), any ID token issued to this app — for example
one leaked from a browser — authenticated as `Authorization: Bearer …`. The bearer path cannot
tell ID tokens and access tokens apart by shape: Dex issues access tokens that look exactly like
ID tokens (no RFC 9068 `typ: at+jwt`). So the distinction is made by **audience**:

- Bearer access requires an explicitly configured `audience` (`URBAN_OIDC_AUDIENCE` or
  `security.providers[].audience`) that **differs from the client id**. There is no default.
- With **no audience configured**, or a list that **contains the client id** (alone or mixed
  with other audiences), bearer access is **disabled**: every `Authorization: Bearer` request is
  a 401 and the app logs one startup warning naming the setting to fix
  (`OIDC bearer access is disabled: …`). `inspect()` reports `bearer: "enabled" | "disabled"`.
- **Browser login is unaffected** in every case: the callback validates its ID token against the
  client id (with the login's `nonce`), independently of `audience`.
- There is deliberately **no switch** restoring the old client-id default.
- **No `nonce` rule on the bearer path.** Rejecting bearer tokens that carry a `nonce` was
  considered and left out: a real Dex puts the authorization request's `nonce` into the **access
  token** of an authorization-code login too (verified against Dex while implementing #776), so the
  rule would reject legitimate Dex access tokens. The audience rule alone already rejects the
  ID tokens this app's login receives.

The single implementation is `bearerPolicy()` in `auth.ts`; the runtime check and the startup
message both derive from it.

**Issuer setup.** With Dex, register the API as its own client and let callers request it as a
cross-client audience (scope `audience:server:client_id:<api-client>`; the API client lists the
callers in `trustedPeers`). The token's `aud` then contains the API client id. Keycloak: add an
audience mapper (or client scope) that puts the API audience in access tokens. See
[`../examples/oidc-dex-github.md`](../examples/oidc-dex-github.md).

**Migrating** an app that relied on the old default (bearer tokens with `aud` = the client id):

1. Register an API audience at the issuer (for Dex, a client such as `workforce-api` whose
   `trustedPeers` lists your machine clients).
2. Set `URBAN_OIDC_AUDIENCE=workforce-api` (or `security.providers[].audience`), and remove the
   client id from any existing list.
3. Have machine callers request that audience (Dex: add
   `audience:server:client_id:workforce-api` to the token request's `scope`).

All redirects are path-relative to the app mount root so they survive the console proxy prefix
(`/console/app-view/<name>/…`) the app never sees. Cookies are scoped to the app's public mount (`cookiePath`, else the proxy's
`X-Forwarded-Prefix`, else `/`) so apps behind one host never share or overwrite each other's
session, CSRF or login-transaction cookies. `returnTo` accepts only app-absolute paths (no scheme,
no `//host`, no CR/LF, no raw or percent-encoded `.`/`..` segment). Every built-in browser client
(pages shell, task inbox, Swagger UI) inlines the one shared CSRF fetch client.

### `caller` in handler context

```ts
interface Caller {
  kind: "user" | "client" | "anonymous";
  username?: string; clientId?: string; login?: string; subject?: string;
  groups: string[]; roles: string[]; claims: Record<string, unknown>;
}
```

A token carrying the username claim is a `user`; one without it (client credentials) is a
`client` (`client_id` / `azp` / `sub`). `roles` are derived from `groups` via `groupRoles`.
Claim names may be namespaced (`https://example.com/groups`, an exact key wins) or a dotted
path into nested objects (`realm_access.groups`). The groups claim may be an array of strings, a
single space/comma-separated string, or an array of `{ name }` objects; any other shape or an
unmapped group just yields no roles — never a rejected login.
Operation delegates get `input.caller`, action handlers get `input.caller`, and MCP tool calls —
which are reconstructed into the operation's HTTP request with the MCP connection's headers
forwarded — resolve the same caller through the same dispatcher. **An app never reads identity
from the body again.**

### Gating

* Every surface route (pages, actions, docs, MCP, `/app/agent`) is behind the gate when
  `requireLogin` is on: 401 (Camunda-shaped `application/problem+json`, `title: "UNAUTHORIZED"`)
  for data requests, a 302 to login for HTML navigations. The page runtime wraps `fetch` to send
  the CSRF header and to navigate to login on a 401, and shows the signed-in user with a sign-out
  button.
* The OpenAPI dispatcher gates **per operation**: an op guarded by its own ADR 0059 scheme (a hook
  secret a machine presents) needs no login; `x-urban-required-role: <role> | [roles]` requires
  any of the roles (or groups) — 401 when anonymous, 403 (`title: "FORBIDDEN"`) when lacking.
  With auth disabled the role gate is not enforced (zero-config allows everything).
* Never gated: `/healthz`, `/app/auth/*`, and trigger routes (they carry their own hook secrets).
  The pages root catch-all declines rather than denies so it cannot shadow them.

### Embedded apps (iframes) and the framing policy (nano-ide#777)

* **Login never runs inside a frame.** Issuers refuse to be framed, and a frame embedded on another
  site never receives the `SameSite=Lax` login-transaction cookie. A navigation the browser marks
  as a frame load (`Sec-Fetch-Dest: iframe|frame`) that would go to login — the gate's HTML
  redirect, or `/app/auth/login` itself — instead gets a small break-out page that navigates the
  top window to the login URL, with `target="_top"` / new-window links as the fallback when the
  browser blocks a cross-origin frame from navigating its parent. A callback that arrives without
  the transaction cookie fails with an explicit 400 (`login transaction cookie missing: …`) naming
  the cross-site-frame cause rather than a bare state mismatch.
* **Framing policy.** With auth enabled, every `text/html` response (pages shell, inbox, Swagger
  UI) carries `Content-Security-Policy: frame-ancestors 'self'` (plus
  `X-Frame-Options: SAMEORIGIN`): the console embeds apps through its same-origin proxy; every
  other site is denied. `URBAN_CONSOLE_ORIGIN` / `security.consoleOrigin` adds a console served
  from another origin; `URBAN_FRAME_ANCESTORS` / `security.frameAncestors` replaces the list
  (bare http(s) origins, `'self'`, or `'none'`, which also sends `X-Frame-Options: DENY`). A
  malformed source or value type fails `start()`. A response that sets its own `frame-ancestors`
  is left untouched (with any `X-Frame-Options` it chose); the break-out page uses this to send
  `frame-ancestors *` — it must render inside the frame to do its job, and carries only top-level
  sign-in links, no state-changing action. Without auth the policy applies only when configured, so
  zero-config apps framed by a local host are unchanged.

## Consequences

* Apps get a verified identity with one manifest block and a client registration at the issuer.
* Session cookies are signed, not encrypted: they hold only non-secret claims. Without
  `URBAN_SESSION_SECRET` sessions end on restart and do not work across replicas.
* `HttpResponse` gained `cookies?: string[]` (one `Set-Cookie` per entry) — a header map cannot
  carry repeated headers; both host adapters emit it.
* Out of scope: local username/password (`mode: "local"`), refresh tokens (sessions are bounded
  by `sessionTtlSeconds`; the user logs in again), and enforcing ADR 0028 `rules.surfaces/actions`
  (the role model here is the substrate for that).
