// A mock OIDC issuer for the auth tests (ADR 0069): discovery, a rotatable JWKS, an authorization
// endpoint stand-in, and a PKCE-checking token endpoint — served over a real `node:http` port so
// the runtime exercises its genuine `fetch` path.

import * as http from "node:http";
import { b64url } from "./core/modules/auth.ts";

const enc = new TextEncoder();

export interface SigningKey {
  kid: string;
  privateKey: CryptoKey;
  jwk: JsonWebKey & { kid: string; alg: string; use: string };
}

export async function makeRsaKey(kid: string): Promise<SigningKey> {
  const pair = await crypto.subtle.generateKey(
    { name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" },
    true,
    ["sign", "verify"],
  );
  const pub = await crypto.subtle.exportKey("jwk", pair.publicKey);
  return { kid, privateKey: pair.privateKey, jwk: { kty: "RSA", n: pub.n, e: pub.e, kid, alg: "RS256", use: "sig" } };
}

/** Sign `claims` as an RS256 compact JWS with `key` (header overridable for negative tests). */
export async function signJwt(
  key: SigningKey,
  claims: Record<string, unknown>,
  header: Record<string, unknown> = {},
): Promise<string> {
  const h = b64url(enc.encode(JSON.stringify({ alg: "RS256", typ: "JWT", kid: key.kid, ...header })));
  const p = b64url(enc.encode(JSON.stringify(claims)));
  const sig = new Uint8Array(await crypto.subtle.sign("RSASSA-PKCS1-v1_5", key.privateKey, enc.encode(`${h}.${p}`)));
  return `${h}.${p}.${b64url(sig)}`;
}

export interface MockIssuer {
  readonly url: string;
  /** The keys currently published at the JWKS endpoint (mutable: rotate by reassigning). */
  keys: SigningKey[];
  /** The key the token endpoint signs ID tokens with. */
  signer: SigningKey;
  /** Claims the next ID token carries (iss/aud/exp/nonce are filled in). */
  userClaims: Record<string, unknown>;
  readonly jwksFetches: number;
  /** Issue an authorization code for a captured `/authorize` redirect (stands in for the user
   *  logging in at the IdP). Returns the code the callback will exchange. */
  approve(authorizeUrl: string): string;
  close(): Promise<void>;
}

interface PendingCode {
  clientId: string;
  redirectUri: string;
  challenge: string;
  nonce: string;
}

export async function startMockIssuer(opts: { clientId: string; clientSecret?: string }): Promise<MockIssuer> {
  const first = await makeRsaKey("k1");
  const codes = new Map<string, PendingCode>();
  let jwksFetches = 0;
  let base = "";
  const state: { keys: SigningKey[]; signer: SigningKey; userClaims: Record<string, unknown> } = {
    keys: [first],
    signer: first,
    userClaims: {},
  };
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", base);
    const send = (status: number, body: unknown) => {
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(body));
    };
    if (url.pathname === "/.well-known/openid-configuration") {
      return send(200, {
        issuer: base,
        authorization_endpoint: `${base}/authorize`,
        token_endpoint: `${base}/token`,
        jwks_uri: `${base}/keys`,
        end_session_endpoint: `${base}/logout`,
      });
    }
    if (url.pathname === "/keys") {
      jwksFetches++;
      return send(200, { keys: state.keys.map((k) => k.jwk) });
    }
    if (url.pathname === "/token" && req.method === "POST") {
      let raw = "";
      for await (const chunk of req) raw += chunk;
      const form = new URLSearchParams(raw);
      if (opts.clientSecret) {
        const expected = `Basic ${btoa(`${opts.clientId}:${opts.clientSecret}`)}`;
        if (req.headers.authorization !== expected) return send(401, { error: "invalid_client" });
      }
      const pending = codes.get(form.get("code") ?? "");
      if (!pending) return send(400, { error: "invalid_grant" });
      codes.delete(form.get("code") ?? "");
      const verifier = form.get("code_verifier") ?? "";
      const challenge = b64url(new Uint8Array(await crypto.subtle.digest("SHA-256", enc.encode(verifier))));
      if (challenge !== pending.challenge || form.get("redirect_uri") !== pending.redirectUri) {
        return send(400, { error: "invalid_grant", error_description: "PKCE or redirect_uri mismatch" });
      }
      const now = Math.floor(Date.now() / 1000);
      const idToken = await signJwt(state.signer, {
        iss: base,
        aud: pending.clientId,
        sub: "user-1",
        iat: now,
        exp: now + 300,
        nonce: pending.nonce,
        ...state.userClaims,
      });
      return send(200, { access_token: "opaque", token_type: "Bearer", id_token: idToken });
    }
    send(404, { error: "not found" });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  const addr = server.address();
  if (addr === null || typeof addr === "string") throw new Error("mock issuer did not bind a TCP port");
  base = `http://127.0.0.1:${addr.port}`;
  return {
    url: base,
    get keys() {
      return state.keys;
    },
    set keys(k) {
      state.keys = k;
    },
    get signer() {
      return state.signer;
    },
    set signer(k) {
      state.signer = k;
    },
    get userClaims() {
      return state.userClaims;
    },
    set userClaims(c) {
      state.userClaims = c;
    },
    get jwksFetches() {
      return jwksFetches;
    },
    approve(authorizeUrl) {
      const u = new URL(authorizeUrl);
      const code = `code-${codes.size + 1}-${Math.random().toString(36).slice(2)}`;
      codes.set(code, {
        clientId: u.searchParams.get("client_id") ?? "",
        redirectUri: u.searchParams.get("redirect_uri") ?? "",
        challenge: u.searchParams.get("code_challenge") ?? "",
        nonce: u.searchParams.get("nonce") ?? "",
      });
      return code;
    },
    close: () => new Promise<void>((r) => server.close(() => r())),
  };
}
