# `@nanobpm/urban`

Build and run **code-first apps on Nano** — the runtime, the derivation toolkit,
and the `urban` CLI in one package, on **Node or Deno**.

An Urban app is a directory with a `nano.app.json` manifest that declares its
processes, forms, datasources, workers, HTTP surfaces and triggers. This package
brings it to life and gives you a library API to embed or extend it. Author your
durable processes in code with [`@nanobpm/workflow`](../workflow)
(`defineFlow`) — re-exported from here for convenience.

## Install

```bash
npm i -g @nanobpm/urban      # install the `urban` command
# or run without installing:
npx @nanobpm/urban new my-app
# or on Deno:
deno run -A npm:@nanobpm/urban run
```

Requires Node ≥ 22.6 or Deno. It ships as compiled JavaScript with `.d.ts` type
declarations: Node can't strip types under `node_modules`, so the published package
carries `dist/` and needs no build step or `--experimental-strip-types` flag to run.
Deno users can still import the TypeScript source directly via the `./source` export.

## The `urban` CLI

| Command | What it does |
|---|---|
| `urban new <name>` | scaffold a new app in a new directory |
| `urban check` | validate the app's `nano.app.json` manifest, its `*.page.json` layout props, and its OpenAPI spec (structure against the OpenAPI 3.0/3.1 meta-schema, local `$ref`s, coherence lints) |
| `urban gen` | generate the `nano-generated/` artifacts (migrations, worker I/O) |
| `urban gen --check` | fail if the generated artifacts are out of date (a CI drift gate) |
| `urban run` | generate, then run the app — starts its workers and serves its surfaces |
| `urban dev` | run the app (hot-reload is not yet implemented) |
| `urban deploy` | deploy the app's models to the engine, then exit |
| `urban data` | DB-manager op gateway: one JSON request on stdin, one JSON reply on stdout |
| `urban data --serve` | long-lived DB-manager gateway speaking NDJSON (see below) |

### Options

| Flag | Purpose | Default |
|---|---|---|
| `--root <dir>` | app directory | `.` |
| `--manifest <file>` | manifest filename | `nano.app.json` |
| `--port <n>` | HTTP port for surfaces and triggers (integer 0–65535) | `$PORT` or `8090` |
| `-h`, `--help` | show help | |
| `-v`, `--version` | print the version | |

The engine address comes from `$CAMUNDA_REST_ADDRESS` (default
`http://localhost:8080/v2`). Transport comes from `$CAMUNDA_TRANSPORT` (default
`auto`): the oca-js (`@camunda8/orchestration-cluster-api`) client upgrades job
serving to Falcon on a Nano server and falls back to REST elsewhere. Set it to
`rest` or `falcon` to pin a specific worker transport. Credentials come from
`$CAMUNDA_TOKEN` (bearer) or the oca-js auth settings (`$CAMUNDA_AUTH_STRATEGY`,
`$CAMUNDA_BASIC_AUTH_USERNAME`/`_PASSWORD`, `$CAMUNDA_CLIENT_ID`/`_SECRET`,
`$CAMUNDA_OAUTH_URL`, …); the Falcon upgrade carries the same auth as REST for
every strategy. Each worker logs the transport it actually selected
(`worker <type> transport: falcon|rest`, a REST fallback at `warn`).

### `urban data --serve` — the long-lived data gateway

`urban data` answers one request and exits, so a caller pays a process start-up
per op. `urban data --serve` keeps one worker alive and speaks newline-delimited
JSON:

- **Request** — one JSON object per stdin line: the usual `urban data` request
  (`{ op, source?, sql?, params?, statements? }`) plus an `id` of the caller's
  choosing (string or number).
- **Response** — one JSON object per stdout line, echoing the `id`:
  `{ "id": …, "ok": true, …result }` or `{ "id": …, "ok": false, "error": "…" }`.
  Requests are handled sequentially, so responses come back in request order.
- **Errors never crash the worker** — a failed op is an `ok: false` response; an
  unparseable line (or a non-object) gets `{ "id": null, "ok": false, "error": "bad request: …" }`.
  Blank lines are ignored.
- **Lifecycle** — the process exits 0 when stdin reaches EOF.

```sh
$ printf '%s\n' '{"id":1,"op":"sources"}' '{"id":2,"op":"query","sql":"SELECT 1 AS x"}' | urban data --serve
{"id":1,"ok":true,…}
{"id":2,"ok":true,…}
```

### Network bind interface

By default an app's HTTP server binds to **loopback only** (`127.0.0.1`) — secure
by default, so surfaces, triggers and capability hooks are unreachable from other
machines. To make the app reachable from other hosts on the LAN (e.g. a
distributed worker fleet), opt in with the app-level `network.bind` manifest
setting:

```jsonc
// nano.app.json
{
  "network": { "bind": "loopback" }  // default — 127.0.0.1, refuses off-box connections
  // "network": { "bind": "all" }    // 0.0.0.0 — reachable across the LAN
}
```

| `network.bind` | Bind address | Reachability |
|---|---|---|
| `"loopback"` (default) | `127.0.0.1` | this machine only |
| `"all"` | `0.0.0.0` | every interface / the LAN |

Ops can override the manifest at deploy time with the `URBAN_BIND` environment
variable (`URBAN_BIND=all` or `URBAN_BIND=loopback`); a valid value wins over the
manifest, the manifest stays the declarative default. Binding to all interfaces
emits a startup `warn` log because it exposes the app off-box.

> **Security:** binding to all interfaces exposes the app's token-gated capability
> hooks on the LAN. Any LOCAL-mode "well-known localhost" credential (e.g. the
> agentic channel's LOCAL mode) must **not** be served on a non-loopback bind — a
> consumer that mints one must gate it on a loopback bind.


### A typical session

```bash
urban new invoices && cd invoices
urban gen        # generate nano-generated/
urban check      # validate the manifest and the OpenAPI spec
urban run        # start workers and serve surfaces
```

## Library API

Everything the CLI does is available programmatically. Import the whole surface
from `@nanobpm/urban`, or the focused subpaths `@nanobpm/urban/runtime`,
`@nanobpm/urban/toolkit`, and `@nanobpm/urban/effect`.

An editor that runs in a browser can import `@nanobpm/urban/openapi`, which uses no
Node module. `specFindings(text)` returns the messages `urban check` reports for an
OpenAPI spec; `parseSpec` and `specIssues` return the parsed document and the
structured issues.

### Runtime — run an app

```ts
import { runFromEnv } from "@nanobpm/urban";

const app = await runFromEnv();          // reads ./nano.app.json and the environment
console.log(app.inspect());              // { app, name, httpPort, ... }
```

`runFromEnv` reads the engine address and transport from the environment, starts
the app (validate → deploy → provision datasources → start workers → serve
surfaces and webhook + cron triggers), and installs SIGINT/SIGTERM handlers for a
graceful shutdown. For full control, assemble the pieces yourself:

```ts
import { createUrbanApp, selectHost, createNanoSdkEngineClient } from "@nanobpm/urban";

const host = selectHost();                       // picks the Node or Deno adapter
const engine = await createNanoSdkEngineClient({
  restAddress: process.env.CAMUNDA_REST_ADDRESS!,
  transport: process.env.CAMUNDA_TRANSPORT,      // "auto" (default) | "rest" | "falcon" | "embedded"
});
const app = await createUrbanApp({ host, engine, root: "." });
await app.start();
// ... later:
await app.stop();                                // releases workers, server, datasources
```

The runtime has a single engine client, `SdkEngineClient`, backed by one oca-js
(`@camunda8/orchestration-cluster-api`) client (a direct dependency). `createOcaEngineClient`
selects the job-worker transport via `CAMUNDA_TRANSPORT` (oca-js `CAMUNDA_WORKER_TRANSPORT`):
`auto` (default) upgrades to Falcon on a Nano server and falls back to REST elsewhere. An app
can inject its own oca-js client with no glue:
`createOcaEngineClient({ restAddress, client: createCamundaClient({ config }) })`. The
nano-sdk-era names (`createNanoSdkEngineClient`, `NanoSdkClient`, …) remain as deprecated
aliases for one minor release.

### Failing a job: throw, retry later, or model a timer

A worker handler has three ways to not complete a job — pick by the failure's nature:

| Situation | Do this | Effect |
|---|---|---|
| A bug or permanent error | `throw new Error(...)` | Fails the job; the engine re-activates it immediately and spends a retry each time (incident when the budget runs out). |
| A modelled business outcome | `throw new BpmnError(code)` | Routed to an error boundary/event; no retry. |
| An external dependency with a **known recovery time** (rate-limit window, maintenance) | `throw new RetryLaterError(msg, { retryAt })` | `FailJob` with `retryBackOff = retryAt − now` (capped at 2h) and the **current** retries — no retry is spent. |
| The process must race the wait against an escalation / SLA | Model a BPMN timer | The wait is visible and interruptible in the model. |

```ts
import { RetryLaterError } from "@nanobpm/urban/runtime";

throw new RetryLaterError("GitHub GraphQL quota exhausted", {
  retryAt: new Date(resetEpochSeconds * 1000), // or: backoffMs: 60_000
  // consumeRetry: true,       // spend a retry anyway (default false)
  // maxTotalMs: 6 * 3600_000, // bounded total (default 24h)
});
```

The check is structural: any thrown error carrying `retryAt: Date` (or a finite `backoffMs`) qualifies,
so an app's own error class needs no Urban import. The total is bounded: the first retry-later stamps a
deadline in the job-local variable `urbanRetryLaterUntil`; once it passes, a retry-later fails the job
normally (spending retries), so a permanently down dependency still ends in an incident. The
urban-testkit WASM engine honours the back-off on its virtual clock (`engine.advanceTime`), so
"fails during the window → succeeds after reset, no incident" is deterministic to test.

> **Transport caveat:** the Falcon transport (selected by the default `CAMUNDA_TRANSPORT=auto`
> on a Nano server) is not relied on to forward `retryBackOff`. Preserving retries there would re-activate the job
> immediately in a hot loop, so on any transport other than `rest` a retry-later **fails closed** to a
> normal, retry-consuming failure. Set `CAMUNDA_TRANSPORT=rest` to get back-off without spending
> retries (or pass `retryBackOff: true` to `createOcaEngineClient` once your transport forwards it).

### Structured logging

Every worker handler and API route delegate receives an `AppApi` whose `log` is a
level-tagged structured logger (ADR 0061):

```ts
app.log.info("charge captured", { amount, currency });
app.log.warn("retrying", { attempt });
app.log.error("charge failed", { code });
app.log.debug("gateway response", { raw });   // hidden unless URBAN_LOG_LEVEL=debug

const orderLog = app.log.child({ orderId });    // bind context for a scope
orderLog.info("shipped");                        // every line carries orderId
```

The runtime **auto-correlates**: a worker handler's `app.log` is pre-bound to
`{ jobKey, jobType, processInstanceKey, elementId }` and a route delegate's to
`{ method, path, operationId }`, so every line you emit is tied to its job/request
for free.

The `UrbanApp` handle returned by `runFromEnv`/`createUrbanApp` also carries an
app-level `app.log` (no per-request correlation) for the entrypoint's boot/shutdown
lines:

```ts
const app = await runFromEnv();
app.log.info("started", { httpPort: app.httpPort });
```

Records are written as **NDJSON** — one JSON object per line,
`{"ts":…,"level":…,"msg":…, …fields}` — with `warn`/`error` on stderr and
`debug`/`info` on stdout. `URBAN_LOG_LEVEL` (default `info`) sets the minimum level.

> **Custom hosts:** the `HostContext.log` sink now accepts `"debug"` in addition to
> `"info" | "warn" | "error"`. A custom host that typed `log` with the narrower union must add a
> `"debug"` branch to keep satisfying the contract — a breaking change for that surface only.

### Toolkit — derive artifacts (`urban gen`)

```ts
import { runGen, createNodeGenIO } from "@nanobpm/urban";

const io = createNodeGenIO();
await runGen({ root: ".", io });                 // writes nano-generated/
const { drift } = await runGen({ root: ".", io, check: true });  // CI drift gate
```

Each deriver is a pure `(input) → artifacts` function you can also call directly:

| Deriver | Input | Output |
|---|---|---|
| `deriveMigrations` | the manifest's datasource types | `nano-generated/<source>.schema.sql` (`CREATE TABLE` per type) |
| `deriveWorkerBindings` | BPMN service tasks + their data-envelope I/O | `nano-generated/worker-io.d.ts` (typed worker input/output) |

Derivers are deterministic — the same input produces byte-identical output — so
generated files are safe to commit and to gate in CI.

### Code-first processes

Author durable processes in code with `defineFlow`, re-exported from
[`@nanobpm/workflow`](../workflow):

```ts
import { defineFlow, WorkflowClient, Worker } from "@nanobpm/urban";

const flow = defineFlow("pr-review", (w) => {
  w.run("fetchDiff", async (job) => ({ files: 3 }));
  w.signal("humanApproval", { correlationKey: "prId" }); // durable human wait
  w.run("merge", async (job) => ({ merged: true }));
});
```

The SDK derives the executable BPMN, the job types, and the message/correlation
wiring; `WorkflowClient` deploys and starts, `Worker` hosts your `run` steps.
`deploy` emits an auto-generated diagram (DI) so the deployed model is
inspectable in a modeller/Operate — `@nanobpm/urban` bundles `bpmn-auto-layout`
so this works out of the box.

For a long-running step (transcription, an agent call, a multi-GB upload),
declare a job lock timeout so the engine's lease cannot expire mid-handler and
the job run twice — per step with `w.run(name, handler, { timeoutMs })`, or
worker-wide with `new Worker({ jobTimeoutMs })`:

```ts
const flow = defineFlow("uploads", (w) => {
  w.run("transcode", transcode, { timeoutMs: 3_600_000 }); // 1h lock for this step
  w.run("notify", notify); // worker-wide default (30s) applies
});
```

Manifest-declared workers get the same knob as `timeoutMs` on the `workers[]`
entry (validated as a positive integer of ms):

```jsonc
// nano.app.json
{
  "workers": [
    { "taskType": "media.transcode", "handler": "workers/transcode.ts", "timeoutMs": 3600000 }
  ]
}
```

When a handler succeeds but reporting its result (`complete`) fails, the job is
left locked for engine redelivery. Pass `onCompleteFailure` to
`EngineClient.registerWorker` to observe that seam — it receives the job, the
HTTP status (if any) and the raw cause, so an app can tell e.g. a 404 for a
cancelled instance from an expired lock or a duplicate completion. A throwing
hook is logged and swallowed:

```ts
await engine.registerWorker("svc", handler, {
  onCompleteFailure: ({ job, status, cause }) => {
    if (status === 404) classifyNotFound(job, cause);
  },
});
```

Connector-backed workers resolve the lock timeout from three sources, first
declared wins: the pack's `defineWorker({ timeoutMs })` (authoritative runtime
value), then the pack's `nano-ide.ext.json` worker `timeoutMs` (design-time
default), then the app manifest's `workers[].timeoutMs`. Pack-supplied values
are validated at registration (a non-positive-integer fails the mount, naming
the source); the manifest value is validated at author time like any other
worker.

### Deploy by convention (`resources/`)

Deployables are discovered by convention: with **no `models`** block in the
manifest, `@nanobpm/urban` deploys everything under `resources/` — walked
**recursively**, every file at any depth. Content type is inferred by extension:
`.bpmn`/`.dmn` → BPMN/DMN, `.form` → form-js form, `.md` → `text/markdown`,
`.json` → `application/json`, `.txt` → `text/plain`, and anything else → an
`application/octet-stream` generic resource. Non-model files (`.md`, `.txt`,
`.json`, unknown) deploy as **generic resources** (this is how agent prompts,
RPA/script files, etc. are deployed — see below).

```
resources/
  processes/  order.bpmn         ← deployed as a BPMN process
  decisions/  route.dmn          ← deployed as a DMN decision
  forms/      approve.form       ← deployed as a form
  prompts/    review.md          ← generic resource, resourceId "prompts/review.md"
  prompts/pr/ summarize.md       ← generic resource, resourceId "prompts/pr/summarize.md"
```

`resources/` is **deploy-only**: everything under it deploys, and nothing outside
it ever does — so docs (`docs/`, `AGENTS.md`, top-level `*.md`) live **outside**
`resources/` and are never swept into a deployment.

A convention resource's **`resourceId` is its path relative to `resources/`**
(POSIX-normalised), *including the extension* — `resources/prompts/review.md` →
`prompts/review.md`. Using the relative path (not the bare filename) preserves
sub-directory structure, so `resources/a/x.md` and `resources/b/x.md` deploy as
two **distinct** resources (`a/x.md`, `b/x.md`) rather than colliding. A service
task links a generic resource by that exact id:

```xml
<zeebe:linkedResource linkName="prompt" resourceType="GenericScript"
                      bindingType="latest" resourceId="prompts/review.md" />
```

Content is deployed **verbatim** — there is no deploy-time `{{token}}`
substitution (removed in ADR 0062), so a prompt/script file's text is deployed
as-is. The deploy pipeline is **UTF-8 text only**, end-to-end (`host.readTextFile()`
→ `content: string`), so "verbatim" means the UTF-8 text is passed through
unchanged — not a promise of byte-for-byte *binary* fidelity; a non-UTF-8/binary
file swept into `resources/` is not a supported input (`application/octet-stream`
is only a conservative MIME label for an unrecognised *text* resource).
Re-deploying an **unchanged** file is a no-op (the engine's
name+checksum duplicate rule skips it — no version bump); **changing** its
content deploys a **new version** and the `bindingType:latest` pointer advances,
so a running process picks up the new prompt on its next job activation with **no
model redeploy**. `urban gen` follows the same convention: with no `models`, its
`nano:shape`/code-first model scan also walks `resources/` recursively for
`.bpmn`/`.dmn`, and derived models are written to `resources/processes/`, exactly
where the convention deploy then finds them.

To opt out of the convention, declare `models` globs — they are used verbatim and
the `resources/` walk is skipped (override resources are keyed by basename, so a
basename collision across the declared globs is a hard error):

```jsonc
{
  "models": {
    "processes": ["src/models/*.bpmn"],
    "forms": ["src/forms/*.form"]
  }
}
```

### Modular prompts — the blessed path (`zeebe:linkedResource`)

To keep a large agent prompt out of a model's XML, author it as its own file under
`resources/prompts/` (deployed as a `GenericScript`) and **link** it into the
service task with a `zeebe:linkedResource` bound to the latest deployed version by
its relative-path `resourceId`; the runtime resolves it with the `appendPrompt`
FEEL helper at execution time:

```xml
<!-- resources/processes/agent.bpmn, linking resources/prompts/review.md -->
<zeebe:linkedResource linkName="prompt" resourceType="GenericScript"
                      bindingType="latest" resourceId="prompts/review.md" />
```

This is the **only** supported prompt-modularity mechanism — there is no
deploy-time string substitution (`{{name}}` templating has been removed).

> **Value-injection caveat.** Injecting a *value* into a model at deploy time (a
> URL, a feature flag, an environment-specific constant) must use **runtime
> variables / FEEL**, never string substitution baked into the model. A model is
> deployed once and shared across environments; bake a value in and you fork the
> model per environment. Pass the value as a process variable and reference it
> with FEEL instead.

### Page layout — width and `appView` height

**Page width.** By default a page is capped at 64rem and centred. A page sets its own
cap with `layout.width`; the app-wide default is `surfaces.pages.pageWidth`:

| Value | Width |
| --- | --- |
| `"narrow"` (default) | 64rem |
| `"wide"` | 96rem |
| `"full"` | no cap (the page padding stays) |

```json
{ "title": "Velocity", "layout": { "width": "full" }, "nodes": [ … ] }
```

A rail-nav layout follows the same cap. The setting applies both standalone and inside
the Nano console's app view.

**`appView` height.** An iframe does not grow with its content, so an `appView` is 24rem
tall by default (`fill: true` stretches it to the viewport). Set `height` instead:

- `"content"` sizes the frame to its embed's content and follows changes, with a 6rem
  floor and no inner scrollbar. For a same-origin embed (the normal case) the page
  watches the embed's document with a `ResizeObserver`, and re-attaches when the frame
  navigates. A cross-origin embed posts `{ "type": "nano-app-resize", "height": <px> }`
  to its parent; it is only accepted from that `appView`'s own frame. If neither is
  available, the frame keeps its default minimum height.
- A CSS length (`"32rem"`, `"480px"`, `"60vh"`) gives a fixed height. Percentages are
  rejected: the frame's container has no definite height to resolve them against.

`height` and `fill` are mutually exclusive. `urban check` rejects an unknown
`layout.width`, `pageWidth` or `height` value, and flags a node that sets both `height`
and `fill`.

### Task forms — what the `taskInbox` (and pages `engineForm`) renders

A user task linked to a deployed `.form` is rendered by the ONE shared form-js
renderer (`NanoFormJs`) in both human surfaces — the `taskInbox` page and a
pages `dataGrid` `detail.engineForm` drawer. When a task is opened, the surface
also loads the task's **variables** (the engine's variables search by the task's
process instance) and passes them to the renderer as its **context**, so a
reviewer sees what they are reviewing.

The context holds only **process-level** variables (task-local variables of
other element instances are excluded, so a sibling task's value can never leak
in) and omits **truncated** previews (so a clipped value is never prefilled and
resubmitted over the original). Lookups use the context's own properties only.

Supported form-js components:

| Component | Behaviour |
| --- | --- |
| `text` | Static paragraph; `{{name}}` placeholders interpolate from the context (objects as JSON, unknown names empty). Rendered as **text only** — a variable holding markup renders literally, never as HTML. |
| `image` | `<img class="njf-image">` (max-width 100%). `source` is a literal URL or `=varName` (a plain variable reference — full FEEL is not evaluated). Only `http(s):` URLs, app-relative paths, and `data:image/(png|jpeg|gif|webp)` URLs are allowed (the data-URL mediatype may be followed directly by `,` — parameters and `;base64` are optional); anything else (`javascript:`, other schemes, protocol-relative, or any URL containing whitespace, control characters, or backslashes) renders nothing. A root-relative source (`/app/…`) is rebased onto the app's mount root, so it resolves correctly behind the console's path-prefixed proxy; the allowlist is re-checked on the **rebased** URL, and only an `http(s)`/same-origin result is ever set — a resolver output that comes back as a forbidden or non-fetchable scheme renders nothing. `alt` sets the alt text. |
| `textfield` / `textarea` / `number` / `datetime` | Keyed inputs; submitted as the completion `variables[key]`. A key present in the context **prefills** the input; clearing a prefilled input submits an empty string (an explicit clear), while a never-prefilled blank input is omitted. A prefill the control cannot hold (e.g. a timezone-bearing timestamp in a `datetime` field) counts as **no prefill** — an untouched submit omits the key rather than overwriting the variable with `""`. |
| `select` / `radio` | Keyed choice inputs from `values[]`; prefilled when the context value matches an option. Choosing a select's blank option after a prefill submits an empty string. A context value matching **no** option counts as no prefill — an untouched submit omits the key. |
| `checkbox` | Keyed boolean; pre-checked when the context value is `true`. |
| other / keyless layout components | Skipped. |

Forms with no templating, images, or matching context keys render exactly as
before — the context is additive.

### Triggers — the inbound I/O edge

Declare `triggers[]` in the app manifest to turn outside events into engine
calls (start a process or publish a message). Two source kinds are built in:

- **`webhook`** — mounts an HTTP `POST` route (`/hooks/<id>` by default), with
  optional `hmac:<connection>` signature verification and delivery-id
  idempotency.
- **`cron`** — arms a background timer from a 5-field crontab `spec` (evaluated
  in **UTC**), firing its `action` on schedule and rescheduling itself.

```jsonc
{
  "triggers": [
    { "id": "nightly", "type": "cron", "spec": "0 6 * * *",
      "action": { "start": "daily-report" } },
    { "id": "gh", "type": "webhook", "auth": "hmac:github",
      "action": { "message": "pr-opened", "correlationKey": "= body.number" } }
  ]
}
```

Cron scheduling is **app-side**: per-replica, in-memory, and it stops when the
process stops — glue for invoking handlers on a clock, not a durable clustered
scheduler. It therefore only honours `onMissed: "skip"` (the default); a declared
`"once"`/`"all"` catch-up needs a persisted last-fire the runtime does not keep,
so it warns and degrades to `skip`. For **durable, clustered** scheduling that
survives restarts, model a timer **start**/**intermediate** event instead with
`w.startOn(...)` / `w.timer(...)` from [`@nanobpm/workflow`](../workflow) — the
engine owns those.

### Sign-in and the verified caller (OIDC)

Urban can act as an OIDC relying party on **the same issuer the engine trusts** (Dex, Keycloak, …)
— [ADR 0069](../../docs/adr/0069-app-side-oidc-auth.md). It is **off by default**: with no issuer
configured every caller is `anonymous` and nothing changes. Enable it with the manifest's
`security` block (or the `URBAN_OIDC_ISSUER` / `URBAN_OIDC_CLIENT_ID` / `URBAN_OIDC_CLIENT_SECRET`
/ `URBAN_SESSION_SECRET` env keys):

```jsonc
"security": {
  "mode": "oidc",
  "providers": [{ "id": "dex", "type": "oidc", "issuer": "https://dex.example.com",
    "clientId": "my-app", "clientSecret": "${MY_APP_OIDC_SECRET}",
    "audience": ["my-app-api"],
    "groupRoles": { "acme:ops": ["operator"] } }]
}
```

Browsers sign in at `/app/auth/login` (authorization code + PKCE; a signed `HttpOnly` session
cookie, CSRF-checked on state changes); machines send `Authorization: Bearer <jwt>`, verified
against the issuer's JWKS. Every operation delegate and action handler gets
`caller: { kind, username?, clientId?, login?, groups, roles, claims }` — take identity from there,
never from the body. `x-urban-required-role: operator` on an OpenAPI operation answers 401/403.
**Bearer tokens need their own API audience.** A bearer token's `aud` must contain the configured
`audience` (`URBAN_OIDC_AUDIENCE` or `security.providers[].audience`), which must **differ from the
client id** — otherwise an ID token issued to the app (for example one leaked from a browser) would
pass as an access token. There is no default: with no audience, or a list that contains the client
id, bearer access is **disabled** (every bearer request is a 401, and a startup warning names the
setting to fix); browser login keeps working either way. **Migrating** from the old client-id
default: register an API audience at the issuer (Dex: a client such as `my-app-api` whose
`trustedPeers` lists your machine clients, requested with the scope
`audience:server:client_id:my-app-api`), set `URBAN_OIDC_AUDIENCE=my-app-api`, and drop the client
id from the list. Policy and rationale: ADR 0069, "Bearer audience policy".
Walkthrough with GitHub via Dex: [`docs/examples/oidc-dex-github.md`](../../docs/examples/oidc-dex-github.md).

### The viewer's timezone — bucketing by the viewer's calendar day

Datasources and operations run server-side in the host process zone (`process.env.TZ`), so a
per-day derivation (e.g. "merged per day") is off by a day for a viewer in another zone. The
browser page runtime therefore sends the viewer's IANA zone
(`Intl.DateTimeFormat().resolvedOptions().timeZone`) in the `x-nano-timezone` header
(`VIEWER_TIMEZONE_HEADER`) on every app request it makes — datasource reads, actions and pages.

The server treats it as untrusted input: it is accepted only when it is a real IANA name
(`isIanaTimeZone`; UTC-offset strings and anything else are rejected) and otherwise falls back to the
host zone. An operation delegate receives the validated value as `input.viewerTimeZone`; any other
handler can call `viewerTimeZone(req)`. Bucket in JS with `localDay` (SQLite has no zone database):

```ts
import { defineOperation, localDay } from "@nanobpm/urban/runtime";

export default defineOperation("mergedPerDay", async ({ viewerTimeZone }) => {
  const rows = await loadMergedPulls(); // your read of the datasource
  const perDay: Record<string, number> = {};
  for (const r of rows) {
    const day = localDay(String(r.merged_at), viewerTimeZone); // "YYYY-MM-DD" in the viewer's zone
    perDay[day] = (perDay[day] ?? 0) + 1;
  }
  return { body: perDay };
});
```

If you pass the zone to SQL, bind it as a `?` parameter — never interpolate it.

The generic page table read (`GET /app/data/<source>/<table>`) runs no app code: it returns raw
rows (instants, not day buckets), so there is nothing zone-dependent to bucket there. A per-day
derivation belongs in an operation as above, which is where the validated zone is delivered.

### Effect — typed errors & scoped resources (`@nanobpm/urban/effect`)

A tiny, **zero-dependency**, Effect-like core for the imperative seams (workers,
provisioning, resource lifecycles) — without pulling in the `effect` package or
its viral paradigm. It gives you the three ergonomics you actually reach for:

- **Typed-error `Result<A, E>` with generator do-notation.** `gen(function* … )`
  + `yield*` threads success values and short-circuits on the first failure,
  automatically inferring the union of every failure type into `E` — like
  `Effect.gen` + `yield*`.
- **Tagged errors + exhaustive matching.** `tag("NotFound")` builds a discriminated
  error; `matchTags` forces you to handle **every** variant (omitting one is a
  compile error), like `Data.TaggedError` + `catchTags`.
- **Scoped resources.** `scoped` + `acquireRelease` run every release on every exit
  — success, failure, or thrown — LIFO, like `Effect.scoped`.

```ts
import { gen, ok, fail, tag, matchTags, scoped, acquireRelease } from "@nanobpm/urban/effect";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const parse = (s: string) => (s ? ok(s.length) : fail(tag("Empty")));
const check = (n: number) => (n > 3 ? fail(tag("TooLong", { n })) : ok(n));

const run = (s: string) =>
  gen(function* () {
    const n = yield* parse(s);        // E gains "Empty"
    return yield* check(n);           // E gains "TooLong"
  });                                 // Result<number, {_tag:"Empty"} | {_tag:"TooLong", n:number}>

const r = run("hello");
if (r._tag === "Fail") {
  matchTags(r.error, {                // must handle both — omit one and it won't compile
    Empty: () => "was empty",
    TooLong: (e) => `too long: ${e.n}`,
  });
}

// `acquireRelease`'s `acquire` is synchronous, so use sync fs APIs (or `await`
// the acquisition yourself and register the disposer with `scope.add`).
await scoped(async (scope) => {
  const dir = acquireRelease(
    scope,
    () => mkdtempSync(join(tmpdir(), "urban-")),
    (d) => rmSync(d, { recursive: true, force: true }),
  ); // released on any exit
  // …use dir…
});
```

## Related packages

- [`@nanobpm/workflow`](../workflow) — the code-first process surface (`defineFlow`).
- [`create-urban-app`](../create-urban-app) — the scaffolder behind `urban new`.
