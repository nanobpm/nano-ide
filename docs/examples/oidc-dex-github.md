# Example — sign in to an Urban app with GitHub through Dex

> ADR: [`../adr/0069-app-side-oidc-auth.md`](../adr/0069-app-side-oidc-auth.md). Issue:
> https://github.com/nanobpm/nano-ide/issues/673.

The app trusts **the same Dex issuer the engine trusts**; Dex federates GitHub. GitHub org/team
membership arrives as the `groups` claim (`<org>:<team>`), and the GitHub login as
`preferred_username`.

## 1. Dex

```yaml
# dex.yaml (excerpt)
issuer: https://dex.example.com
connectors:
  - type: github
    id: github
    name: GitHub
    config:
      clientID: $GITHUB_CLIENT_ID          # one GitHub OAuth app for Dex — not one per Urban app
      clientSecret: $GITHUB_CLIENT_SECRET
      redirectURI: https://dex.example.com/callback
      orgs:
        - name: acme
          teams: [ops, dev]                # → groups: ["acme:ops", "acme:dev"]
      teamNameField: slug
      useLoginAsID: true                   # sub/preferred_username = the GitHub login
staticClients:
  - id: workforce                          # the Urban app (browser login)
    name: Nano Workforce
    secretEnv: WORKFORCE_OIDC_SECRET
    redirectURIs:
      - https://workforce.example.com/app/auth/callback
      # behind the Nano console proxy:
      - https://nano.example.com/console/app-view/Workforce/app/auth/callback
  - id: workforce-worker                   # a machine caller (client-credentials)
    name: Workforce worker
    secretEnv: WORKFORCE_WORKER_SECRET
```

## 2. The app manifest

```jsonc
// nano.app.json (excerpt)
"security": {
  "mode": "oidc",
  "providers": [
    {
      "id": "dex",
      "type": "oidc",
      "issuer": "${URBAN_OIDC_ISSUER:-https://dex.example.com}",
      "clientId": "workforce",
      "clientSecret": "${WORKFORCE_OIDC_SECRET}",
      "scopes": ["openid", "profile", "email", "groups"],
      "claims": { "username": "preferred_username", "groups": "groups", "login": "preferred_username" },
      "groupRoles": { "acme:ops": ["operator"], "acme:dev": ["viewer"] }
    }
  ]
}
```

Environment:

```sh
URBAN_SESSION_SECRET=$(openssl rand -base64 32)   # stable across restarts/replicas
# Accept machine tokens minted for the worker client too:
URBAN_OIDC_AUDIENCE="workforce workforce-worker"
# Behind a proxy that does not send X-Forwarded-* headers, pin the callback:
# URBAN_OIDC_REDIRECT_URI=https://nano.example.com/console/app-view/Workforce/app/auth/callback
```

## 3. Use the caller

```ts
// operations/completeUserTask.ts
export default defineOperation("completeUserTask", async ({ caller, body }, app) => {
  // Identity comes from the verified session/token — never from the body.
  await app.engine.completeUserTask(body.userTaskKey, { answeredBy: caller.login ?? caller.username });
  return { status: 204 };
});
```

Gate an operation on a role (or a group) in the OpenAPI spec:

```yaml
/escalations/{key}/answer:
  post:
    operationId: completeUserTask
    x-urban-required-role: operator      # 401 when anonymous, 403 without the role
```

## 4. Machine callers

```sh
TOKEN=$(curl -s -u workforce-worker:$WORKFORCE_WORKER_SECRET \
  -d grant_type=client_credentials -d scope=openid \
  https://dex.example.com/token | jq -r .access_token)
curl -H "Authorization: Bearer $TOKEN" https://workforce.example.com/app/api/escalations
```

A token without a `preferred_username` is a `client` caller (`caller.clientId`). Dex supports the
client-credentials grant in recent releases; Keycloak service accounts work the same way.
