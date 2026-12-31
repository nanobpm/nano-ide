import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MOBILE_MAX_WIDTH } from "@nanobpm/nano-app-schema";
import { NANO_PALETTE, TOKEN_KEYS, tokenCssVar } from "@nanobpm/nano-app-schema/tokens";
import type { EngineClient, HttpRequest, HttpResponse } from "../host.ts";
import { makeRouter } from "../router.ts";
import { createPagesRoutes, type GridLayout, type PagesDataSource, type PagesDeps, parseGridLayout, RUNTIME_JS_PATH } from "./pages.ts";

/** The shell's mobile `@media` block, located by the schema's breakpoint ("" when absent). */
function mobileMedia(html: string): string {
  const start = html.indexOf(`@media (max-width:${MOBILE_MAX_WIDTH}) {`);
  return start < 0 ? "" : (html.slice(start).match(/^[\s\S]*?\n\}/) ?? [""])[0];
}

/** The narrow card rules exempt a grid that asked to stay a table (#484); drop the exemption to
 * compare them with the plain rules. */
const NOT_TABLE = ":where(:not(.pc-grid-table))";
const unexempt = (css: string): string => css.replaceAll(NOT_TABLE, "");

function req(
  method: string,
  path: string,
  opts: { query?: string; body?: unknown } = {},
): HttpRequest {
  const bodyText = opts.body === undefined ? "" : JSON.stringify(opts.body);
  return {
    method,
    path,
    query: new URLSearchParams(opts.query ?? ""),
    headers: new Headers(),
    text: () => Promise.resolve(bodyText),
  };
}

interface FakeEngineCalls {
  created: { processDefinitionId: string; variables?: Record<string, unknown> }[];
  canceled: string[];
  messages: { name: string; correlationKey?: string; variables?: Record<string, unknown> }[];
}

function fakeEngine(): { engine: EngineClient; calls: FakeEngineCalls } {
  const calls: FakeEngineCalls = { created: [], canceled: [], messages: [] };
  const engine: EngineClient = {
    deployResources: async () => ({ deployed: 0 }),
    async createInstance(input: { processDefinitionId: string; variables?: Record<string, unknown> }) {
      calls.created.push(input);
      return { processInstanceKey: "pi-42" };
    },
    async cancelInstance(input: { processInstanceKey: string }) {
      calls.canceled.push(input.processInstanceKey);
    },
    async publishMessage(input: { name: string; correlationKey?: string; variables?: Record<string, unknown> }) {
      calls.messages.push(input);
    },
    async searchUserTasks() { return []; },
    async openUserTasks() { return []; },
    async getForm() { return null; },
    async completeUserTask() {},
    async searchProcessInstances() { return []; },
    async searchElementInstances() { return []; },
    async searchElementInstanceWaitStates() { return []; },
    async getElementInstance() { return null; },
    async searchIncidents() { return []; },
    async searchVariables() { return []; },
    async searchJobs() { return []; },
    async getProcessDefinitionXml() { return null; },
    async searchAgentInstances() { return []; },
    async searchAgentInstanceHistory() { return []; },
    async searchAgentInstancesPage() { return { items: [], page: { totalItems: 0, hasMoreTotalItems: false, startCursor: null, endCursor: null } }; },
    async searchUserTasksPage() { return { items: [], page: { totalItems: 0, hasMoreTotalItems: false, startCursor: null, endCursor: null } }; },
    async searchProcessInstancesPage() { return { items: [], page: { totalItems: 0, hasMoreTotalItems: false, startCursor: null, endCursor: null } }; },
    async searchVariablesPage() { return { items: [], page: { totalItems: 0, hasMoreTotalItems: false, startCursor: null, endCursor: null } }; },
    async searchElementInstancesPage() { return { items: [], page: { totalItems: 0, hasMoreTotalItems: false, startCursor: null, endCursor: null } }; },
    async searchElementInstanceWaitStatesPage() { return { items: [], page: { totalItems: 0, hasMoreTotalItems: false, startCursor: null, endCursor: null } }; },
    async searchIncidentsPage() { return { items: [], page: { totalItems: 0, hasMoreTotalItems: false, startCursor: null, endCursor: null } }; },
    async searchJobsPage() { return { items: [], page: { totalItems: 0, hasMoreTotalItems: false, startCursor: null, endCursor: null } }; },
    async searchAgentInstanceHistoryPage() { return { items: [], page: { totalItems: 0, hasMoreTotalItems: false, startCursor: null, endCursor: null } }; },
    async getAgentInstance() { return null; },
    async resolveIncident() {},
    async updateJobRetries() {},
    async setVariables() {},
    async registerWorker(jobType) { return { jobType, unsubscribe: async () => {} }; },
    async close() {},
  };
  return { engine, calls };
}

function fakeDb(overrides: Partial<PagesDataSource> = {}): PagesDataSource {
  return {
    schema: async () => [{ name: "orders" }],
    query: async (sql: string) => {
      if (/PRAGMA table_info/i.test(sql)) {
        return [{ name: "id" }, { name: "status" }, { name: "total" }];
      }
      return [{ id: 1, status: "new", total: 10 }];
    },
    ...overrides,
  };
}

function build(dbOverrides: Partial<PagesDataSource> = {}, deps: Partial<PagesDeps> = {}) {
  const { engine, calls } = fakeEngine();
  const db = fakeDb(dbOverrides);
  const readPage = async (path: string) => {
    if (path === "pages/home.page.json") return JSON.stringify({ title: "Home", nodes: [] });
    if (path === "pages/epic.page.json") return JSON.stringify({ title: "Epic Coordination", nodes: [] });
    throw new Error("not found");
  };
  const routes = createPagesRoutes({ pagesDir: "pages", homePage: "home", sourceName: "app" }, {
    db,
    engine,
    readPage,
    listPages: async () => ["home", "epic"],
    ...deps,
  });
  const router = makeRouter(routes);
  return { router, calls };
}

async function dispatch(method: string, path: string, opts?: { query?: string; body?: unknown }): Promise<HttpResponse> {
  const { router } = build();
  return router(req(method, path, opts));
}

test("GET / serves the renderer shell with the home marker", async () => {
  const res = await dispatch("GET", "/");
  assert.equal(res.status, 200);
  assert.match(res.headers?.["content-type"] ?? "", /text\/html/);
  assert.match(res.body ?? "", /data-home="home"/);
  // The runtime module is loaded by a *relative*, *content-fingerprinted* src so it resolves
  // against the document's mount path — works both at the origin root and under the Nano
  // console's /console/app-view/<name>/ reverse proxy. A root-absolute path would 404 against
  // the console origin; a non-fingerprinted URL would let a stale browser cache replay an old
  // module after an upgrade (silently breaking every page action).
  assert.match(res.body ?? "", /src="\.\/app\/runtime\.[0-9a-f]{8}\.js"/);
  assert.doesNotMatch(res.body ?? "", /src="\/app\/runtime\./);
  // The shell itself must never be pinned by the browser (it carries the current module hash).
  assert.match(res.headers?.["cache-control"] ?? "", /no-cache/);
});

test("the API docs badge links via a document-relative href (proxy-safe)", async () => {
  // With an `api` binding, the shell renders a persistent "API docs" badge. Its
  // href must be DOCUMENT-relative (./app/api-docs), mirroring the runtime.js
  // script tag, so it resolves against the shell's mount root. A root-absolute
  // "/app/api-docs" would escape the Nano console's /console/app-view/<name>/
  // reverse proxy and open the console origin (e.g. :8080/app/api-docs) instead
  // of the app's own docs — the port-mismatch bug this guards against.
  const { engine } = fakeEngine();
  const routes = createPagesRoutes(
    { pagesDir: "pages", homePage: "home", sourceName: "app", apiDocsPath: "/app/api-docs" },
    {
      db: fakeDb(),
      engine,
      readPage: async () => JSON.stringify({ title: "Home", nodes: [] }),
      listPages: async () => ["home"],
    },
  );
  const res = await makeRouter(routes)(req("GET", "/"));
  assert.match(res.body ?? "", /class="pc-apidocs"/);
  assert.match(res.body ?? "", /href="\.\/app\/api-docs"/);
  assert.doesNotMatch(res.body ?? "", /href="\/app\/api-docs"/);
});

test("the shell styles the app through the shared --nano-* token contract", async () => {
  const res = await dispatch("GET", "/");
  const html = res.body ?? "";
  // Body colours resolve through the console's token vocabulary, not hardcoded hex.
  assert.match(html, /background:var\(--nano-app\)/);
  assert.match(html, /color:var\(--nano-text\)/);
  assert.match(html, /--pc-accent:var\(--nano-accent\)/);
  // Self-contained defaults for standalone (CLI) runs: dark base + a light
  // palette gated on data-appearance, and prefers-color-scheme only until themed.
  assert.ok(html.includes(`${tokenCssVar("accent")}: ${NANO_PALETTE.dark.accent};`));
  assert.match(html, /\[data-appearance="light"\]/);
  assert.match(html, /:root:not\(\[data-appearance\]\)/);
});

test("the served shell defines every --nano-* token with the schema palette's value (#484)", async () => {
  const css = ((await dispatch("GET", "/")).body ?? "").replace(/\/\*[\s\S]*?\*\//g, "");
  const blocks: [string, keyof typeof NANO_PALETTE, RegExp][] = [
    ["dark", "dark", /(?:^|[\s,]):root(?:,\s*:root\[data-appearance="dark"\])?\s*\{([^{}]*)\}/],
    ["light", "light", /:root\[data-appearance="light"\]\s*\{([^{}]*)\}/],
    [
      "standalone fallback",
      "light",
      /@media \(prefers-color-scheme: light\)\s*\{\s*:root:not\(\[data-appearance\]\)\s*\{([^{}]*)\}/,
    ],
  ];
  for (const [label, appearance, pattern] of blocks) {
    const body = css.match(pattern)?.[1] ?? "";
    assert.match(body, new RegExp(`color-scheme:\\s*${appearance};`), `${label}: color-scheme`);
    const defined = Object.fromEntries(
      [...body.matchAll(/(--nano-[\w-]+)\s*:\s*([^;]+);/g)].map((m) => [m[1], m[2]?.trim()]),
    );
    const expected = Object.fromEntries(TOKEN_KEYS.map((key) => [tokenCssVar(key), NANO_PALETTE[appearance][key]]));
    assert.deepEqual(defined, expected, `${label}: tokens`);
  }
  // Those three blocks are the only definitions, so no later rule can override the palette.
  const definitions = [...css.matchAll(/[{;]\s*--nano-[\w-]+\s*:/g)].length;
  assert.equal(definitions, blocks.length * TOKEN_KEYS.length);
});

test("pages.ts carries no palette or breakpoint literal of its own (#484)", () => {
  const source = readFileSync(new URL("./pages.ts", import.meta.url), "utf8");
  assert.doesNotMatch(source, /--nano-[\w-]+\s*:\s*#[0-9a-f]{3,8}/i);
  assert.ok(!source.includes(MOBILE_MAX_WIDTH), "the breakpoint must come from the schema");
});

test("the warn badge stays legible in light appearance", async () => {
  const res = await dispatch("GET", "/");
  const html = res.body ?? "";
  // The warn badge sits on --nano-warn, which is a bright amber in dark mode
  // (dark text reads well) but a dark orange in light mode (#b45309), where the
  // same dark text collapses to near-zero contrast. Both light paths — the
  // console-themed [data-appearance="light"] and the standalone
  // prefers-color-scheme fallback — must flip the warn label to white so it
  // stays readable.
  assert.match(html, /:root\[data-appearance="light"\]\s*\.pc-badge-warn\s*\{\s*color:#fff;\s*\}/);
  assert.match(
    html,
    /@media \(prefers-color-scheme: light\)\s*\{\s*:root:not\(\[data-appearance\]\)\s*\.pc-badge-warn\s*\{\s*color:#fff;\s*\}\s*\}/,
  );
});

test("grid uses fixed layout + wrapping so several wide columns can't overflow the page", async () => {
  // Regression: with table-layout:auto a per-cell max-width let two long
  // free-text columns (e.g. the epic detail's coordination-notes files+note, or
  // trial-merge-results heads+conflicts+failing+summary) each claim ~32rem, and
  // their summed content widths overran the page's width regardless of the
  // viewport. table-layout:fixed divides the width across columns and wraps text
  // within each; overflow-wrap:anywhere still breaks space-less tokens (a 40-char
  // SHA, a JSON blob) inside the column instead of forcing a horizontal scrollbar.
  const res = await dispatch("GET", "/");
  const html = res.body ?? "";
  const tableRule = (html.match(/table\.pc-grid\s*\{[^}]*\}/) ?? [""])[0];
  assert.ok(tableRule, "table.pc-grid rule must be present");
  assert.match(tableRule, /table-layout:\s*fixed/);
  const cellRule = (html.match(/table\.pc-grid th,\s*table\.pc-grid td\s*\{[^}]*\}/) ?? [""])[0];
  assert.ok(cellRule, "grid th/td rule must be present");
  assert.match(cellRule, /overflow-wrap:anywhere/);
  // The per-cell max-width cap was the root cause of the overflow: guard against
  // any future change silently reintroducing it (which would pass the checks above).
  assert.doesNotMatch(cellRule, /max-width:/);
});

test("GET /app/runtime.js serves the renderer module", async () => {
  const res = await dispatch("GET", "/app/runtime.js");
  assert.match(res.headers?.["content-type"] ?? "", /javascript/);
  assert.match(res.body ?? "", /pc:refresh/);
  // Endpoints are rebased against the served module URL so the app works under a
  // path-prefixed reverse proxy (Nano console embed), not just at the origin root.
  assert.match(res.body ?? "", /new URL\("\.\.\/", import\.meta\.url\)/);
  assert.match(res.body ?? "", /function apiUrl\(u\)/);
});

test("the fingerprinted runtime URL from the shell is served immutable; the shell references it", async () => {
  // The shell's <script src> must point at a route the router actually serves, and that route
  // must carry long-lived immutable caching (the URL is unique per content, so it can never go
  // stale). This is the cache-bust that stops an upgraded app from replaying an old module.
  const shell = await dispatch("GET", "/");
  const m = (shell.body ?? "").match(/src="\.(\/app\/runtime\.[0-9a-f]{8}\.js)"/);
  assert.ok(m, "shell must reference a fingerprinted runtime URL");
  const res = await dispatch("GET", m![1]);
  assert.equal(res.status, 200);
  assert.match(res.headers?.["content-type"] ?? "", /javascript/);
  assert.match(res.body ?? "", /pc:refresh/);
  assert.match(res.headers?.["cache-control"] ?? "", /immutable/);
  assert.match(res.headers?.["cache-control"] ?? "", /max-age=31536000/);
});

test("the legacy /app/runtime.js URL still serves the module, but no-cache", async () => {
  // Back-compat + defence in depth: an old cached shell (or any client) hitting the unhashed URL
  // still gets the current bytes, and `no-cache` forces revalidation instead of a stale replay.
  const res = await dispatch("GET", "/app/runtime.js");
  assert.equal(res.status, 200);
  assert.match(res.headers?.["content-type"] ?? "", /javascript/);
  assert.match(res.body ?? "", /pc:refresh/);
  assert.match(res.headers?.["cache-control"] ?? "", /no-cache/);
});

test("the shell renders an API-docs badge only when an apiDocsPath is provided", async () => {
  const routes = createPagesRoutes(
    { pagesDir: "pages", homePage: "home", sourceName: "app", apiDocsPath: "/app/api-docs" },
    { db: fakeDb(), engine: fakeEngine().engine, readPage: async () => "{}" },
  );
  const withBadge = (await makeRouter(routes)(req("GET", "/"))).body ?? "";
  assert.match(withBadge, /class="pc-apidocs"/);
  assert.match(withBadge, /href="\.\/app\/api-docs"/);
  // Opens in a new tab with a hardened rel (no reverse-tabnabbing handle).
  assert.match(withBadge, /rel="noopener noreferrer"/);

  // No `api` binding → no badge element (the CSS rule is always present in the shell styles).
  const noBadge = (await dispatch("GET", "/")).body ?? "";
  assert.doesNotMatch(noBadge, /class="pc-apidocs"/);
});

test("page actions are route-driven: the runtime ships a single callRoute dispatcher, no bespoke kinds", async () => {
  const res = await dispatch("GET", "/app/runtime.js");
  const js = res.body ?? "";
  // A single primitive resolves { path, method?, body? } and POSTs it — there is no per-kind
  // branching. The template resolver splices {{form}} / {{row}} and {{form.KEY}} / {{row.KEY}}.
  assert.match(js, /async function runRoute\(action, ctx\)/);
  assert.match(js, /function resolveTemplate\(node, ctx\)/);
  assert.match(js, /function lookupToken\(path, ctx\)/);
  // The form default body is the { variables } envelope, so plain forms hit start operations
  // without any per-form config; row/detail forms carry an explicit body template instead.
  assert.match(js, /body = \{ variables: ctx\.form \}/);
  // Path tokens are URL-encoded (real keys like owner/repo#123 must not break the path).
  assert.match(js, /encodeURIComponent\(String\(v\)\)/);
  // The removed bespoke action kinds no longer appear anywhere in the client runtime.
  assert.doesNotMatch(js, /p\.action\.kind/);
  assert.doesNotMatch(js, /correlationKeyField/);
  assert.doesNotMatch(js, /action\.kind === "(startProcess|publishMessage|cancelProcess)"/);
});

test("the renderer bridges the console theme over postMessage", async () => {
  const res = await dispatch("GET", "/app/runtime.js");
  const js = res.body ?? "";
  // Announces readiness to the framing console (same-origin, posture A).
  assert.match(js, /postMessage\(\{ type: "nano-app-ready" \}, window\.location\.origin\)/);
  // Only trusts the framing parent, and only accepts nano-theme messages.
  assert.match(js, /ev\.source === window\.parent/);
  // Same-origin posture A: a cross-origin framer is rejected before applyTheme.
  assert.match(js, /ev\.origin === window\.location\.origin/);
  assert.match(js, /msg\.type !== "nano-theme"/);
  // Mirrors the console appearance + lays --nano-* tokens onto :root; ignores
  // any property outside the shared token namespace.
  assert.match(js, /el\.dataset\.appearance = msg\.appearance/);
  assert.match(js, /k\.startsWith\("--nano-"\)/);
  assert.match(js, /el\.style\.setProperty\(k, v\)/);
});


test("renderer preserves grid row-detail expansion across refreshes", async () => {
  // Regression: the 5s poll rebuilds the whole tbody, which used to collapse an open
  // detail row (e.g. the escalation-answer form). The client now tracks open rowKeys
  // and reuses their built detail node so expansion (and a half-typed answer) survives.
  const res = await dispatch("GET", "/app/runtime.js");
  const js = res.body ?? "";
  assert.match(js, /const expanded = new Set\(\)/);
  assert.match(js, /const detailNodes = new Map\(\)/);
  assert.match(js, /expanded\.add\(key\)/);
  assert.match(js, /expanded\.delete\(key\)/);
  // A missing/null rowKey must be treated as keyless (null) rather than coerced to
  // the string "undefined"/"null", which would collide unrelated rows in the caches.
  assert.match(js, /rowKeyOf/);
  assert.match(js, /v == null \? null : String\(v\)/);
});

test("renderer keeps the detail input focused across the refresh poll", async () => {
  // Regression: #103 reused the open detail node so a half-typed answer survived, but
  // tbody.replaceChildren() still detaches (and so blurs) that node, dropping the caret
  // every refreshMs. The client now (1) skips the timer-driven poll while the user is
  // editing in the grid, and (2) restores focus + selection across any refresh that runs.
  const res = await dispatch("GET", "/app/runtime.js");
  const js = res.body ?? "";
  // (1) The automatic poll is gated on not-editing; an explicit pc:refresh still runs.
  assert.match(js, /const editingInGrid = \(\)\s*=>/);
  assert.match(js, /setInterval\(\s*\(\)\s*=>\s*\{\s*if\s*\(\s*!editingInGrid\(\)\s*\)\s*refresh\(\)\s*;?\s*\}\s*,\s*p\.refreshMs\s*\)/);
  // (2) Focus + caret are captured before replaceChildren() and restored to the reused node.
  assert.match(js, /const keepFocus = !!active && tbody\.contains\(active\)/);
  assert.match(js, /active\.selectionStart/);
  assert.match(js, /if \(keepFocus && active\.isConnected\)/);
  assert.match(js, /active\.setSelectionRange\(selStart, selEnd\)/);
  // contenteditable carets are preserved via the document selection range.
  assert.match(js, /active\.isContentEditable/);
  assert.match(js, /s\.addRange\(savedRange\)/);
});

test("renderer preserves inner scroll depth across the refresh poll", async () => {
  // Regression: an open detail row is reused across the 5s poll, but tbody.replaceChildren()
  // detaches it, which resets the scrollTop of any inner overflow:auto container — so a
  // scrolled-into transcript (.pc-transcript, max-height + overflow:auto) jumped back to the
  // top every refreshMs. The client now captures scroll offsets of scrolled descendants
  // before the swap and restores them on the nodes that stay connected afterwards.
  const res = await dispatch("GET", "/app/runtime.js");
  const js = res.body ?? "";
  // Offsets are captured from scrolled descendants before replaceChildren()…
  assert.match(js, /const scrollSaved = \[\]/);
  assert.match(js, /if\s*\(\s*sc\.scrollTop\s*\|\|\s*sc\.scrollLeft\s*\)\s*scrollSaved\.push/);
  // …and restored only on nodes re-attached by the rebuild (still connected).
  assert.match(js, /if\s*\(\s*sc\.isConnected\s*\)\s*\{\s*sc\.scrollTop\s*=\s*top\s*;\s*sc\.scrollLeft\s*=\s*left\s*;\s*\}/);
});

test("renderer wires a column's linkField to a new-tab anchor", async () => {
  const res = await dispatch("GET", "/app/runtime.js");
  const js = res.body ?? "";
  // A column declaring `linkField` renders its text as a link to that field's
  // URL, opened safely in a new tab. Guard the whole shape so the feature can't
  // silently regress: the field is read, http(s) is required, and the anchor
  // opens in a new tab with a hardened rel.
  assert.match(js, /col\.linkField/);
  assert.match(js, /\^https\?:/);
  assert.match(js, /target: "_blank"/);
  assert.match(js, /rel: "noopener noreferrer"/);
});

test("renderer wires a column's badge to a tone-classed pill shown only when present", async () => {
  const res = await dispatch("GET", "/app/runtime.js");
  const js = res.body ?? "";
  // A column declaring `badge` renders a compact circular pill (e.g. a red "1"
  // flagging an incident) only when the field value is non-empty; an empty value
  // leaves the cell blank so the column is unobtrusive until it matters. Guard
  // the shape: presence-gated on the trimmed field, tone is allow-listed
  // (default danger), the label defaults to "1", and the full field text becomes
  // the tooltip.
  assert.match(js, /if\s*\(col\.badge\)/);
  assert.match(js, /rawText\.trim\(\)\s*===\s*""/);
  assert.match(js, /t\s*===\s*"warn"\s*\|\|\s*t\s*===\s*"ok"\s*\|\|\s*t\s*===\s*"info"\s*\?\s*t\s*:\s*"danger"/);
  assert.match(js, /col\.badge\.label\s*==\s*null\s*\?\s*"1"/);
  assert.match(js, /class:\s*"pc-badge pc-badge-"\s*\+\s*tone/);
  assert.match(js, /title:\s*rawText/);
  assert.match(js, /"aria-label":\s*rawText/);
  // Even a blank badge cell stamps data-label, upholding the "every td carries
  // data-label" invariant so empty and non-empty badge cells stay consistent
  // (the mobile pc-mcell-chip:empty rule still collapses it — attributes don't
  // defeat :empty).
  assert.match(
    js,
    /rawText\.trim\(\)\s*===\s*""\s*\)\s*return el\("td",\s*\{ class: "pc-mcell pc-mcell-chip", "data-label": mlabel \}\)/,
  );
});

test("renderer interpolates a column's per-cell template into DOM text (#214)", async () => {
  const res = await dispatch("GET", "/app/runtime.js");
  const js = res.body ?? "";
  // A column declaring `template: "{{a}}/{{b}}"` renders one cell by splicing the
  // named row fields into a string, coerced to text and set only as DOM text
  // (never markup). Guard the whole shape so the primitive can't silently
  // regress: interpTemplate exists, replaces {{field}} tokens via a function
  // replacement (so a "$"-bearing value can't be reinterpreted as a replacement
  // pattern), coerces null/undefined to "" (unknown tokens render blank, no
  // throw), and gridCell prefers a string col.template over the raw field value
  // for the visible text while the badge stays keyed to the raw field.
  assert.match(js, /function interpTemplate\(tpl, row\)/);
  assert.match(js, /replace\(\/\\\{\\\{\(\[\^\{\}\]\+\)\\\}\\\}\/g,/);
  assert.match(js, /const key = name\.trim\(\);/);
  // Unknown tokens (no such own field) render blank and, crucially, an inherited
  // Object.prototype key (toString, constructor, …) counts as unknown rather than
  // resolving to prototype cruft — guard the own-property gate explicitly.
  assert.match(js, /Object\.prototype\.hasOwnProperty\.call\(row, key\) \? row\[key\] : null/);
  assert.match(js, /return v == null \? "" : String\(v\);/);
  // gridCell keeps the raw single-field value separate (drives the badge gate),
  // applies an opt-in col.format to the field text (#327), and lets a string
  // template win for the rendered text over that formatted/raw field value.
  assert.match(js, /const rawText = row\[col\.field\] == null \? "" : String\(row\[col\.field\]\);/);
  assert.match(js, /const fieldText = col\.format \? fmtCellValue\(col\.format, rawText\) : rawText;/);
  assert.match(js, /const text = typeof col\.template === "string" \? interpTemplate\(col\.template, row\) : fieldText;/);
});

test("renderer renders a column's subtitle as a muted second line, never an href (#257)", async () => {
  const res = await dispatch("GET", "/app/runtime.js");
  const js = res.body ?? "";
  // A column may render an optional muted second line beneath the primary text
  // (the identity key under a title, GitHub/Linear style). The value comes from
  // col.subtitleField (raw) or col.subtitleTemplate (interpolated), null/absent →
  // "" → no extra line. Guard the shape: subtitleTemplate wins via interpTemplate,
  // the subtitle is emitted as a .pc-cell-sub DOM-text line, and — crucially for
  // the security posture — it is NEVER an href source (only linkField/keyField
  // drive anchors; the subtitle stays plain text).
  assert.match(js, /col\.subtitleField != null && row\[col\.subtitleField\] != null \? String\(row\[col\.subtitleField\]\) : ""/);
  assert.match(js, /const subText = typeof col\.subtitleTemplate === "string" \? interpTemplate\(col\.subtitleTemplate, row\) : subRaw;/);
  assert.match(js, /class: "pc-cell-sub"/);
  // Absent subtitle (empty) and no truncation collapses back to the single inline
  // node, so existing grids render exactly as before (backward compatible).
  assert.match(js, /if \(subText === "" && !truncate\) return el\("td", td, primary\);/);
});

test("renderer truncates a column to one line with an ellipsis + full-text tooltip (#257)", async () => {
  const res = await dispatch("GET", "/app/runtime.js");
  const js = res.body ?? "";
  // col.truncate:true clamps the primary (and any subtitle) line to a single row
  // with an ellipsis, carrying the full value in a native title= tooltip and
  // aria-label so the clipped text stays recoverable on hover and to assistive
  // tech. Guard the shape: opt-in on `=== true`, a .pc-truncate class is added to
  // the line, and the full text is mirrored into title/aria-label.
  assert.match(js, /const truncate = col\.truncate === true;/);
  assert.match(js, /"pc-cell-main"\s*\+\s*\(truncate \? " pc-truncate" : ""\)/);
  assert.match(js, /mainAttrs\.title = primaryText; mainAttrs\["aria-label"\] = primaryText;/);
  // title/aria-label are NOT inherited by descendants in HTML, so a link cell's
  // <a> primary would miss the full-text tooltip/accessible name the wrapper div
  // carries. Guard that they're also mirrored onto the primary element itself when
  // it's a node (an anchor), so link cells get the same full-text recovery as text.
  assert.match(js, /if \(primary && typeof primary\.setAttribute === "function"\) \{/);
  assert.match(js, /primary\.setAttribute\("title", primaryText\); primary\.setAttribute\("aria-label", primaryText\);/);
  assert.match(js, /"pc-cell-sub"\s*\+\s*\(truncate \? " pc-truncate" : ""\)/);
});

test("renderer emits a <colgroup> sizing columns by width/weight (#257)", async () => {
  const res = await dispatch("GET", "/app/runtime.js");
  const js = res.body ?? "";
  // A column may declare an explicit `width` ("40%", "22rem") or a relative
  // integer `weight`, so table-layout:fixed stops splitting width equally. This
  // emits a <colgroup> of <col style="width:…"> (fixed layout honours <col>
  // widths). Guard the shape: an explicit width string wins verbatim, a positive
  // weight is normalised across weighted columns into a percentage of the width
  // the explicit columns leave (the remainder), unsized columns get no width
  // (share the remainder), and no colgroup is emitted at all when no column
  // declares sizing (so unsized grids are unchanged).
  assert.match(js, /function buildColgroup\(cols, extraCount\)/);
  assert.match(js, /if \(!hasSizing\) return null;/);
  assert.match(js, /function hasExplicitWidth\(col\)/);
  assert.match(js, /if \(hasExplicitWidth\(col\)\) return col\.width;/);
  assert.match(js, /Math\.round\(\(col\.weight \/ weightTotal\) \* remainderPct \* 100\) \/ 100 \+ "%"/);
  assert.match(js, /el\("col", w \? \{ style: "width:" \+ w \} : \{\}\)/);
  // Regression (#258 review): mixing explicit % widths with weighted columns
  // must not oversubscribe past 100% — weighted columns share only the remainder
  // (100 - sum of explicit %), and only when every explicit width is a
  // percentage (rem/px explicit widths fall back to a share of the full width).
  assert.match(js, /const remainderPct = allExplicitArePct \? Math\.max\(0, 100 - explicitPctTotal\) : 100;/);
  // Regression (#258 review): a column carrying both an explicit width and a
  // weight uses its width verbatim and never consumes its weight, so it must be
  // excluded from weightTotal or the truly-weighted columns' share is shrunk.
  assert.match(js, /if \(!hasExplicitWidth\(c\) && typeof c\.weight === "number" && c\.weight > 0\) weightTotal \+= c\.weight;/);
  assert.match(js, /function colWidthPct\(width\)/);
  // The colgroup precedes <thead> in the table, and only when sizing is present.
  assert.match(js, /\? el\("table", \{ class: tableClass \}, colgroup, thead, tbody\)/);
});

test("the shell styles the subtitle line muted and the truncate clamp to one line (#257)", async () => {
  const res = await dispatch("GET", "/");
  const html = res.body ?? "";
  // The muted subtitle line and the one-line clamp are styled in the shell CSS
  // (served with the shell HTML, like the other pc-grid rules). Guard both rules.
  const subRule = (html.match(/\.pc-cell-sub\s*\{[^}]*\}/) ?? [""])[0];
  assert.ok(subRule, ".pc-cell-sub rule must be present");
  assert.match(subRule, /color:var\(--nano-text-muted\)/);
  assert.match(subRule, /font-size:\.8rem/);
  const truncRule = (html.match(/\.pc-truncate\s*\{[^}]*\}/) ?? [""])[0];
  assert.ok(truncRule, ".pc-truncate rule must be present");
  assert.match(truncRule, /white-space:nowrap/);
  assert.match(truncRule, /overflow:hidden/);
  assert.match(truncRule, /text-overflow:ellipsis/);
});

test("renderer wires a column's processExplorer link to the console explorer", async () => {
  const res = await dispatch("GET", "/app/runtime.js");
  const js = res.body ?? "";
  // A column declaring `link: { kind: "processExplorer", keyField }` renders its
  // text as a link to the Nano console's explorer for the process instance whose
  // key is held in that field. Guard the whole shape so the primitive can't
  // silently regress: the discriminant + keyField are read, the key is trimmed
  // (whitespace-only keys don't produce a link), the console path is constructed
  // here (not from row data), the trimmed key is URL-encoded, and the anchor
  // opens in a new tab with a hardened rel.
  assert.match(js, /col\.link && col\.link\.kind === "processExplorer" && col\.link\.keyField/);
  assert.match(js, /String\(key\)\.trim\(\)/);
  assert.match(js, /const EXPLORER_PATH = "\/console\/explorer";/);
  assert.match(js, /EXPLORER_PATH \+ "\?instance="\s*\+\s*encodeURIComponent\(keyStr\)/);
  assert.match(js, /target:\s*"_blank"/);
  assert.match(js, /rel:\s*"noopener noreferrer"/);
  // Embedded in the console, a plain click routes the host explorer in place via
  // hostNavigate("processExplorer", {instance}) + preventDefault; a modified
  // click (new-tab intent) short-circuits so the native _blank anchor wins.
  assert.match(js, /hostNavigate\("processExplorer",\s*\{\s*instance:\s*keyStr\s*\}\)/);
  // Non-primary buttons (middle/right) and modified clicks keep the native
  // new-tab behavior; only a plain primary click routes in-host.
  assert.match(js, /ev\.button !== 0/);
  assert.match(js, /ev\.metaKey \|\| ev\.ctrlKey \|\| ev\.shiftKey \|\| ev\.altKey/);
  assert.match(js, /ev\.preventDefault\(\)/);
});

test("renderer binds a route param: parseRoute splits page/param, filters + text consume it (#134)", async () => {
  const res = await dispatch("GET", "/app/runtime.js");
  const js = res.body ?? "";
  // A route is #/<page>/<url-encoded-param>. parseRoute splits on the FIRST "/"
  // BEFORE decoding so a param carrying encoded slashes/hashes (a plan_key like
  // "owner/repo#123") survives; the param segment is decoded verbatim into PARAM.
  assert.match(js, /const slash = raw\.indexOf\("\/"\)/);
  assert.match(js, /const paramRaw = slash >= 0 \? raw\.slice\(slash \+ 1\) : ""/);
  assert.match(js, /param = paramRaw \? decodeURIComponent\(paramRaw\) : ""/);
  assert.match(js, /PARAM = parseRoute\(\)\.param/);
  // renderPage refreshes PARAM from the current route on every (re)render.
  assert.match(js, /const route = parseRoute\(\);\s*CURRENT = route\.page;\s*PARAM = route\.param;/s);
  // A datasource filter with { eqParam: true } binds its value to the live PARAM,
  // so one page template scopes every section to the selected entity.
  assert.match(js, /else if \(f\.eqParam\) qs\.push\("where=" \+ encodeURIComponent\(f\.field \+ ":" \+ PARAM\)\)/);
  // {{param}} interpolates into text nodes as DOM text (never markup). A function
  // replacement inserts PARAM literally, so replacement patterns inside a param id
  // can't be reinterpreted.
  assert.match(js, /function interpParam\(s\)/);
  assert.match(js, /replace\(\/\\\{\\\{param\\\}\\\}\/g, \(\) => PARAM\)/);
  assert.match(js, /interpParam\(node\.props\.text\)/);
  // A grid whose active filter binds to the route param renders zero rows (no data
  // request) when no param is present, rather than emitting a where clause of
  // field-colon-empty (server reads that as field equals empty string and would
  // surface empty-valued rows).
  assert.match(js, /const paramScoped = \(activeFilter \|\| \[\]\)\.some\(\(f\) => f && f\.eqParam\)/);
  assert.match(js, /paramScoped && PARAM === ""\s*\?\s*\{ rows: \[\] \}/s);
});

test("renderer wires a column's page link to an in-app scoped hash route", async () => {
  const res = await dispatch("GET", "/app/runtime.js");
  const js = res.body ?? "";
  // link: { kind: "page", page, keyField } → an in-app #/<page>/<key> hash link
  // (no new tab, no server hit). The route is built by the shared pageHashHref
  // helper: the page id is safe-id-validated, the key is trimmed + URL-encoded
  // into the param tail, and a blank/keyless cell stays text.
  assert.match(js, /col\.link && col\.link\.kind === "page" && col\.link\.page && col\.link\.keyField/);
  assert.match(js, /const href = pageHashHref\(col\.link\.page, row\[col\.link\.keyField\]\)/);
  // pageHashHref is the single source of truth: safe-id guard + encoded route.
  assert.match(js, /function pageHashHref\(page, key\)/);
  assert.match(js, /if \(!safePageId\(page\) \|\| keyStr === ""\) return ""/);
  assert.match(js, /"#\/" \+ encodeURIComponent\(page\) \+ "\/" \+ encodeURIComponent\(keyStr\)/);
  // In-app: NOT a new-tab link (no target/rel on this anchor).
  assert.match(js, /el\("a", \{ class: "pc-link", href \}, text\)/);
});

test("renderer groups a dataGrid by a field into persisted collapsible bands (waves)", async () => {
  const res = await dispatch("GET", "/app/runtime.js");
  const js = res.body ?? "";
  // groupBy partitions rows into collapsible groups; each header toggles its
  // members as a unit and the collapsed state is persisted (survives poll+reload).
  assert.match(js, /function appendRows\(rows\)/);
  assert.match(js, /const groupBy = p\.groupBy/);
  assert.match(js, /if \(!groupBy \|\| typeof groupBy !== "string"\) \{ for \(const row of rows\) renderRow\(row, null\); return; \}/);
  // Numeric-aware ascending group order (waves 1,2,10 sort naturally).
  assert.match(js, /const na = Number\(a\), nb = Number\(b\)/);
  // Collapsed state persisted per page + node + group value via the shared helpers.
  assert.match(js, /readCollapsed\(gkey, !!p\.groupDefaultCollapsed\)/);
  assert.match(js, /writeCollapsed\(gkey, gcollapsed\)/);
  assert.match(js, /"pc:collapsed:" \+ CURRENT \+ ":" \+ \(node\.id \|\| p\.title \|\| "grid"\) \+ ":g:" \+ gv/);
  // A collapsed group hides every member row; expanded restores data rows and
  // leaves detail rows at their own expansion state.
  assert.match(js, /m\.tr\.hidden = gcollapsed/);
  assert.match(js, /class: "pc-group-header"/);
  // The group toggle exposes its expanded/collapsed state to assistive tech,
  // mirroring makeCollapsible's header (screen readers announce the change).
  assert.match(js, /btn\.setAttribute\("aria-expanded", String\(!gcollapsed\)\)/);
  // refresh() renders through appendRows so grouping applies on every poll.
  assert.match(js, /tbody\.replaceChildren\(\);\s*appendRows\(rows\);/s);
});

test("renderer supports an opt-in sticky nav bar", async () => {
  const res = await dispatch("GET", "/app/runtime.js");
  const js = res.body ?? "";
  const css = (await dispatch("GET", "/")).body ?? "";
  // A bar nav with { sticky: true } gets the pc-sticky class (rails and card grids are excluded).
  assert.match(js, /const barSticky = variant === "bar" && p\.sticky === true/);
  assert.match(js, /\(barSticky \? " pc-sticky" : ""\)/);
  // The CSS pins it to the viewport top with a solid background.
  assert.match(css, /\.pc-bar\.pc-sticky \{[^}]*position:sticky[^}]*top:0/);
});

test("#471: a fill appView keeps its height when also collapsible (flex propagates through .pc-card-body)", async () => {
  const css = (await dispatch("GET", "/")).body ?? "";
  // makeCollapsible reparents a collapsible node's body (the iframe, for an appView) into a
  // `.pc-card-body`, so a `fill` appView's frame is no longer a direct flex child of
  // `.pc-appview-fill` and its `flex:1` stops applying. The shell CSS must make the collapse body a
  // grow-able flex column so `fill` propagates through it to the frame.
  assert.match(css, /\.pc-appview-fill \.pc-appview-frame \{[^}]*flex:1 1 auto/);
  assert.match(css, /\.pc-appview-fill \.pc-card-body \{[^}]*flex:1 1 auto[^}]*display:flex[^}]*flex-direction:column/);
});

test("renderer exposes an embed-gated host-navigation bridge", async () => {
  const res = await dispatch("GET", "/app/runtime.js");
  const js = res.body ?? "";
  // In-host navigation is gated on being embedded in a SAME-ORIGIN console
  // iframe: standalone (or a cross-origin framer, where postMessage to our own
  // origin could never be delivered) hostNavigate returns false so callers keep
  // the native new-window anchor. The payload is structured (target + params)
  // and posted to the console origin — the host builds its own route, so row
  // data can't smuggle a path. The same-origin gate reads parent.location.origin
  // in a try/catch (a cross-origin parent throws under the same-origin policy).
  assert.match(js, /window\.parent\.location\.origin === window\.location\.origin/);
  assert.match(js, /NANO_EMBEDDED = computeEmbedded\(\)/);
  assert.match(js, /function hostNavigate\(target, params\)/);
  assert.match(js, /if \(!NANO_EMBEDDED\) return false;/);
  assert.match(
    js,
    /window\.parent\.postMessage\(\s*\{\s*type:\s*"nano-navigate",\s*target:\s*target,\s*params:\s*params\s*\}\s*,\s*window\.location\.origin\s*\)/,
  );
  // The theme bridge reuses the same embed flag (no second window.parent probe).
  assert.match(js, /function installThemeBridge\(\)\s*\{\s*if \(!NANO_EMBEDDED\) return;/);
});

test("the renderer honours numeric actionForm fields", async () => {
  const res = await dispatch("GET", "/app/runtime.js");
  const js = res.body ?? "";
  // Fields declared `type: "number"` render a numeric <input> and their submitted
  // value is coerced to a real number (blank omitted so the action's default applies).
  assert.match(js, /f\.type === "number"/);
  assert.match(js, /Number\.isFinite\(num\)/);
  // Numeric branch sets inputmode="numeric" so mobile keyboards show a number pad.
  assert.match(js, /attrs\.inputmode = "numeric"/);
  // Blank and non-finite numeric values are omitted (continue) rather than sent,
  // so the action-side default applies and no raw string leaks through as a number.
  assert.match(js, /if \(t === ""\) continue;/);
  assert.match(js, /if \(!Number\.isFinite\(num\)\) continue;/);
});

test("the renderer honours boolean (checkbox) actionForm fields", async () => {
  const res = await dispatch("GET", "/app/runtime.js");
  const js = res.body ?? "";
  // Fields declared `type: "checkbox"` render a real <input type="checkbox">…
  assert.match(js, /f\.type === "checkbox"/);
  assert.match(js, /el\("input", \{ type: "checkbox" \}\)/);
  // …whose default checked state comes from `default`/`checked` on the field…
  assert.match(js, /f\.default === true \|\| f\.checked === true/);
  // …and whose submitted value is always a real boolean (never a string), so a
  // strict `=== true` check on the action side sees the intended value.
  assert.match(js, /variables\[k\] = input\.checked === true;/);
  // A post-submit reset restores a checkbox to its declared default (read off the
  // input's defaultChecked) rather than clearing `.value` (a no-op for a checkbox).
  assert.match(js, /input\.checked = input\.defaultChecked;/);
});

test("the renderer enforces required actionForm fields client-side, blocking submit with an inline hint", async () => {
  const res = await dispatch("GET", "/app/runtime.js");
  const js = res.body ?? "";
  // A field declared `required: true` is tracked in a Set and given an inline
  // error node; the label carries a danger-toned "*" marker before submit.
  assert.match(js, /required\.add\(f\.key\)/);
  assert.match(js, /reqMark = \(f\) =>/);
  assert.match(js, /class: "pc-req"/);
  // The input is marked aria-required, and a clear-on-edit handler wipes the hint
  // the moment the user starts fixing the field (input for text/number, change for
  // a checkbox).
  assert.match(js, /input\.setAttribute\("aria-required", "true"\)/);
  assert.match(js, /wireField\(f, input, ferr, "input"\)/);
  assert.match(js, /wireField\(f, input, ferr, "change"\)/);
  // Submit is GATED: an empty required text/number or an unchecked required
  // checkbox is "missing"; the first offender is focused and the submit RETURNS
  // early (never round-trips to the server).
  assert.match(js, /input\.checked !== true/);
  assert.match(js, /!Number\.isFinite\(Number\(val\)\)/);
  assert.match(js, /if \(firstInvalid\)/);
  assert.match(js, /Please fill in the required fields\./);
  assert.match(js, /firstInvalid\.focus\(\)/);
  assert.match(js, /input\.classList\.add\("pc-invalid"\)/);
  // Editing a required field after a blocked submit clears the summary banner too,
  // so "Please fill in the required fields." never lingers stale while correcting.
  assert.match(js, /msg\.textContent = "";\s*\n\s*msg\.className = "pc-msg";/);
  // A per-field custom message (`requiredMessage`) overrides the default "Required".
  assert.match(js, /reqMsg\.get\(k\) \|\| "Required"/);
  assert.match(js, /f\.requiredMessage/);
});

test("the shell styles required-field markers and inline field errors", async () => {
  const res = await dispatch("GET", "/");
  const html = res.body ?? "";
  // The "*" required marker and the inline per-field error both resolve through
  // the shared danger token, and an empty error node collapses (no reserved gap).
  assert.match(html, /\.pc-req \{ color:var\(--nano-danger\)/);
  assert.match(html, /\.pc-field-err \{ font-size:.75rem; color:var\(--nano-danger\)/);
  assert.match(html, /\.pc-field-err:empty \{ display:none; \}/);
  assert.match(html, /input\.pc-invalid/);
});

test("renderer makes collapsible nodes persist their state across sessions", async () => {
  // A node with `collapsible` gets a clickable header that hides/shows the card
  // body, and the collapsed state is written to localStorage keyed by the home
  // page id + node id so it survives a full reload / new session (not just the
  // refresh poll). Storage access is guarded so private-mode browsers can't
  // break render.
  const res = await dispatch("GET", "/app/runtime.js");
  const js = res.body ?? "";
  assert.match(js, /function makeCollapsible\(node, card\)/);
  assert.match(js, /if \(!props\.collapsible\) return card;/);
  // Seed from defaultCollapsed the first time, then from persisted state.
  assert.match(js, /readCollapsed\(storageKey, !!props\.defaultCollapsed\)/);
  // Namespaced, per-node storage key — keyed by the *current* page id so two
  // pages that reuse a node id don't share collapse state across navigation.
  assert.match(js, /"pc:collapsed:" \+ CURRENT \+ ":" \+ \(node\.id/);
  // Persist on toggle.
  assert.match(js, /writeCollapsed\(storageKey, collapsed\)/);
  // Every storage access is wrapped so a throwing localStorage can't break the UI.
  assert.match(js, /localStorage\.getItem\(key\)/);
  assert.match(js, /localStorage\.setItem\(key, val \? "1" : "0"\)/);
  assert.match(js, /catch \(e\) \{\s*return dflt;/);
  // And the wrapper is actually applied at the dispatch layer.
  assert.match(js, /makeCollapsible\(n, \(\/\*\* @type \{Record<string, Renderer>\} \*\/ \(RENDERERS\)\[n\.type\]/);
  // Non-card renderer output (e.g. text -> <p>) is nested whole inside a fresh
  // <section class="pc-card"> rather than having a <button>/<div> injected into
  // it — so the feature is valid markup across every node type, not just cards.
  assert.match(js, /const isCard = card\.tagName === "SECTION";/);
  assert.match(js, /const container = isCard \? card : el\("section", \{ class: "pc-card" \}\)/);
  assert.match(js, /body\.append\(card\)/);
  assert.match(js, /container\.append\(header, body\);\s*return container;/);
});

test("renderer surfaces a live row-count badge on a dataGrid's collapsible header (showCount)", async () => {
  // A dataGrid opting in via `showCount:true` renders a count pill that reflects the
  // currently-fetched, filtered (active-tab) row set, updates on every refresh (the
  // refreshMs poll and pc:refresh), and — because makeCollapsible re-homes it into the
  // collapse header — stays visible while the section is collapsed. Omitting showCount
  // is a no-op (backward-compatible).
  const res = await dispatch("GET", "/app/runtime.js");
  const js = res.body ?? "";
  // Opt-in badge, created only when showCount is set; class-tagged for re-homing + CSS.
  assert.match(js, /const countBadge = p\.showCount \? el\("span", \{ class: "pc-badge pc-count-badge"/);
  // The badge's accessible name carries the count (kept in sync on refresh) rather than a
  // bare aria-label that would override the number screen readers need to announce.
  assert.match(js, /"aria-label": rowCountLabel\(0\)/);
  assert.match(js, /function rowCountLabel\(n\) \{ return n \+ \(n === 1 \? " row" : " rows"\); \}/);
  // The <h2> (title and/or badge) renders when either the title or the badge is present.
  assert.match(js, /if \(p\.title \|\| countBadge\) \{/);
  // The badge is appended to the <h2>; the " " spacer is inserted only when a title is
  // present, so a badge-only header can't render (or store) a stray leading space.
  assert.match(js, /if \(countBadge\) \{ if \(p\.title\) h2\.append\(" "\); h2\.append\(countBadge\); \}/);
  // Every refresh rewrites the count from the fetched, filtered row set (poll + pc:refresh),
  // keeping both the visible text and the accessible label in sync.
  assert.match(js, /if \(countBadge\) \{ countBadge\.textContent = String\(rows\.length\); countBadge\.setAttribute\("aria-label", rowCountLabel\(rows\.length\)\); \}/);
  // makeCollapsible lifts the badge out of the <h2> before deriving the title (so the
  // count can't leak into the label) and re-homes it in the header so it stays visible
  // while collapsed (only the body is hidden).
  assert.match(js, /const countBadge = h2 && h2\.querySelector \? h2\.querySelector\("\.pc-count-badge"\) : null;/);
  assert.match(js, /if \(countBadge\) countBadge\.remove\(\);/);
  assert.match(js, /if \(countBadge\) header\.append\(countBadge\);/);
  // The derived collapse-header title is trimmed so a badge-only <h2> (no title) can't
  // leave a lone whitespace node as the label (or leak whitespace into the storage key).
  assert.match(js, /const titleText = props\.title \|\| \(h2 \? h2\.textContent\.trim\(\) : ""\) \|\| "Section";/);
});

test("the shell styles the row-count pill as a neutral count distinct from status badges", async () => {
  const res = await dispatch("GET", "/");
  const html = res.body ?? "";
  const rule = (html.match(/\.pc-count-badge\s*\{[^}]*\}/) ?? [""])[0];
  assert.ok(rule, ".pc-count-badge rule must be present");
  assert.match(rule, /background:var\(--nano-inset\)/);
  assert.match(rule, /color:var\(--nano-text\)/);
});

test("GET /app/pages/<id> returns the page json, 404 for unknown", async () => {
  const ok = await dispatch("GET", "/app/pages/home");
  assert.equal(ok.status, 200);
  assert.deepEqual(JSON.parse(ok.body ?? "{}").title, "Home");
  const miss = await dispatch("GET", "/app/pages/nope");
  assert.equal(miss.status, 404);
});

test("GET /app/pages indexes the available pages with titles + home flag", async () => {
  const res = await dispatch("GET", "/app/pages");
  assert.equal(res.status, 200);
  const body = JSON.parse(res.body ?? "{}");
  assert.equal(body.home, "home");
  const byId = Object.fromEntries((body.pages ?? []).map((p: { id: string }) => [p.id, p]));
  assert.deepEqual(byId.home, { id: "home", title: "Home", home: true });
  assert.deepEqual(byId.epic, { id: "epic", title: "Epic Coordination", home: false });
  // The exact index path must not be shadowed by the /app/pages/<id> prefix route.
  assert.equal((await dispatch("GET", "/app/pages/epic")).status, 200);
});

test("GET /app/pages is empty (not an error) when listing is unavailable", async () => {
  // listPages is optional — without it the index is an empty list, not a 500.
  const routes = createPagesRoutes({ pagesDir: "pages", homePage: "home", sourceName: "app" }, {
    db: fakeDb(),
    engine: fakeEngine().engine,
    readPage: async () => "{}",
  });
  const res = await makeRouter(routes)(req("GET", "/app/pages"));
  assert.equal(res.status, 200);
  assert.deepEqual(JSON.parse(res.body ?? "{}"), { pages: [], home: "home" });
});

test("the renderer routes between pages by hash and tears down grid polls", async () => {
  const res = await dispatch("GET", "/app/runtime.js");
  const js = res.body ?? "";
  // A page is chosen by the URL fragment (#/<page>), validated to a safe id, and
  // re-rendered on hashchange — proxy-safe because the hash never hits the server.
  assert.match(js, /const PAGE_ID = \/\^\[A-Za-z0-9_-/);
  assert.match(js, /function safePageId\(value\)/);
  assert.match(js, /function currentPage\(\)/);
  // The hash is parsed into a page + optional param by parseRoute(); the page
  // segment is decoded and safe-id-validated (falling back to HOME).
  assert.match(js, /function parseRoute\(\)/);
  assert.match(js, /const raw = \(location\.hash \|\| ""\)\.replace/s);
  assert.match(js, /if \(safePageId\(p\)\) \{ page = p; pageOk = true; \}/s);
  // A stray param is only carried when the page segment resolved to a real page,
  // so a malformed/unknown page (#/not-a-page/x) falls back to HOME without
  // inheriting x (which would otherwise silently scope home's eqParam grids).
  assert.match(js, /if \(pageOk\) \{ try \{ param = paramRaw \? decodeURIComponent\(paramRaw\) : ""; \}/s);
  assert.match(js, /location\.hash/);
  assert.match(js, /window\.addEventListener\("hashchange", renderPage\)/);
  assert.match(js, /async function renderPage\(\)/);
  // renderPage() fires from both hashchange and the matchMedia viewport handler,
  // so overlapping async renders must not apply out of order: each captures a
  // monotonic token and bails after its await if a newer render superseded it
  // (guarding both the success path and the stale error render).
  assert.match(js, /let renderSeq = 0/);
  assert.match(js, /const mySeq = \+\+renderSeq/);
  assert.match(js, /const doc = await getJSON\([\s\S]*?\);\s*if \(mySeq !== renderSeq\) return;/);
  assert.match(js, /catch \(e\) \{\s*if \(mySeq !== renderSeq\) return;/);
  // Navigation runs every registered disposer first, so a switched-away grid's
  // poll interval + pc:refresh listener are removed rather than leaking forever.
  assert.match(js, /const disposers = \[\]/);
  assert.match(js, /function teardown\(\)/);
  assert.match(js, /disposers\.push\(\(\) => document\.removeEventListener\("pc:refresh", refresh\)\)/);
  assert.match(js, /disposers\.push\(\(\) => clearInterval\(timer\)\)/);
});

test("the renderer ships a nav node (menu bar / rail) with in-app + external links", async () => {
  const res = await dispatch("GET", "/app/runtime.js");
  const js = res.body ?? "";
  // nav is a first-class node type.
  assert.match(js, /nav: renderNav/);
  assert.match(js, /function renderNav\(node\)/);
  // "rail" renders a side rail, "cards" a card grid; anything else is a horizontal bar.
  assert.match(js, /const variant = navVariant\(p\.variant\)/);
  assert.match(js, /"pc-nav pc-cards"/);
  assert.match(js, /"pc-nav pc-rail"/);
  assert.match(js, /"pc-nav pc-bar"/);
  // A page item becomes an in-app hash link, active-highlighted on the current page.
  assert.match(js, /const isPage = safePageId\(item\.page\)/);
  assert.match(js, /attrs\.href = "#\/" \+ encodeURIComponent\(item\.page\)/);
  assert.match(js, /item\.page === CURRENT/);
  assert.match(js, /aria-current/);
  // An external item is an http(s)-only, hardened new-tab link.
  assert.match(js, /\^https\?:\\\/\\\//);
  assert.match(js, /attrs\.rel = "noopener noreferrer"/);
  // items:"auto" (or omitted) enumerates every page from the index endpoint.
  assert.match(js, /getJSON\("\/app\/pages"\)/);
  // A rail is lifted into a left <aside>; the rest flow into a content column.
  assert.match(js, /pc-rail-wrap/);
  assert.match(js, /pc-layout/);
  assert.match(js, /pc-main-col/);
});

test("the renderer ships a button node that opens a copy-pasteable modal", async () => {
  const res = await dispatch("GET", "/app/runtime.js");
  const js = res.body ?? "";
  // button is a first-class node type.
  assert.match(js, /button: renderButton/);
  assert.match(js, /function renderButton\(node\)/);
  // A ghost variant renders the muted outline style; a button carries its modal.
  assert.match(js, /p\.variant === "ghost"/);
  assert.match(js, /btn\.addEventListener\("click", \(\) => openModal\(m\)\)/);
  // The modal is appended to <body>, is dismissable, and cleans up its keydown.
  assert.match(js, /function openModal\(m\)/);
  assert.match(js, /class: "pc-modal-overlay"/);
  assert.match(js, /"aria-modal": "true"/);
  assert.match(js, /if \(ev\.key === "Escape"\) \{ close\(\); return; \}/);
  assert.match(js, /document\.removeEventListener\("keydown", onKey\)/);
  // {{appBase}} in copy text is rebased onto the absolute mount root so an
  // external agent gets a fetchable URL.
  assert.match(js, /function resolveCopyText\(text\)/);
  assert.match(js, /split\("\{\{appBase\}\}"\)\.join\(APP_BASE\.toString\(\)\)/);
  // Copy is clipboard-first with a sandbox-safe execCommand fallback.
  assert.match(js, /async function copyToClipboard\(text\)/);
  assert.match(js, /navigator\.clipboard\.writeText/);
  assert.match(js, /document\.execCommand\("copy"\)/);
  // The fallback textarea is torn down in a finally so a throwing select()/
  // execCommand never leaves a detached node accreting in <body> on retry.
  assert.match(js, /finally \{ ta\.remove\(\); \}/);
  // The dialog carries an accessible name (labelled by its title, or a fallback
  // aria-label) so screen readers don't announce an unnamed dialog.
  assert.match(js, /"aria-labelledby": titleId/);
  assert.match(js, /"aria-label": "Dialog"/);
  // An open modal is registered with teardown() so a page switch disposes it
  // instead of leaking a stale overlay + document-level keydown listener.
  assert.match(js, /disposers\.push\(close\)/);
  // A manual close removes its own disposer entry, so repeated open/close cycles
  // don't accrete dead close() closures on the disposers stack.
  assert.match(js, /disposers\.indexOf\(close\)/);
  assert.match(js, /disposers\.splice\(i, 1\)/);
  // Focus is restored to the previously-focused element on close, and Tab is
  // trapped inside the dialog so it can't reach the inert page behind the overlay.
  assert.match(js, /const prevFocus = document\.activeElement/);
  assert.match(js, /if \(ev\.key !== "Tab"\) return/);
  assert.match(js, /ev\.preventDefault\(\); last\.focus\(\)/);
  assert.match(js, /ev\.preventDefault\(\); first\.focus\(\)/);
  // Only one modal opens at a time: a second open (e.g. double-click) is dropped
  // so overlays and document-level keydown listeners never stack.
  assert.match(js, /let modalOpen = false/);
  assert.match(js, /if \(modalOpen\) return/);
  assert.match(js, /modalOpen = true/);
  assert.match(js, /modalOpen = false/);
  // The aria-labelledby title id is unique per modal instance so it can't
  // collide with a pre-existing page id and mis-associate the label.
  assert.match(js, /let modalSeq = 0/);
  assert.match(js, /"pc-modal-title-" \+ \(\+\+modalSeq\)/);
});


test("row-action confirm/error route through the in-DOM modal, never native confirm()/alert() (#276)", async () => {
  // A sandboxed iframe without `allow-modals` makes window.confirm() return false
  // WITHOUT prompting and turns alert()/prompt() into no-ops — so every
  // confirm-guarded row action silently dead-ended (the !confirm(...) guard was
  // always true → fireAction never ran) and its errors vanished. The fix routes
  // both through urban's in-DOM openModal overlay, which works with no host
  // sandbox change.
  const res = await dispatch("GET", "/app/runtime.js");
  const js = res.body ?? "";
  // The confirm gate awaits an in-DOM dialog and only proceeds on a real choice.
  assert.match(js, /if \(ra\.confirm && !\(await confirmModal\(ra\.confirm\)\)\) return/);
  // Errors surface through the in-DOM alert instead of the suppressed native one.
  assert.match(js, /alertModal\(String\(e\.message \|\| e\)\)/);
  // The primitives exist and are built on the shared openModal overlay (no drift).
  assert.match(js, /function confirmModal\(message\)/);
  assert.match(js, /return new Promise\(\(resolve\) => \{/);
  assert.match(js, /function alertModal\(message\)/);
  // A dropped guarded open (a modal already showing) resolves false, never hangs.
  assert.match(js, /if \(!opened\) resolve\(false\)/);
  // openModal grew action buttons + a single-fire result callback so it can back a
  // decision dialog; a dismissal (Escape/backdrop/✕/page switch) resolves the
  // caller's default (dismissValue).
  assert.match(js, /Array\.isArray\(m\.actions\)/);
  assert.match(js, /resultValue = a\.value; close\(\);/);
  // Match the semantic call site only — teardown wraps onResult in a try/catch so
  // a throwing callback can't abort focus restoration, so don't pin the control flow.
  assert.match(js, /onResult\(resultValue\)/);
  // Defect-class guard: NO native confirm()/alert()/prompt() CALL (invoked with a
  // string/identifier/template argument) survives anywhere in the served bundle —
  // they are all false/no-ops under a sandboxed iframe. This also catches qualified
  // calls (window.confirm(...) / globalThis.alert(...)): the lookbehind only excludes
  // a preceding word char (so confirmModal(...) / alertModal(...) don't match), not a
  // preceding ".", so a member call still trips the guard. The argument-start class
  // covers string/template literals and identifier heads including $ and _
  // (e.g. confirm(_msg), alert($msg), prompt(`...`)). Empty-paren mentions in
  // comments (e.g. "native confirm()") are documentation, not calls, so are not matched.
  assert.doesNotMatch(js, /(?<!\w)(?:confirm|alert|prompt)\(\s*["'`$_a-zA-Z]/);
});


test("the renderer ships a data-bound prose/markdown list node (#274)", async () => {
  const res = await dispatch("GET", "/app/runtime.js");
  const js = res.body ?? "";
  // prose is a first-class node type alongside dataGrid.
  assert.match(js, /prose: renderProse/);
  assert.match(js, /function renderProse\(node\)/);
  // It binds a datasource like dataGrid via the SHARED dataUrl builder (no drift):
  // dataUrl is hoisted to module scope and used by both renderers.
  assert.match(js, /function dataUrl\(source, tbl, filters, order\)/);
  assert.match(js, /getJSON\(dataUrl\(data\.source, data\.table, activeFilter, data\.orderBy\)\)/);
  // A param-scoped list with no route param renders nothing (no field=empty query),
  // mirroring the grid's eqParam short-circuit.
  assert.match(js, /paramScoped && PARAM === ""/);
  // The active filter is Array.isArray-guarded (matching other malformed-schema
  // guards) so a truthy non-array filter degrades to [] instead of throwing on .some.
  assert.match(js, /const activeFilter = Array\.isArray\(data\.filter\) \? data\.filter : \[\]/);
  // Per-item: a header template (interpTemplate, text-only) over one markdown body field.
  assert.match(js, /el\("div", \{ class: "pc-prose-head" \}, interpTemplate\(headerTpl, row\)\)/);
  assert.match(js, /const bodyField = p\.body/);
  assert.match(js, /for \(const b of mdToNodes\(raw\)\) bodyEl\.append\(b\)/);
  // The reading measure is clamped to a sane ch range (default ~66) and applied inline.
  assert.match(js, /measure = Math\.max\(40, Math\.min\(100, Math\.round\(measure\)\)\)/);
  assert.match(js, /"max-width:" \+ measure \+ "ch"/);
  // Own-property gate on the body field (matching interpTemplate) so it can't pick
  // up prototype cruft.
  assert.match(js, /Object\.prototype\.hasOwnProperty\.call\(row, bodyField\)/);
  // It polls + honours pc:refresh like dataGrid, and registers disposers so a page
  // switch stops the poll / removes the listener.
  assert.match(js, /document\.addEventListener\("pc:refresh", refresh\)/);
  assert.match(js, /const timer = setInterval\(refresh, p\.refreshMs\)/);
  assert.match(js, /disposers\.push\(\(\) => clearInterval\(timer\)\)/);
  // It returns a pc-card with an <h2> title so makeCollapsible gives it
  // collapsible/defaultCollapsed parity for free.
  assert.match(js, /el\("h2", \{\}, p\.title\)/);
});

test("the prose renderer ships a safe, dependency-free markdown → DOM converter (#274)", async () => {
  const res = await dispatch("GET", "/app/runtime.js");
  const js = res.body ?? "";
  // Block + inline parsers exist.
  assert.match(js, /function mdToNodes\(src\)/);
  assert.match(js, /function mdInline\(text\)/);
  // NEVER innerHTML: the whole renderer builds DOM via el()/textContent only, so a
  // record's markdown body can't become an HTML/script injection vector.
  assert.doesNotMatch(js, /\.innerHTML\s*=/);
  // Nodes are materialised as known elements with text set via createTextNode.
  assert.match(js, /nodes\.push\(document\.createTextNode\(buf\)\)/);
  // Links are scheme-sanitised: only http(s)/mailto become anchors; anything else
  // degrades to plain label text (no javascript:/data: hrefs).
  assert.match(js, /function mdSafeHref\(href\)/);
  assert.match(js, /\^\(\?:https\?:\|mailto:\)/);
  assert.match(js, /el\("a", \{ href: href, target: "_blank", rel: "noopener noreferrer" \}/);
  // Emphasis, strong, inline code, headings, lists, quotes, fences are supported.
  assert.match(js, /el\("strong", \{\}/);
  assert.match(js, /el\("em", \{\}/);
  assert.match(js, /el\("code", \{ class: "pc-md-code" \}/);
  assert.match(js, /el\("pre", \{ class: "pc-md-pre" \}/);
  assert.match(js, /el\("blockquote", \{ class: "pc-md-quote" \}/);
  // Thematic breaks emit a themed <hr> (styled via .pc-md-hr), not a bare default rule.
  assert.match(js, /el\("hr", \{ class: "pc-md-hr" \}\)/);
  assert.match(js, /const MD_UL = \/\^\[-\*\+\]\\s\+\//);
  assert.match(js, /const MD_OL = \/\^\\d\+\[\.\)\]\\s\+\//);
  // Underscore emphasis is word-boundary guarded so snake_case identifiers survive.
  assert.match(js, /function mdIsWordChar\(c\)/);
  assert.match(js, /!mdIsWordChar\(s\[i - 1\]\)/);
  // The markdown code backtick is a literal in the standalone runtime source.
  assert.match(js, /const MD_BACKTICK = "`"/);
});

test("the shell styles the prose/markdown list at a comfortable reading measure (#274)", async () => {
  const res = await dispatch("GET", "/");
  const html = res.body ?? "";
  // The list stacks items; each body is clamped to ~66ch by default (the JS sets
  // the per-node measure inline, this is the no-JS fallback).
  assert.match(html, /\.pc-prose-list \{[^}]*flex-direction:column[^}]*\}/);
  assert.match(html, /\.pc-prose-body \{ max-width:66ch; \}/);
  // The item header is a small muted caption; markdown blocks reuse --nano-* tokens.
  assert.match(html, /\.pc-prose-head \{/);
  assert.match(html, /\.pc-md-pre \{[^}]*var\(--nano-inset\)[^}]*\}/);
  assert.match(html, /\.pc-md-quote \{[^}]*var\(--nano-edge-strong\)[^}]*\}/);
  // Thematic breaks are themed via --nano-* tokens, matching the other markdown blocks.
  assert.match(html, /\.pc-md-hr \{[^}]*var\(--nano-edge\)[^}]*\}/);
  assert.match(html, /\.pc-prose-body a \{ color:var\(--nano-accent-strong\); \}/);
});


test("GET /app/data/<source>/<table> returns rows", async () => {
  const res = await dispatch("GET", "/app/data/app/orders");
  assert.equal(res.status, 200);
  const body = JSON.parse(res.body ?? "{}");
  assert.equal(body.rows.length, 1);
  assert.equal(body.rows[0].status, "new");
});

test("GET /app/data rejects unknown source, invalid + unknown table", async () => {
  assert.equal((await dispatch("GET", "/app/data/other/orders")).status, 404);
  const { router } = build();
  const unknownTable = await router(req("GET", "/app/data/app/customers"));
  assert.equal(unknownTable.status, 404);
});

test("GET /app/data whitelists filter columns", async () => {
  const { router } = build();
  const good = await router(req("GET", "/app/data/app/orders", { query: "where=status:new" }));
  assert.equal(good.status, 200);
  const bad = await router(req("GET", "/app/data/app/orders", { query: "where=evil:1" }));
  assert.equal(bad.status, 400);
});

test("#338: GET /app/data?count=1 returns a COUNT(*), honouring the same whitelisted where", async () => {
  // count mode issues a COUNT(*) (not SELECT *) so a nav badge can show a live
  // number without transferring rows; the where filter is still column-whitelisted.
  let seenSql = "";
  let seenParams: unknown[] = [];
  const { router } = build({
    query: async (sql: string, params?: unknown[]) => {
      if (/PRAGMA table_info/i.test(sql)) {
        return [{ name: "id" }, { name: "status" }, { name: "total" }];
      }
      seenSql = sql;
      seenParams = params ?? [];
      return [{ n: 7 }];
    },
  });
  const res = await router(req("GET", "/app/data/app/orders", { query: "count=1&where=status:new" }));
  assert.equal(res.status, 200);
  assert.equal(JSON.parse(res.body ?? "{}").count, 7);
  assert.match(seenSql, /SELECT COUNT\(\*\) AS n FROM/i, "count mode must issue a COUNT(*), not SELECT *");
  assert.doesNotMatch(seenSql, /LIMIT/i, "a count has no LIMIT");
  assert.deepEqual(seenParams, ["new"], "the where value is still bound as a parameter");

  // An unknown filter column is rejected in count mode too (no whitelist bypass).
  const bad = await router(req("GET", "/app/data/app/orders", { query: "count=1&where=evil:1" }));
  assert.equal(bad.status, 400);
});

test("POST /app/actions/start/<process> creates an instance", async () => {
  const { router, calls } = build();
  const res = await router(req("POST", "/app/actions/start/my-proc", { body: { variables: { a: 1 } } }));
  assert.equal(res.status, 200);
  assert.equal(JSON.parse(res.body ?? "{}").processInstanceKey, "pi-42");
  assert.equal(calls.created.length, 1);
  assert.equal(calls.created[0].processDefinitionId, "my-proc");
  assert.deepEqual(calls.created[0].variables, { a: 1 });
});

test("POST /app/actions/cancel cancels, 400 without a key", async () => {
  const { router, calls } = build();
  const ok = await router(req("POST", "/app/actions/cancel", { body: { processInstanceKey: "pi-9" } }));
  assert.equal(ok.status, 200);
  assert.deepEqual(calls.canceled, ["pi-9"]);
  const bad = await router(req("POST", "/app/actions/cancel", { body: {} }));
  assert.equal(bad.status, 400);
});

test("POST /app/actions/cancel uses the injected cancel primitive and returns its result", async () => {
  const seen: string[] = [];
  const cancel: PagesDeps["cancel"] = async (key) => {
    seen.push(key);
    return { ok: true, processInstanceKey: key, state: "TERMINATED", reconciled: 1 };
  };
  const { router } = build({}, { cancel });
  const res = await router(req("POST", "/app/actions/cancel", { body: { processInstanceKey: "pi-7" } }));
  assert.equal(res.status, 200);
  assert.deepEqual(seen, ["pi-7"]);
  assert.deepEqual(JSON.parse(res.body ?? "{}"), {
    ok: true,
    processInstanceKey: "pi-7",
    state: "TERMINATED",
    reconciled: 1,
  });
});

test("POST /app/actions/cancel surfaces a 502 when the cancel primitive reports failure", async () => {
  const cancel: PagesDeps["cancel"] = async (key) => ({
    ok: false,
    processInstanceKey: key,
    state: "ACTIVE",
    reconciled: 0,
    error: "engine rejected the cancellation",
  });
  const { router } = build({}, { cancel });
  const res = await router(req("POST", "/app/actions/cancel", { body: { processInstanceKey: "pi-8" } }));
  assert.equal(res.status, 502);
  assert.equal(JSON.parse(res.body ?? "{}").ok, false);
  assert.match(JSON.parse(res.body ?? "{}").error, /engine rejected/);
});

test("POST /app/actions/cancel maps a throwing cancel primitive to a 502", async () => {
  const cancel: PagesDeps["cancel"] = async () => {
    throw new Error("boom");
  };
  const { router } = build({}, { cancel });
  const res = await router(req("POST", "/app/actions/cancel", { body: { processInstanceKey: "pi-x" } }));
  assert.equal(res.status, 502);
  assert.equal(JSON.parse(res.body ?? "{}").ok, false);
});

test("POST /app/actions/message publishes, 400 on missing fields", async () => {
  const { router, calls } = build();
  const ok = await router(req("POST", "/app/actions/message", {
    body: { name: "answered", correlationKey: "k1", variables: { answer: "yes" } },
  }));
  assert.equal(ok.status, 200);
  assert.equal(calls.messages.length, 1);
  assert.equal(calls.messages[0].name, "answered");
  const noName = await router(req("POST", "/app/actions/message", { body: { correlationKey: "k" } }));
  assert.equal(noName.status, 400);
  const noKey = await router(req("POST", "/app/actions/message", { body: { name: "m" } }));
  assert.equal(noKey.status, 400);
});

test("GET /app/data quotes table/column identifiers in the emitted SQL", async () => {
  const seen: string[] = [];
  const db = fakeDb({
    query: async (sql: string) => {
      seen.push(sql);
      if (/PRAGMA table_info/i.test(sql)) {
        return [{ name: "id" }, { name: "status" }, { name: "total" }];
      }
      return [{ id: 1 }];
    },
  });
  const routes = createPagesRoutes({ pagesDir: "pages", homePage: "home", sourceName: "app" }, {
    db,
    engine: fakeEngine().engine,
    readPage: async () => "{}",
  });
  const router = makeRouter(routes);
  const res = await router(req("GET", "/app/data/app/orders", {
    query: "where=status:new&order=total:desc",
  }));
  assert.equal(res.status, 200);
  const pragma = seen.find((s) => /PRAGMA table_info/i.test(s))!;
  assert.match(pragma, /table_info\("orders"\)/);
  const select = seen.find((s) => /^SELECT/.test(s))!;
  assert.match(select, /FROM "orders"/);
  assert.match(select, /WHERE "status" = \?/);
  assert.match(select, /ORDER BY "total" DESC/);
});

test("GET /app/data returns a structured 500 when the SELECT query throws", async () => {
  const db = fakeDb({
    query: async (sql: string) => {
      if (/PRAGMA table_info/i.test(sql)) return [{ name: "id" }, { name: "status" }];
      throw new Error("disk gone");
    },
  });
  const routes = createPagesRoutes({ pagesDir: "pages", homePage: "home", sourceName: "app" }, {
    db,
    engine: fakeEngine().engine,
    readPage: async () => "{}",
  });
  const res = await makeRouter(routes)(req("GET", "/app/data/app/orders"));
  assert.equal(res.status, 500);
  assert.match(JSON.parse(res.body ?? "{}").error, /disk gone/);
});

test("rowLimit respects an explicit 0 and falls back for non-finite values", async () => {
  const limits: string[] = [];
  const mkDb = () => fakeDb({
    query: async (sql: string) => {
      if (/PRAGMA table_info/i.test(sql)) return [{ name: "id" }];
      const m = sql.match(/LIMIT (\S+)/);
      if (m) limits.push(m[1]);
      return [];
    },
  });
  const run = async (rowLimit: number | undefined) => {
    const routes = createPagesRoutes({ pagesDir: "p", homePage: "h", sourceName: "app", rowLimit }, {
      db: mkDb(),
      engine: fakeEngine().engine,
      readPage: async () => "{}",
    });
    return makeRouter(routes)(req("GET", "/app/data/app/orders"));
  };
  await run(0);
  await run(Infinity);
  await run(undefined);
  assert.deepEqual(limits, ["0", "200", "200"]);
});

test("the shell ships a mobile @media block that flips a dataGrid into a card list (#268)", async () => {
  const res = await dispatch("GET", "/");
  const html = res.body ?? "";
  // Tier 0 — zero-declaration responsive default: a single (max-width) breakpoint
  // reflows every app for a phone. The dense dataGrid — the one primitive CSS
  // alone can't reflow — flips from a wide <table> to a stacked card list purely
  // from the per-cell data-label the renderer stamps on (no JS branching).
  const media = unexempt(mobileMedia(html));
  assert.ok(media, "a (max-width) media block must be present");
  // thead hidden, rows/cells become blocks (the card flip).
  assert.match(media, /table\.pc-grid colgroup, table\.pc-grid thead \{ display:none; \}/);
  assert.match(media, /table\.pc-grid, table\.pc-grid tbody, table\.pc-grid tr, table\.pc-grid td \{ display:block[^}]*\}/);
  // The column header prefixes each value as a label:value line via data-label.
  assert.match(media, /td\[data-label\]::before \{ content:attr\(data-label\)/);
  // The derived title leads the card with no caption; a badge column is a chip.
  assert.match(media, /td\.pc-mcell-primary::before \{ content:none; \}/);
  assert.match(media, /td\.pc-mcell-chip::before \{ content:none; \}/);
  // An empty badge cell (blank field value) carries the chip class but no content;
  // it must collapse on mobile so it doesn't leave a stray blank flex row in the card.
  assert.match(media, /td\.pc-mcell-chip:empty \{ display:none; \}/);
  // Low-value (hidden) columns drop off the card until the row's More toggle opens them.
  assert.match(media, /td\.pc-mcell-hidden \{ display:none; \}/);
  assert.match(media, /tr\.pc-open td\.pc-mcell-hidden \{ display:flex; \}/);
});

test("the shell mobile block turns the nav into cards and stacks buttons/form actions (#268, #484)", async () => {
  const res = await dispatch("GET", "/");
  const html = res.body ?? "";
  const media = mobileMedia(html);
  const desktop = html.slice(0, html.indexOf(media));
  // Every nav variant becomes the launcher card grid; nothing scrolls sideways any more.
  assert.match(media, /\.pc-nav \.pc-nav-items, \s*\.pc-nav \.pc-nav-secondary \{ display:grid/);
  assert.doesNotMatch(media, /\.pc-bar[^{]*\{[^}]*overflow-x:auto/);
  // The same card rules apply to variant:"cards" at every width.
  assert.match(desktop, /\n\.pc-cards \.pc-nav-items, \.pc-cards \.pc-nav-secondary \{ display:grid/);
  // Sticky pins the compact menu row only: never the open home grid, never in a drill-down.
  assert.match(media, /\.pc-bar\.pc-sticky\.pc-nav-home, body\[data-drill\] \.pc-bar\.pc-sticky \{ position:static; \}/);
  // Desktop: bar and rail keep their layout and the narrow-only controls don't exist.
  assert.match(desktop, /\.pc-bar \.pc-nav-items, \.pc-bar \.pc-nav-secondary \{ display:flex; gap:\.25rem; flex-wrap:wrap; \}/);
  assert.match(desktop, /\.pc-rail \.pc-nav-items, \.pc-rail \.pc-nav-secondary \{ display:flex; flex-direction:column/);
  assert.match(desktop, /\.pc-nav-toggles, \.pc-detail-bar \{ display:none; \}/);
  assert.match(media, /\.pc-buttonrow \.pc-btn, \.pc-card \.pc-btn \{ width:100%; \}/);
  assert.match(media, /\.pc-modal-actions \{ flex-direction:column; \}/);
  // Row actions stack full-width under the card body.
  assert.match(media, /td\.pc-row-actions \{ display:flex/);
  // A stretched tap target exists on narrow card lists only.
  assert.match(media, /tr\.pc-tappable \.pc-stretch::after \{ content:""; position:absolute; inset:0/);
  assert.equal(html.split(".pc-stretch::after {").length, 2, "only the mobile block stretches");
  // Embedded, the duplicated title and docs badge go; standalone keeps them.
  assert.match(media, /html\[data-embedded\] \.pc-nav \.pc-nav-title, html\[data-embedded\] \.pc-apidocs/);
  // The per-row "More" toggle is base-hidden (outside the media block) so a grid
  // with hidden-column hints renders unchanged on desktop, shown only on mobile.
  assert.match(html, /\.pc-mcard-toggle \{ display:none; \}/);
  assert.match(media, /\.pc-mcard-toggle \{ display:block/);
});

test("the mobile breakpoint has one source of truth shared by CSS and matchMedia (#268)", async () => {
  // AGENTS.md: no drift surfaces. The breakpoint must appear identically in the
  // shell CSS @media and the runtime's matchMedia — both interpolated from the
  // schema's MOBILE_MAX_WIDTH constant — so "narrow" can never diverge between the
  // pure-CSS card flip and the Tier-2 JS mode-switch.
  const shell = (await dispatch("GET", "/")).body ?? "";
  const js = (await dispatch("GET", "/app/runtime.js")).body ?? "";
  assert.deepEqual(
    [...shell.matchAll(/@media \(max-width:([^)]*)\)/g)].map((m) => m[1]),
    [MOBILE_MAX_WIDTH],
  );
  assert.deepEqual(
    [...js.matchAll(/window\.matchMedia\("\(max-width:([^)]*)\)"\)/g)].map((m) => m[1]),
    [MOBILE_MAX_WIDTH],
  );
});

test("the renderer classifies grid columns into mobile card regions by convention (#268)", async () => {
  const res = await dispatch("GET", "/app/runtime.js");
  const js = res.body ?? "";
  // Tier 0 heuristic (classifyColumns): the first non-badge column is the card
  // title (primary), a badge column is a status chip, the rest are secondary
  // label:value rows. Tier 1 refines it — mobile.priority ("primary"|"secondary"
  // |"hidden") wins, and an explicit "primary" suppresses the auto title pick.
  assert.match(js, /function classifyColumns\(cols\)/);
  assert.match(js, /const explicitPrimary = list\.some\(\(c\) => c && c\.mobile && c\.mobile\.priority === "primary"\);/);
  assert.match(js, /if \(pr === "primary"\) return "primary";/);
  assert.match(js, /if \(pr === "hidden"\) return "hidden";/);
  assert.match(js, /if \(col && col\.badge\) return "chip";/);
  assert.match(js, /if \(!titleTaken\) \{ titleTaken = true; return "primary"; \}/);
});

test("the renderer stamps every grid cell with a data-label + mobile role class (#268)", async () => {
  const res = await dispatch("GET", "/app/runtime.js");
  const js = res.body ?? "";
  // Every td carries data-label (the mobile.label override or the column header)
  // and a pc-mcell-<role> class so the card flip is pure CSS. The role is derived
  // per column (classifyColumns) and threaded through gridCell into cellTd.
  assert.match(js, /col\.mobile && typeof col\.mobile\.label === "string"\s*\n?\s*\? col\.mobile\.label/);
  assert.match(js, /const mob = \{ class: "pc-mcell pc-mcell-" \+ mrole, "data-label": mlabel \};/);
  assert.match(js, /function gridCell\(col, row, role\)/);
  assert.match(js, /const cells = cols\.map\(\(c, i\) => gridCell\(c, row, roles\[i\]\)\);/);
  assert.match(js, /return cellTd\(primary, text, subText, truncate, mob\);/);
  // cellTd applies the mobile attrs to whichever td shape it returns.
  assert.match(js, /function cellTd\(primary, primaryText, subText, truncate, tdAttrs\)/);
  assert.match(js, /const td = tdAttrs \|\| \{\};/);
});

test("the renderer adds a per-row More toggle only when a column is mobile-hidden (#268)", async () => {
  const res = await dispatch("GET", "/app/runtime.js");
  const js = res.body ?? "";
  // Tier 1: mobile:{priority:"hidden"} columns are revealed behind a per-row
  // "More" toggle. The toggle cell is base-hidden and shown only inside the
  // mobile @media, so desktop is unchanged; it appears only when the grid
  // actually has a hidden column. The cell is built by the shared mobileMoreCell
  // helper and appended to the row (both the top-level grid and child grids use it).
  assert.match(js, /const hasHidden = roles\.indexOf\("hidden"\) >= 0;/);
  assert.match(js, /if \(hasHidden\) tr\.append\(mobileMoreCell\(tr\)\);/);
  assert.match(js, /function mobileMoreCell\(tr\)/);
  assert.match(js, /class: "pc-mcard-toggle"/);
  assert.match(js, /const open = tr\.classList\.toggle\("pc-open"\);/);
  assert.match(js, /moreBtn\.textContent = open \? "Less" : "More";/);
});

test("the per-row More toggle exposes its reveal state via aria-expanded (#268)", async () => {
  const res = await dispatch("GET", "/app/runtime.js");
  const js = res.body ?? "";
  // The toggle is a button that shows/hides card content, so assistive tech needs
  // aria-expanded: it starts collapsed ("false") and is updated on every toggle.
  assert.match(js, /"aria-expanded": "false"/);
  assert.match(js, /moreBtn\.setAttribute\("aria-expanded", String\(open\)\);/);
});

test("child grids reuse the same per-row More toggle for hidden columns (#268)", async () => {
  const res = await dispatch("GET", "/app/runtime.js");
  const js = res.body ?? "";
  // Child grids classify columns into the same mobile roles (including "hidden"),
  // so — like the top-level grid — they must render the shared More toggle, or a
  // mobile:{priority:"hidden"} child column would be permanently unreachable on a
  // narrow viewport. Derived from the same mobileMoreCell helper (no drift).
  assert.match(js, /const chasHidden = croles\.indexOf\("hidden"\) >= 0;/);
  assert.match(js, /if \(chasHidden\) ctr\.append\(mobileMoreCell\(ctr\)\);/);
});

test("child grids support per-row detail expansion, collapsed by default (#332)", async () => {
  const res = await dispatch("GET", "/app/runtime.js");
  const js = res.body ?? "";
  // A child grid opts into per-row expansion with a `detail` (alias `expandable`)
  // block that reuses the top-level grid's detailPanel() — so a nested table (e.g.
  // a Convergence "Rounds" child) can render each row as an expandable, collapsed
  // affordance instead of dumping the whole history flat.
  assert.match(js, /const cdetail = cg\.detail \|\| cg\.expandable \|\| null;/);
  assert.match(js, /const chasExpand = cdetail != null;/);
  // The expander shares the top-level detail look and the shared chevronToggle()
  // factory: a pc-chevron disclosure button in a pc-row-actions cell, revealing
  // detailPanel(cr, cdetail) in a following row. setChevronOpen seeds the glyph +
  // aria-expanded from the persisted collapse state so they can't drift.
  // The panel's escalation form (if any) is threaded a child-scoped onSuccess so
  // answering it re-fetches only this child grid (load()), not the whole page (#333).
  assert.match(js, /const ctoggle = chevronToggle\("Toggle row details"\);\s*setChevronOpen\(ctoggle, !collapsed\);/);
  assert.match(js, /cells\.push\(el\("td", \{ class: "pc-row-actions" \}, ctoggle\)\);/);
  assert.match(js, /cdtr\.firstChild\.append\(cbar, detailPanel\(cr, cdetail, \(\) => load\(\)\)\)/);
  // Rows are collapsed by default; detail.defaultCollapsed/detail.collapsed (both
  // defaulting to true) seed the initial state.
  assert.match(js, /cdetail\.defaultCollapsed != null/);
  assert.match(js, /cdetail\.collapsed != null/);
  // detailPanel is now config-parametrised so the top-level grid and child grids
  // share one implementation (link + fields + nested children + form). Its optional
  // onSuccess lets each caller scope the form's post-answer refresh (#333).
  assert.match(js, /function detailPanel\(row, cfg, onSuccess\)/);
  assert.match(js, /const d = cfg \|\| detail;/);
});

test("child-grid per-row collapse state is persisted across the refresh poll (#332)", async () => {
  const res = await dispatch("GET", "/app/runtime.js");
  const js = res.body ?? "";
  // The top-level grid rebuilds each child grid on every refreshMs poll, so an
  // open row would collapse on the next tick without durable state. Per-row
  // collapse is persisted in localStorage — keyed by page + node + parent
  // discriminator + child rowKey — via the same readCollapsed/writeCollapsed
  // helpers groupBy group-collapse uses, so it survives both the poll and a full
  // reload.
  assert.match(js, /const cskey = ckeyBase && crk != null \? ckeyBase \+ crk : null;/);
  assert.match(js, /readCollapsed\(cskey, cdefaultCollapsed\)/);
  assert.match(js, /if \(cskey && !narrow\) writeCollapsed\(cskey, !open\);/);
  assert.match(js, /"pc:collapsed:" \+ CURRENT \+ ":" \+ cnodeId \+ ":" \+ cchildId/);
});

test("child-grid collapse key is scoped by row[cg.parentField], not the parent grid's rowKey (#332)", async () => {
  const res = await dispatch("GET", "/app/runtime.js");
  const js = res.body ?? "";
  // The parent-row discriminator in the localStorage key MUST be the value the
  // child grid is queried by (row[cg.parentField]) — NOT rowKeyOf(row), which is
  // null whenever the top-level grid declares no `rowKey`. With the old rowKeyOf
  // key every parent row collapsed under the literal "_", so opening one parent's
  // child row silently toggled the same-keyed child row under every other parent.
  assert.match(
    js,
    /const cparentKey = cg\.parentField != null && row\[cg\.parentField\] != null\s*\?\s*String\(row\[cg\.parentField\]\) : null;/,
  );
  // No safe key ⇒ persistence disabled (ckeyBase null), never a colliding "_".
  assert.match(js, /const ckeyBase = cparentKey == null \? null/);
  assert.doesNotMatch(js, /cparentKey == null \? "_" : cparentKey/);
});

test("child-grid detail panel never falls back to the top-level grid's form (#332)", async () => {
  const res = await dispatch("GET", "/app/runtime.js");
  const js = res.body ?? "";
  // detailPanel(cr, cdetail) renders a child grid's own detail config. Its form is
  // built from d.form (the panel's own config): when the child config declares no
  // `form` the panel must have NO form — it must NOT implicitly reuse the top-level
  // grid's detail.form. So the shared buildDetailForm uses its `f` argument verbatim
  // (returning null when it is missing) rather than falling back to detail.form.
  assert.match(js, /const form = buildDetailForm\(d\.form, row,/);
  assert.match(js, /function buildDetailForm\(f, row, onSuccess\) \{\s*if \(!f \|\| !row\[f\.showWhenField\]\) return null;/);
  assert.doesNotMatch(js, /d\.form \|\| \(?detail/);
});

test("child-grid and top-level detail forms thread different post-answer refreshes (#333)", async () => {
  const res = await dispatch("GET", "/app/runtime.js");
  const js = res.body ?? "";
  // The #333 vs #332 reconciliation (#336): both grids share one detailPanel /
  // buildDetailForm, but they thread DIFFERENT onSuccess callbacks. A child-grid
  // row's inline answer must refresh ONLY that child grid — via its local load()
  // re-fetch — so the answered row drops without a disruptive whole-page re-poll.
  // The child callback returns the load() promise (not swallowed) so a failed
  // re-fetch surfaces in buildDetailForm and re-enables its submit button.
  assert.match(js, /detailPanel\(cr, cdetail, \(\) => load\(\)\)/);
  // load() is the child-scoped re-fetch: it repaints just this child grid's tbody.
  assert.match(js, /async function load\(\) \{[\s\S]*?cbody\.replaceChildren\(\);/);
  // The top-level grid keeps its whole-page re-poll: detailPanel's default onSuccess
  // (used when no child-scoped callback is passed) dispatches pc:refresh.
  assert.match(js, /onSuccess \|\| \(\(\) => \{ document\.dispatchEvent\(new CustomEvent\("pc:refresh"\)\); \}\)/);
  // The single shared expander (cdetail) hosts the form — there is no duplicate,
  // parallel form-only child expander (the pre-reconciliation cdetailForm surface).
  assert.doesNotMatch(js, /const cdetailForm = /);
});

test("child-grid fetch failure renders a full-width error row (#332)", async () => {
  const res = await dispatch("GET", "/app/runtime.js");
  const js = res.body ?? "";
  // The child grid's colspan is computed eagerly, BEFORE the getJSON() fetch (now
  // wrapped in load() so the grid can re-fetch itself after an inline answer, #333),
  // so the catch path's error row (colspan: cspan) spans the whole table even when
  // the fetch throws. A lazily-assigned cspan would be undefined in the catch.
  assert.match(js, /const cspan = String\(\(ccols\.length \|\| 1\) \+ cextra\);[\s\S]*?async function load\(\) \{[\s\S]*?await getJSON\(dataUrl\(cg\.source/);
  assert.match(js, /\} catch \(e\) \{\s*cbody\.replaceChildren\(el\("tr", \{\}, el\("td", \{ colspan: cspan \}/);
});

test("the renderer honours an optional Tier-2 page-level mobile layout variant (#268)", async () => {
  const res = await dispatch("GET", "/app/runtime.js");
  const js = res.body ?? "";
  // Tier 2 escape hatch: a page may declare a distinct `mobile` node list used
  // ONLY on a narrow viewport (matchMedia), with the default nodes everywhere
  // else and a fallback for anything malformed. The page re-renders when the
  // viewport crosses the breakpoint so the variant swaps in/out on rotation.
  assert.match(js, /function pickNodes\(doc\)/);
  assert.match(js, /if \(isNarrow\(\) && doc && doc\.mobile && Array\.isArray\(doc\.mobile\.nodes\)\) return doc\.mobile\.nodes;/);
  assert.match(js, /const nodes = pickNodes\(doc\);/);
  assert.match(js, /MOBILE_MQ\.addEventListener\("change", renderPage\);/);
  // …but degrade gracefully on older Safari/iOS (< 14) where MediaQueryList
  // lacks addEventListener, else the Tier-2 variant would never swap on rotation.
  assert.match(js, /typeof MOBILE_MQ\.addEventListener === "function"/);
  assert.match(js, /else if \(typeof MOBILE_MQ\.addListener === "function"\) MOBILE_MQ\.addListener\(renderPage\);/);
});

// --- Pipeline / stepper cell renderer (issue #265) ---------------------------
// These guard the runtime shape the way the other column-mode tests do: the
// renderer JS is asserted for the pipeline logic, and the shell CSS for the
// .pc-pipe* chrome. Together they lock the six rendering requirements so the
// primitive can't silently regress.

test("renderer gates the pipeline cell on kind:\"pipeline\" and leaves other modes untouched", async () => {
  const res = await dispatch("GET", "/app/runtime.js");
  const js = res.body ?? "";
  // A dataGrid column declaring kind:"pipeline" is dispatched to pipelineCell;
  // the gate is a pure discriminator so absent it, every existing column mode
  // (badge/linkField/link/template/truncate) renders exactly as before.
  assert.match(js, /if\s*\(col\.kind === "pipeline"\) return pipelineCell\(col, row, text, subText, truncate, mob\)/);
  assert.match(js, /function pipelineCell\(col, row, text, subText, truncate, tdAttrs\)/);
});

test("pipeline orders stages upstream-filled / active-lit / downstream-ghosted from activeField", async () => {
  const res = await dispatch("GET", "/app/runtime.js");
  const js = res.body ?? "";
  // The active stage is located by matching activeField's value against
  // stages[].key; stages before it are done/filled, the match is lit (active),
  // and in-path stages after it are ghosted/upcoming. The lookup breaks on the
  // first key match so a repeated key resolves deterministically to the first stage.
  assert.match(js, /const activeKey = col\.activeField != null/);
  // The row value is trimmed so a whitespace-padded key still matches its stage.
  assert.match(js, /\? String\(row\[col\.activeField\]\)\.trim\(\) : ""/);
  assert.match(js, /if \(String\(stages\[i\]\.key\) === activeKey\) \{\s*activeIdx = i;\s*break;\s*\}/);
  assert.match(js, /i < activeIdx\) \{\s*cls = "pc-pipe-done"; word = "completed";/);
  assert.match(js, /cls = "pc-pipe-upcoming"; word = "upcoming";/);
  // The connector fills up to the active stage, but a not-in-path predecessor
  // breaks the fill so a skipped stage is never implied to be on the path.
  assert.match(js, /const filled =\s*activeIdx >= 0 && i <= activeIdx && !skipped && !skip\.has\(String\(stages\[i - 1\]\.key\)\)/);
  assert.match(js, /class: "pc-pipe-conn" \+ filled/);
});

test("pipeline reads the not-in-path set per-row from a field, falling back to static config", async () => {
  const res = await dispatch("GET", "/app/runtime.js");
  const js = res.body ?? "";
  // Skipped stages are dashed (.pc-pipe-skip). The set comes from notInPathField
  // on the row when given, else the static col.notInPath — via toStageSet, which
  // accepts an array or a comma/space-separated string, trimming + dropping
  // empties on BOTH paths so whitespace-padded array keys still match.
  assert.match(js, /col\.notInPathField != null && row\[col\.notInPathField\] != null/);
  assert.match(js, /toStageSet\(row\[col\.notInPathField\]\)/);
  assert.match(js, /toStageSet\(col\.notInPath\)/);
  assert.match(js, /cls = "pc-pipe-skip"; word = "skipped";/);
  assert.match(js, /function toStageSet\(v\)/);
  assert.match(js, /Array\.isArray\(v\)\) return new Set\(v\.map\(\(s\) => String\(s\)\.trim\(\)\)\.filter\(\(s\) => s !== ""\)\)/);
});

test("pipeline keeps the active stage current even if its key is also in the not-in-path set (active wins over skip)", async () => {
  const res = await dispatch("GET", "/app/runtime.js");
  const js = res.body ?? "";
  // Precedence guard: the skipped predicate excludes the active index so a stage
  // that is both the active stage AND in the not-in-path set still renders as the
  // current step (active styling + aria-current), never as dashed/skipped. The
  // skip branch is checked before i === activeIdx, so without this exclusion the
  // active stage would silently lose aria-current="step".
  assert.match(js, /const skipped = i !== activeIdx && skip\.has\(String\(s\.key\)\);/);
});

test("pipeline renders failure distinctly from success on the active stage (stateField)", async () => {
  const res = await dispatch("GET", "/app/runtime.js");
  const js = res.body ?? "";
  // stateField drives the active stage's terminal treatment: ok → success ✓,
  // failed → ✕, blocked → ⊘ — each a distinct class + glyph so success and
  // failure are unmistakably different.
  assert.match(js, /stRaw === "ok" \|\| stRaw === "failed" \|\| stRaw === "blocked" \? stRaw : "active"/);
  assert.match(js, /state === "failed"\) \{ cls = "pc-pipe-active pc-pipe-failed"; word = "failed"; glyph = "\\u2715";/);
  assert.match(js, /state === "ok"\) \{ cls = "pc-pipe-active pc-pipe-ok"; word = "done"; glyph = "\\u2713";/);
  assert.match(js, /state === "blocked"\) \{ cls = "pc-pipe-active pc-pipe-blocked"; word = "blocked"; glyph = "\\u2298";/);
});

test("pipeline renders an active-stage badge from badgeField reusing .pc-badge tone classes", async () => {
  const res = await dispatch("GET", "/app/runtime.js");
  const js = res.body ?? "";
  // The badge sits on the active stage, only when badgeField is non-empty, and
  // reuses the existing .pc-badge tone classes (no new badge styles): warn for
  // attention/escalation, danger for blocked/failure.
  assert.match(js, /const badgeText = col\.badgeField != null && row\[col\.badgeField\] != null/);
  assert.match(js, /const badgeTone = state === "failed" \|\| state === "blocked" \? "danger" : "warn"/);
  assert.match(js, /current && badgeText\.trim\(\) !== ""/);
  assert.match(js, /class: "pc-badge pc-badge-" \+ badgeTone, title: badgeText, "aria-label": badgeText/);
});

test("pipeline builds a locus link via the shared pageHashHref route builder, only when the key is non-empty", async () => {
  const res = await dispatch("GET", "/app/runtime.js");
  const js = res.body ?? "";
  // The locus stage becomes a #/<page>/<key> in-app link built by the SAME
  // pageHashHref helper the grid's page-link cell uses (single source of truth):
  // safePageId guard + encodeURIComponent, a blank key yields "" so no link, and
  // the anchor reuses .pc-link — no duplicated href construction.
  assert.match(js, /function pageHashHref\(page, key\)/);
  assert.match(js, /return "#\/" \+ encodeURIComponent\(page\) \+ "\/" \+ encodeURIComponent\(keyStr\)/);
  // The grid page-link cell was refactored onto the shared builder too.
  assert.match(js, /const href = pageHashHref\(col\.link\.page, row\[col\.link\.keyField\]\)/);
  // The locus link uses it and the shared .pc-link class; blank key → "" → plain.
  assert.match(js, /pageHashHref\(locus\.link\.page, locusKey\)/);
  assert.match(js, /el\("a", \{ class: "pc-link pc-pipe-label", href \}, label\)/);
});

test("pipeline locus supports a processExplorer link routing to the console explorer via the shared explorerAnchor", async () => {
  const res = await dispatch("GET", "/app/runtime.js");
  const js = res.body ?? "";
  // A pipeline column whose locus declares `link:{ kind:"processExplorer" }` links
  // the locus stage to the console explorer for the row's process instance — via
  // the SAME single-source explorerAnchor builder the grid link cell uses, so the
  // href and the embedded-in-place / standalone-new-tab navigation can't drift.
  assert.match(js, /function explorerAnchor\(label, key, cls\)/);
  assert.match(js, /const EXPLORER_PATH = "\/console\/explorer";/);
  assert.match(js, /EXPLORER_PATH \+ "\?instance="\s*\+\s*encodeURIComponent\(keyStr\)/);
  assert.match(js, /hostNavigate\("processExplorer",\s*\{\s*instance:\s*keyStr\s*\}\)/);
  // The pipeline locus branches to it on the processExplorer kind, reusing the
  // .pc-pipe-label class; the grid link cell routes through the same builder.
  assert.match(js, /locus\.link\.kind === "processExplorer"/);
  assert.match(js, /return explorerAnchor\(label, locusKey, "pc-link pc-pipe-label"\)/);
  assert.match(js, /explorerAnchor\(text, row\[col\.link\.keyField\], "pc-link"\)/);
  // Unknown kind / blank key → no link → the stage stays plain (graceful).
  assert.match(js, /if \(!locus \|\| !locus\.link \|\| locusKey === ""\) return null/);
});

test("pipeline exposes step semantics to assistive tech (role/list + aria-current)", async () => {
  const res = await dispatch("GET", "/app/runtime.js");
  const js = res.body ?? "";
  // The track is a labelled list; each stage is a listitem with an aria-label
  // stating its label + status word; the current stage is marked aria-current.
  assert.match(js, /class: "pc-pipe",\s*role: "list",\s*"aria-label": "Progress"/);
  assert.match(js, /role: "listitem", "aria-label": label \+ " \\u2014 " \+ word/);
  assert.match(js, /if \(current\) attrs\["aria-current"\] = "step"/);
});

test("pipeline degrades to plain cell text on missing/unknown config (never throws)", async () => {
  const res = await dispatch("GET", "/app/runtime.js");
  const js = res.body ?? "";
  // No stages array → the cell falls back to plain text via cellTd, matching how
  // an unknown link.kind falls back today. Null/undefined entries are filtered so
  // a schema hole never throws on s.key.
  assert.match(js, /const stages = Array\.isArray\(col\.stages\) \? col\.stages\.filter\(\(s\) => s != null\) : \[\]/);
  assert.match(js, /if \(stages\.length === 0\) return cellTd\(text, text, subText, truncate, tdAttrs\)/);
});

test("pipeline cell inherits the mobile card attrs so it labels/classifies under the card flip (#268)", async () => {
  const res = await dispatch("GET", "/app/runtime.js");
  const js = res.body ?? "";
  // The pipeline <td> merges gridCell's mobile card attrs (data-label + role
  // class) alongside its own pc-pipe-cell class, so a pipeline column is not left
  // out of the CSS-only card flip. Single source of truth: the same `mob` object
  // every other cell path receives.
  assert.match(js, /const cellAttrs = \{ \.\.\.\(tdAttrs \|\| \{\}\), class: \(tdAttrs && tdAttrs\.class \? tdAttrs\.class \+ " " : ""\) \+ "pc-pipe-cell" \}/);
  assert.match(js, /return el\("td", cellAttrs, track\)/);
});

test("shell CSS carries the .pc-pipe* track chrome reusing --nano-* tokens", async () => {
  const res = await dispatch("GET", "/");
  const html = res.body ?? "";
  // Structural track/stage styles only (badges/links reuse .pc-badge and .pc-link);
  // all colours resolve through the shared token vocabulary so themes work.
  assert.match(html, /\.pc-pipe \{ display:flex;/);
  assert.match(html, /\.pc-pipe-done \{[^}]*border-color:var\(--nano-ok\)/);
  assert.match(html, /\.pc-pipe-active \{[^}]*border-color:var\(--nano-accent\)/);
  assert.match(html, /\.pc-pipe-active\.pc-pipe-failed \{[^}]*border-color:var\(--nano-danger\)/);
  assert.match(html, /\.pc-pipe-active\.pc-pipe-ok \{[^}]*border-color:var\(--nano-ok\)/);
  assert.match(html, /\.pc-pipe-skip \{[^}]*border-style:dashed/);
  assert.match(html, /\.pc-pipe-upcoming \{[^}]*var\(--nano-text-faint\)/);
});

// NOTE (#291): the RENDERERS ↔ PAGE_NODE_TYPES drift guard no longer string-scrapes
// the served module. RENDERERS is now compile-time locked (`satisfies
// Record<PageNodeType, Renderer>`) in the real source, and verified at runtime by a
// direct-import test in ../../browser/runtime.browser.test.ts — no regex needed.

function hasStderr(err: unknown): err is { stderr: unknown } {
  return typeof err === "object" && err !== null && "stderr" in err;
}

// Run `node --check` on a source string by writing it to a temp `.mjs` module and
// invoking a child `node` process. Returns the check outcome: `ok` on exit 0, or the
// captured stderr diagnostic when node rejects the module's syntax. This is the whole
// CI guard — a stray brace / bad token in the served runtime becomes a failing test
// here instead of a blank page in a browser that loads `/app/runtime.js`.
function nodeCheck(source: string): { ok: boolean; stderr: string } {
  const dir = mkdtempSync(join(tmpdir(), "urban-runtime-check-"));
  const file = join(dir, "runtime.mjs");
  try {
    writeFileSync(file, source, "utf8");
    // Spawn the real `node` binary explicitly. `process.execPath` points at the host
    // runtime — which under `deno test` is the `deno` binary, whose `--check` runs the
    // module instead of syntax-only parsing (blowing up on `document`). This guard is
    // specifically `node --check`, so it must invoke `node` under every test runner.
    execFileSync("node", ["--check", file], { stdio: "pipe" });
    return { ok: true, stderr: "" };
  } catch (err) {
    const stderr = hasStderr(err) ? String(err.stderr ?? "") : String(err);
    return { ok: false, stderr };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("the served runtime module passes `node --check` (no syntax errors)", async () => {
  // The browser runtime is authored as a ~99 KB `String.raw` blob (RENDERER_JS) that
  // is never type-checked, linted, or otherwise parsed at build time — a stray brace or
  // bad token surfaces only when a browser loads `/app/runtime.js` and the module fails
  // to evaluate, silently breaking every page action. This guard serves the module
  // exactly as production does and runs `node --check` on it, so a syntax error fails CI
  // instead of the browser. Interim step toward #291 (the full architectural fix).
  const res = await dispatch("GET", "/app/runtime.js");
  const source = res.body ?? "";
  assert.ok(source.length > 0, "the runtime module must be served with a body");
  const result = nodeCheck(source);
  assert.ok(
    result.ok,
    `served runtime module has a syntax error (node --check):\n${result.stderr}`,
  );
});

test("the syntax guard is red/green: an injected syntax error fails `node --check`", async () => {
  // Prove the guard actually bites — a guard that can't fail is worthless. We take the
  // real served module and splice in a deliberate syntax error (an unterminated function
  // declaration), then assert `node --check` rejects it. This pins the guard against a
  // future refactor that accidentally makes nodeCheck always pass (e.g. swallowing the
  // child's non-zero exit), which would let a broken RENDERER_JS sail through CI.
  const res = await dispatch("GET", "/app/runtime.js");
  const broken = `${res.body ?? ""}\nfunction pcInjectedSyntaxError( {\n`;
  const result = nodeCheck(broken);
  assert.equal(result.ok, false, "an injected syntax error must fail `node --check`");
  assert.match(result.stderr, /SyntaxError/);
});

// ── appView sidecar + dist static-file serving (#420) ──────────────────────
// The renderer (#419) mounts the cockpit iframe at `./embed.html`; in a DEPLOYED app
// urban must serve that sidecar (and the `dist/` bundle its import-map references) or
// the iframe src 404s and the cockpit stays blank (#416's user-facing symptom). These
// tests pin the static-serving surface #420 adds.

/** Build the pages routes over an in-memory asset filesystem (app-root-relative path → body). */
function buildWithAssets(files: Record<string, string>) {
  const { engine } = fakeEngine();
  const routes = createPagesRoutes(
    { pagesDir: "pages", homePage: "home", sourceName: "app" },
    {
      db: fakeDb(),
      engine,
      readPage: async () => JSON.stringify({ title: "Home", nodes: [] }),
      readAsset: async (path: string) => {
        if (path in files) return files[path];
        throw new Error(`no such file: ${path}`);
      },
      listPages: async () => ["home"],
    },
  );
  return makeRouter(routes);
}

test("GET /embed.html serves the pages-dir sidecar as HTML", async () => {
  const router = buildWithAssets({ "pages/embed.html": "<!doctype html><title>embed</title>" });
  const res = await router(req("GET", "/embed.html"));
  assert.equal(res.status, 200);
  assert.match(res.headers?.["content-type"] ?? "", /text\/html/);
  assert.match(res.body ?? "", /<title>embed<\/title>/);
});

test("all four appView sidecars are served from the pages dir with correct content types", async () => {
  const router = buildWithAssets({
    "pages/embed.html": "<html>embed</html>",
    "pages/standalone.html": "<html>standalone</html>",
    "pages/mount.js": "export const mountCockpit = () => {};",
    "pages/cockpit.css": "body{margin:0}",
  });
  const cases: [string, RegExp][] = [
    ["/embed.html", /text\/html/],
    ["/standalone.html", /text\/html/],
    ["/mount.js", /text\/javascript/],
    ["/cockpit.css", /text\/css/],
  ];
  for (const [path, ct] of cases) {
    const res = await router(req("GET", path));
    assert.equal(res.status, 200, `${path} should 200`);
    assert.match(res.headers?.["content-type"] ?? "", ct, `${path} content-type`);
  }
});

test("a missing sidecar 404s instead of throwing", async () => {
  const router = buildWithAssets({}); // no files
  const res = await router(req("GET", "/embed.html"));
  assert.equal(res.status, 404);
});

test("GET /dist/<path> serves the import-map bundle the embed references", async () => {
  const router = buildWithAssets({ "dist/cockpit/index.js": "export function bootCockpit(){}" });
  const res = await router(req("GET", "/dist/cockpit/index.js"));
  assert.equal(res.status, 200);
  assert.match(res.headers?.["content-type"] ?? "", /text\/javascript/);
  assert.match(res.body ?? "", /bootCockpit/);
});

test("a source map under /dist/ is served as JSON", async () => {
  const router = buildWithAssets({ "dist/cockpit/index.js.map": "{\"version\":3}" });
  const res = await router(req("GET", "/dist/cockpit/index.js.map"));
  assert.equal(res.status, 200);
  assert.match(res.headers?.["content-type"] ?? "", /application\/json/);
});

test("a /dist/ path traversal attempt is rejected (never reaches the filesystem)", async () => {
  // The reader would happily read `dist/../secret` if the route let it through; the
  // sub-path guard must reject any `..` / absolute / percent-escaped segment first.
  let readAttempts = 0;
  const { engine } = fakeEngine();
  const router = makeRouter(
    createPagesRoutes(
      { pagesDir: "pages", homePage: "home", sourceName: "app" },
      {
        db: fakeDb(),
        engine,
        readPage: async () => JSON.stringify({ title: "Home", nodes: [] }),
        readAsset: async (path: string) => {
          readAttempts++;
          return `bytes of ${path}`;
        },
        listPages: async () => ["home"],
      },
    ),
  );
  for (const evil of ["/dist/../secret.json", "/dist/a/../../secret", "/dist/%2e%2e/secret", "/dist//etc"]) {
    const res = await router(req("GET", evil));
    assert.equal(res.status, 404, `${evil} must 404`);
  }
  assert.equal(readAttempts, 0, "no traversal path may reach the asset reader");
});

test("the static asset routes do not shadow the app's own routes or /healthz", async () => {
  // The sidecars are served as EXACT routes (not a root catch-all), so `/`, `/app/*` and
  // the runtime's appended `/healthz` liveness route all still resolve. A catch-all would
  // silently swallow `/healthz` (breaking liveness probes) — this pins that it does not.
  const routes = createPagesRoutes(
    { pagesDir: "pages", homePage: "home", sourceName: "app" },
    {
      db: fakeDb(),
      engine: fakeEngine().engine,
      readPage: async () => JSON.stringify({ title: "Home", nodes: [] }),
      readAsset: async () => "<html></html>",
      listPages: async () => ["home"],
    },
  );
  // No pages route matches /healthz, so the runtime's own healthz route (appended after
  // the pages surface) would still win. Assert none of the pages routes claim it.
  const router = makeRouter([
    ...routes,
    {
      method: "GET",
      path: "/healthz",
      handler: () => ({ status: 200, headers: { "content-type": "application/json" }, body: JSON.stringify({ ok: true }) }),
    },
  ]);
  const health = await router(req("GET", "/healthz"));
  assert.equal(health.status, 200);
  assert.deepEqual(JSON.parse(health.body ?? "{}"), { ok: true });
  // The home shell still renders (not shadowed by a static route).
  const home = await router(req("GET", "/"));
  assert.match(home.body ?? "", /data-home="home"/);
});

// ── nested (multi-appView) sidecar serving (#442) ──────────────────────────
// An app with two-or-more appViews ships each view's sidecar under its own subdir
// (`./cockpit/embed.html`, `./board/embed.html`); #420's flat 4-name serve 404'd every
// one. These pin the generalized nested prefix serve of `pages/<subpath>` (and that it
// still declines — never a root catch-all — so `/healthz` / triggers keep resolving).

test("GET /<subdir>/embed.html serves the nested appView sidecar", async () => {
  const router = buildWithAssets({
    "pages/cockpit/embed.html": "<!doctype html><title>cockpit</title>",
    "pages/board/embed.html": "<!doctype html><title>board</title>",
  });
  const cockpit = await router(req("GET", "/cockpit/embed.html"));
  assert.equal(cockpit.status, 200);
  assert.match(cockpit.headers?.["content-type"] ?? "", /text\/html/);
  assert.match(cockpit.body ?? "", /<title>cockpit<\/title>/);
  const board = await router(req("GET", "/board/embed.html"));
  assert.equal(board.status, 200);
  assert.match(board.body ?? "", /<title>board<\/title>/);
});

test("all nested subdir sidecar assets are served with correct content types", async () => {
  const router = buildWithAssets({
    "pages/cockpit/embed.html": "<html>embed</html>",
    "pages/cockpit/standalone.html": "<html>standalone</html>",
    "pages/cockpit/mount.js": "export const mountCockpit = () => {};",
    "pages/cockpit/cockpit.css": "body{margin:0}",
    "pages/delivery-graphs/embed.html": "<html>dg</html>",
  });
  const cases: [string, RegExp][] = [
    ["/cockpit/embed.html", /text\/html/],
    ["/cockpit/standalone.html", /text\/html/],
    ["/cockpit/mount.js", /text\/javascript/],
    ["/cockpit/cockpit.css", /text\/css/],
    // A hyphenated multi-appView page id (the merlin repro) resolves too.
    ["/delivery-graphs/embed.html", /text\/html/],
  ];
  for (const [path, ct] of cases) {
    const res = await router(req("GET", path));
    assert.equal(res.status, 200, `${path} should 200`);
    assert.match(res.headers?.["content-type"] ?? "", ct, `${path} content-type`);
  }
});

test("the flat single-appView sidecar back-compat still serves (#420) alongside nested", async () => {
  // The root `pages/embed.html` case #420 shipped must keep working: an app with exactly
  // one appView (no subdir) is unaffected by the nested generalization.
  const router = buildWithAssets({
    "pages/embed.html": "<html>flat</html>",
    "pages/cockpit/embed.html": "<html>nested</html>",
  });
  const flat = await router(req("GET", "/embed.html"));
  assert.equal(flat.status, 200);
  assert.match(flat.body ?? "", /flat/);
  const nested = await router(req("GET", "/cockpit/embed.html"));
  assert.equal(nested.status, 200);
  assert.match(nested.body ?? "", /nested/);
});

test("a missing nested sidecar 404s instead of throwing", async () => {
  const router = buildWithAssets({ "pages/cockpit/embed.html": "<html>ok</html>" });
  const res = await router(req("GET", "/board/embed.html"));
  assert.equal(res.status, 404);
});

test("a nested-serve path traversal attempt is rejected (never reaches the filesystem)", async () => {
  // The `pages/` tree reuses the SAME sub-path guard as `/dist/`: any `..` / absolute /
  // percent-escaped / backslash / doubled-slash segment must be rejected before a read.
  let readAttempts = 0;
  const { engine } = fakeEngine();
  const router = makeRouter(
    createPagesRoutes(
      { pagesDir: "pages", homePage: "home", sourceName: "app" },
      {
        db: fakeDb(),
        engine,
        readPage: async () => JSON.stringify({ title: "Home", nodes: [] }),
        readAsset: async (path: string) => {
          readAttempts++;
          return `bytes of ${path}`;
        },
        listPages: async () => ["home"],
      },
    ),
  );
  for (const evil of ["/cockpit/../secret.json", "/a/../../secret", "/cockpit/%2e%2e/secret", "/cockpit//etc"]) {
    const res = await router(req("GET", evil));
    assert.equal(res.status, 404, `${evil} must 404`);
  }
  assert.equal(readAttempts, 0, "no traversal path may reach the asset reader");
});

test("the nested serve declines (does not shadow) a same-path trigger route registered after it", async () => {
  // The nested serve is a `/`-prefix route registered before the triggers surface. A miss
  // must DECLINE (fall through) so a trigger at `/webhooks/deploy` still resolves, rather
  // than being masked by the pages tree's 404. A root catch-all would silently swallow it.
  const routes = createPagesRoutes(
    { pagesDir: "pages", homePage: "home", sourceName: "app" },
    {
      db: fakeDb(),
      engine: fakeEngine().engine,
      readPage: async () => JSON.stringify({ title: "Home", nodes: [] }),
      readAsset: async (path: string) => {
        // Only the real nested sidecar exists; every other path is a miss.
        if (path === "pages/cockpit/embed.html") return "<html>cockpit</html>";
        throw new Error(`no such file: ${path}`);
      },
      listPages: async () => ["home"],
    },
  );
  const router = makeRouter([
    ...routes,
    {
      method: "GET",
      path: "/webhooks/deploy",
      handler: () => ({ status: 202, headers: { "content-type": "application/json" }, body: JSON.stringify({ queued: true }) }),
    },
  ]);
  // The real nested sidecar is served by the pages tree.
  const sidecar = await router(req("GET", "/cockpit/embed.html"));
  assert.equal(sidecar.status, 200);
  assert.match(sidecar.body ?? "", /cockpit/);
  // The multi-segment trigger path is NOT shadowed — the nested serve declines the miss.
  const hook = await router(req("GET", "/webhooks/deploy"));
  assert.equal(hook.status, 202);
  assert.deepEqual(JSON.parse(hook.body ?? "{}"), { queued: true });
});

// ── engine-declared forms in a dataGrid detail (ADR 0026 / #457) ────────────
// The pages surface exposes the SAME two seams the taskInbox surface uses:
//   GET  /app/actions/form?formKey=…   → resolve a deployed .form's form-js schema
//   POST /app/actions/complete         → complete the row's user task
// so one grid can render the several different typed forms a heterogeneous task
// inbox carries, instead of duplicating each into a page-local `detail.form`.

/** A recording engine for the form-resolution + completion seams. `resolveForm`
 * supplies the getForm result while the wrapper still records every call, so a test
 * can assert BOTH the resolved schema and the exact `{formKey, formId}` the shared
 * presence gate passed through. */
function formEngine(
  resolveForm: (input: { formKey?: string; formId?: string }) => Awaited<ReturnType<EngineClient["getForm"]>> = () => null,
): {
  engine: EngineClient;
  formCalls: { formKey?: string; formId?: string }[];
  completeCalls: { userTaskKey: string; variables?: Record<string, unknown> }[];
} {
  const formCalls: { formKey?: string; formId?: string }[] = [];
  const completeCalls: { userTaskKey: string; variables?: Record<string, unknown> }[] = [];
  const { engine } = fakeEngine();
  const withSeams: EngineClient = {
    ...engine,
    async getForm(input: { formKey?: string; formId?: string }) {
      formCalls.push(input);
      return resolveForm(input);
    },
    async completeUserTask(userTaskKey: string, variables?: Record<string, unknown>) {
      completeCalls.push({ userTaskKey, variables });
    },
  };
  return { engine: withSeams, formCalls, completeCalls };
}

function formRouter(engine: EngineClient) {
  const routes = createPagesRoutes({ pagesDir: "pages", homePage: "home", sourceName: "app" }, {
    db: fakeDb(),
    engine,
    readPage: async () => JSON.stringify({ title: "Home", nodes: [] }),
    listPages: async () => ["home"],
  });
  return makeRouter(routes);
}

test("GET /app/actions/form resolves a row's engine formKey to its form-js schema", async () => {
  const schema = { type: "default", components: [{ type: "textfield", key: "note" }] };
  const { engine, formCalls } = formEngine((input) => ({ formKey: input.formKey, schema }));
  const res = await formRouter(engine)(req("GET", "/app/actions/form", { query: "formKey=form-123" }));
  assert.equal(res.status, 200);
  assert.deepEqual(JSON.parse(res.body ?? "{}").schema, schema);
  assert.deepEqual(formCalls, [{ formKey: "form-123", formId: undefined }]);
});

test("GET /app/actions/form 400s when neither formKey nor formId is present (shared presence gate)", async () => {
  const { engine } = formEngine();
  const res = await formRouter(engine)(req("GET", "/app/actions/form"));
  assert.equal(res.status, 400);
  const blank = await formRouter(engine)(req("GET", "/app/actions/form", { query: "formKey=%20%20" }));
  assert.equal(blank.status, 400, "a whitespace-only formKey is absent per the host.ts presence rule");
});

test("GET /app/actions/form 204s when the form can't be resolved (client falls back to bare completion)", async () => {
  // getForm returns null (default) → 204, matching the taskInbox no-form fallback.
  const { engine } = formEngine();
  const res = await formRouter(engine)(req("GET", "/app/actions/form", { query: "formKey=missing" }));
  assert.equal(res.status, 204);
  assert.equal(res.body ?? "", "");
});

test("GET /app/actions/variables returns the row's task variables as the render context (#603)", async () => {
  const { engine } = fakeEngine();
  let seenFilter: unknown;
  const withVars: EngineClient = {
    ...engine,
    async searchVariables(filter) {
      seenFilter = filter;
      return [
        { variableKey: "v1", name: "title", value: JSON.stringify("Draft v2"), scopeKey: "pi-9", processInstanceKey: "pi-9", isTruncated: false },
        { variableKey: "v2", name: "img1", value: JSON.stringify("https://cdn.example.com/t1.png"), scopeKey: "pi-9", processInstanceKey: "pi-9", isTruncated: false },
      ];
    },
  };
  const res = await formRouter(withVars)(req("GET", "/app/actions/variables", { query: "processInstanceKey=pi-9" }));
  assert.equal(res.status, 200);
  assert.deepEqual(seenFilter, { processInstanceKey: "pi-9" });
  assert.deepEqual(JSON.parse(res.body ?? "{}"), { title: "Draft v2", img1: "https://cdn.example.com/t1.png" });
  const missing = await formRouter(withVars)(req("GET", "/app/actions/variables"));
  assert.equal(missing.status, 400, "a missing processInstanceKey 400s");
});

test("GET /app/actions/variables scopes the context to the row's user task when it names one (#704)", async () => {
  const { engine } = fakeEngine();
  let seenFilter: unknown;
  const withVars: EngineClient = {
    ...engine,
    async searchVariables(filter) {
      seenFilter = filter;
      return [
        { variableKey: "v1", name: "top", value: JSON.stringify("process"), scopeKey: "pi-9", processInstanceKey: "pi-9", isTruncated: false },
        { variableKey: "v2", name: "label", value: JSON.stringify("sub-A"), scopeKey: "ei-sub-a", processInstanceKey: "pi-9", isTruncated: false },
      ];
    },
  };
  const res = await formRouter(withVars)(
    req("GET", "/app/actions/variables", { query: "processInstanceKey=pi-9&userTaskKey=ut-1" }),
  );
  assert.equal(res.status, 200);
  assert.deepEqual(seenFilter, { processInstanceKey: "pi-9", userTaskKey: "ut-1" });
  assert.deepEqual(JSON.parse(res.body ?? "{}"), { top: "process", label: "sub-A" });
});

test("POST /app/actions/complete completes the row's user task with the submitted variables", async () => {
  const { engine, completeCalls } = formEngine();
  const res = await formRouter(engine)(
    req("POST", "/app/actions/complete", { body: { userTaskKey: "ut-9", variables: { note: "ok" } } }),
  );
  assert.equal(res.status, 200);
  assert.deepEqual(JSON.parse(res.body ?? "{}"), { ok: true });
  assert.deepEqual(completeCalls, [{ userTaskKey: "ut-9", variables: { note: "ok" } }]);
});

test("POST /app/actions/complete supports the no-form bare completion (empty variables)", async () => {
  const { engine, completeCalls } = formEngine();
  const res = await formRouter(engine)(req("POST", "/app/actions/complete", { body: { userTaskKey: "ut-1" } }));
  assert.equal(res.status, 200);
  assert.deepEqual(completeCalls, [{ userTaskKey: "ut-1", variables: undefined }]);
});

test("POST /app/actions/complete 400s without a userTaskKey", async () => {
  const { engine, completeCalls } = formEngine();
  const res = await formRouter(engine)(req("POST", "/app/actions/complete", { body: { variables: {} } }));
  assert.equal(res.status, 400);
  assert.equal(completeCalls.length, 0, "no completion is attempted for a keyless body");
});

test("the pages shell embeds the shared form-js renderer (NanoFormJs) for engine forms", async () => {
  const res = await dispatch("GET", "/");
  assert.match(res.body ?? "", /NanoFormJs/, "the shell exposes the shared renderer as a global");
  assert.match(res.body ?? "", /function renderForm/, "the shared renderer is embedded, not forked");
});

// nano-ide#572 — an app-wide opt-in (`surfaces.pages.gridLayout: "cards"`) renders every dataGrid as
// the card list at ANY viewport width, not just below the mobile breakpoint.
async function shellFor(gridLayout?: GridLayout): Promise<HttpResponse> {
  const routes = createPagesRoutes({ pagesDir: "pages", homePage: "home", sourceName: "app", gridLayout }, {
    db: fakeDb(),
    engine: fakeEngine().engine,
    readPage: async () => "{}",
  });
  return await makeRouter(routes)(req("GET", "/"));
}

test("#572: gridLayout \"cards\" stamps the shell so dataGrids render as cards at every width", async () => {
  const html = (await shellFor("cards")).body ?? "";
  assert.match(html, /<body data-grid-layout="cards"[ >]/);
});

test("#572: the default (and \"auto\") keep today's table-on-desktop layout", async () => {
  for (const layout of [undefined, "auto"] as const) {
    const html = (await shellFor(layout)).body ?? "";
    assert.match(html, /<body data-grid-layout="auto"[ >]/);
  }
});

test("#572: the always-cards rules are DERIVED from the mobile card rules — identical, just scoped", async () => {
  const html = (await shellFor("cards")).body ?? "";
  // Only the card rules: they end where the nav rules start.
  const media = unexempt(mobileMedia(html).split("/* Nav → launcher cards")[0]);
  const gridRules = (css: string) =>
    css
      .split("\n")
      .map((l) => l.trim())
      .filter((l) => /(pc-grid|pc-mcard-toggle|pc-group-header)[^{]*\{/.test(l) && !l.startsWith("/*"));
  const mobile = gridRules(media);
  assert.ok(mobile.length > 5, "the mobile block carries the card rules");
  const scoped = gridRules(html).filter((l) => l.startsWith('[data-grid-layout="cards"]'));
  const unscoped = scoped.map((l) => l.replace(/\[data-grid-layout="cards"\] /g, ""));
  assert.deepEqual(unscoped, mobile, "every card rule appears once, scoped to the cards layout, byte-identical");
  // Above the breakpoint only: below it a mobile.presentation:"table" grid must win (#484).
  assert.match(html, new RegExp(`@media not all and \\(max-width:${MOBILE_MAX_WIDTH}\\) \\{\\s*\\[data-grid-layout="cards"\\]`));
  // display:block on every <tr> must not un-hide a collapsed detail row.
  assert.ok(mobile.includes("table.pc-grid tr[hidden] { display:none; }"));
  // Every narrow rule carries the exemption, so none leaks onto a table-presented grid.
  for (const l of gridRules(mobileMedia(html).split("/* Nav → launcher cards")[0])) {
    for (const sel of l.slice(0, l.indexOf("{")).split(",")) assert.ok(sel.trim().startsWith(`table.pc-grid${NOT_TABLE}`), sel);
  }
  // Every selector in a comma list is scoped, so no rule leaks onto the "auto" layout.
  for (const l of scoped) {
    const selectors = l.slice(0, l.indexOf("{")).split(",");
    for (const s of selectors) assert.match(s.trim(), /^\[data-grid-layout="cards"\] /, `unscoped selector in: ${l}`);
  }
});

test("#572: parseGridLayout accepts only the declared layouts (anything else is the \"auto\" default)", () => {
  assert.equal(parseGridLayout("cards"), "cards");
  assert.equal(parseGridLayout("auto"), "auto");
  assert.equal(parseGridLayout(undefined), undefined);
  assert.equal(parseGridLayout("grid"), undefined);
  assert.equal(parseGridLayout(1), undefined);
});

// nano-ide#578 — an app MAY ship `pages/app.css` / `pages/app.js`; the shell links them only when present.
function appAssetRoutes(files: Record<string, string>) {
  return makeRouter(
    createPagesRoutes(
      { pagesDir: "pages", homePage: "home", sourceName: "app" },
      {
        db: fakeDb(),
        engine: fakeEngine().engine,
        readPage: async () => "{}",
        readAsset: async (p) => {
          const body = files[p];
          if (body === undefined) throw new Error(`ENOENT ${p}`);
          return body;
        },
      },
    ),
  );
}

test("#578: no app.css/app.js → the shell references neither (no 404 noise)", async () => {
  const body = (await appAssetRoutes({})(req("GET", "/"))).body ?? "";
  assert.doesNotMatch(body, /app\.css/);
  assert.doesNotMatch(body, /app\.js/);
});

test("#578: app.css is linked AFTER the built-in CSS, and app.js loads after the runtime", async () => {
  const router = appAssetRoutes({ "pages/app.css": "body{color:red}", "pages/app.js": "export {};" });
  const body = (await router(req("GET", "/"))).body ?? "";
  const css = body.indexOf('<link rel="stylesheet" href="./app.css" />');
  assert.ok(css > body.indexOf("</style>"), "app.css must follow the renderer <style> so its rules win");
  // Compare against the actual fingerprinted runtime <script> tag — the bare word "runtime"
  // also appears in the embedded renderer CSS, so a substring match would pass even if the
  // app script were moved before the runtime module.
  const runtimeTag = `<script type="module" src=".${RUNTIME_JS_PATH}"></script>`;
  const runtimeAt = body.indexOf(runtimeTag);
  assert.ok(runtimeAt >= 0, "the shell references the fingerprinted runtime module");
  const js = body.indexOf('<script type="module" src="./app.js"></script>');
  assert.ok(js > runtimeAt, "app.js must load after the runtime module");
  const cssRes = await router(req("GET", "/app.css"));
  assert.equal(cssRes.status, 200);
  assert.equal(cssRes.body, "body{color:red}");
  assert.match(String(cssRes.headers?.["content-type"]), /text\/css/);
  // Mutable at a stable URL: the browser must revalidate on every load so an edit (or a
  // remove/re-add) takes effect without a restart — same policy as `/app/runtime.js`.
  assert.equal(cssRes.headers?.["cache-control"], "no-cache");
  const jsRes = await router(req("GET", "/app.js"));
  assert.equal(jsRes.status, 200);
  assert.match(String(jsRes.headers?.["content-type"]), /javascript/);
  assert.equal(jsRes.headers?.["cache-control"], "no-cache");
  // A missing app asset 404s no-cache too, so a cached 404 can't mask a later re-add.
  const missing = await appAssetRoutes({})(req("GET", "/app.css"));
  assert.equal(missing.status, 404);
  assert.equal(missing.headers?.["cache-control"], "no-cache");
});

test("#578: only the present asset is referenced", async () => {
  const body = (await appAssetRoutes({ "pages/app.css": "x" })(req("GET", "/"))).body ?? "";
  assert.match(body, /href="\.\/app\.css"/);
  assert.doesNotMatch(body, /src="\.\/app\.js"/);
});

test("#578: the shell probes existence WITHOUT reading the assets when the host offers an exists seam", async () => {
  const files: Record<string, string> = { "pages/app.js": "export {};" };
  const reads: string[] = [];
  const probes: string[] = [];
  const router = makeRouter(
    createPagesRoutes(
      { pagesDir: "pages", homePage: "home", sourceName: "app" },
      {
        db: fakeDb(),
        engine: fakeEngine().engine,
        readPage: async () => "{}",
        readAsset: async (p) => {
          reads.push(p);
          const body = files[p];
          if (body === undefined) throw new Error(`ENOENT ${p}`);
          return body;
        },
        existsAsset: async (p) => {
          probes.push(p);
          return p in files;
        },
      },
    ),
  );
  const body = (await router(req("GET", "/"))).body ?? "";
  assert.match(body, /src="\.\/app\.js"/, "a present app.js is linked");
  assert.doesNotMatch(body, /href="\.\/app\.css"/, "an absent app.css is not");
  assert.deepEqual([...probes].sort(), ["pages/app.css", "pages/app.js"], "both assets are probed per shell request");
  assert.deepEqual(reads, [], "no asset bytes are read to build the shell");

  // Per-request, NOT memoized (#578 no-restart): swap which asset exists and re-request. A shell
  // that cached the first probe result would keep linking app.js (and omit app.css); a genuine
  // per-request probe must reflect the removal/addition AND re-probe BOTH paths on the next load.
  probes.length = 0;
  delete files["pages/app.js"];
  files["pages/app.css"] = "body{color:red}";
  const body2 = (await router(req("GET", "/"))).body ?? "";
  assert.match(body2, /href="\.\/app\.css"/, "a newly-added app.css is linked on the next request");
  assert.doesNotMatch(body2, /src="\.\/app\.js"/, "a removed app.js is dropped on the next request");
  assert.deepEqual(
    [...probes].sort(),
    ["pages/app.css", "pages/app.js"],
    "both assets are re-probed on the second request (no memoization)",
  );
  assert.deepEqual(reads, [], "still no asset bytes are read to build the shell");
});

test("#578: a DIRECTORY at an asset path is not linked (the probe is file-only, like serving)", async () => {
  // `HostContext.exists` is true for files AND directories; the probe contract must answer
  // "would serving this path succeed?" — a `pages/app.css/` directory 404s when read, so the
  // shell must not link it. The injected probe here is exactly what `mountPages` builds from
  // `HostContext.statFile` (`(await statFile(p))?.isFile === true`).
  const files: Record<string, string> = { "pages/app.js": "export {};" };
  const dirs = new Set(["pages/app.css"]);
  const router = makeRouter(
    createPagesRoutes(
      { pagesDir: "pages", homePage: "home", sourceName: "app" },
      {
        db: fakeDb(),
        engine: fakeEngine().engine,
        readPage: async () => "{}",
        readAsset: async (p) => {
          if (dirs.has(p)) throw new Error(`EISDIR ${p}`);
          throw new Error(`ENOENT ${p}`);
        },
        existsAsset: async (p) => !dirs.has(p) && p in files,
      },
    ),
  );
  const body = (await router(req("GET", "/"))).body ?? "";
  assert.doesNotMatch(body, /href="\.\/app\.css"/, "a directory named app.css is not linked");
  assert.match(body, /src="\.\/app\.js"/, "a real app.js file still is");
});

// #688: where values arrive as text; a VIEW's computed column has no affinity, so a
// plain `col = '1'` never matched. Run the real route against real SQLite.
test("#688: GET /app/data where= matches computed view columns, INTEGER and leading-zero TEXT columns", async () => {
  const { DatabaseSync } = await import("node:sqlite");
  const sqlite = new DatabaseSync(":memory:");
  try {
    sqlite.exec(`CREATE TABLE t (id INTEGER, code TEXT, n INTEGER);
      INSERT INTO t VALUES (1, '007', 69), (2, '7', 70), (3, 'x', 69), (4, '7.50', 9007199254740992), (5, '7.5', 9007199254740993);
      CREATE VIEW v AS SELECT id, code, CASE WHEN n = 69 THEN 1 ELSE 0 END AS flag FROM t;`);
    const { router } = build({
      schema: async () => [{ name: "t" }, { name: "v" }],
      query: async (sql: string, params?: unknown[]) => {
        const p = (params ?? []).map((x) => (typeof x === "number" || typeof x === "string" ? x : String(x)));
        const stmt = sqlite.prepare(sql);
        stmt.setReadBigInts(true); // n holds integers beyond 2^53
        return stmt.all(...p).map((row) =>
          Object.fromEntries(Object.entries(row).map(([k, v]) => [k, typeof v === "bigint" ? (Number.isSafeInteger(Number(v)) ? Number(v) : String(v)) : v])),
        );
      },
    });
    const ids = async (table: string, q: string) => {
      const res = await router(req("GET", `/app/data/app/${table}`, { query: `${q}&order=id:asc` }));
      assert.equal(res.status, 200, res.body);
      const rows: Array<{ id: number }> = JSON.parse(res.body ?? "{}").rows;
      const count = JSON.parse((await router(req("GET", `/app/data/app/${table}`, { query: `count=1&${q}` }))).body ?? "{}").count;
      assert.equal(count, rows.length, `?count=1 agrees for ${q}`);
      return rows.map((r) => r.id);
    };
    assert.deepEqual(await ids("v", "where=flag:1"), [1, 3]);
    assert.deepEqual(await ids("v", "where=flag:0"), [2, 4, 5]);
    assert.deepEqual(await ids("v", "where=flag:in:1"), [1, 3]);
    assert.deepEqual(await ids("v", "where=flag:in:0,1"), [1, 2, 3, 4, 5]);
    assert.deepEqual(await ids("t", "where=n:69"), [1, 3]);
    assert.deepEqual(await ids("t", "where=code:007"), [1], "leading-zero TEXT matches exactly");
    assert.deepEqual(await ids("t", "where=code:7"), [2], "'7' does not match '007'");
    assert.deepEqual(await ids("t", "where=code:x"), [3]);
    // Decimal text keeps exact TEXT semantics: the numeric alternative only applies to INTEGER/REAL values.
    assert.deepEqual(await ids("t", "where=code:7.50"), [4], "'7.50' does not match '7.5'");
    assert.deepEqual(await ids("t", "where=code:in:7.50,x"), [3, 4]);
    // Integers beyond 2^53 must not round onto a neighbour.
    assert.deepEqual(await ids("t", "where=n:9007199254740993"), [5], "no rounded match");
    assert.deepEqual(await ids("t", "where=n:in:9007199254740993,70"), [2, 5]);
  } finally {
    sqlite.close();
  }
});

// nano-ide#699 — page width: the app default (`surfaces.pages.pageWidth`) is stamped on <body>,
// the CSS keys on data-page-width, and the default stays the 64rem cap.
test("#699: the shell stamps the page-width default (narrow unless configured)", async () => {
  const narrow = (await shellFor()).body ?? "";
  assert.match(narrow, /data-page-width-default="narrow" data-page-width="narrow"/);
  assert.match(narrow, /body \{[^}]*max-width:64rem/);
  assert.match(narrow, /body\[data-page-width="wide"\] \{ max-width:96rem; \}/);
  assert.match(narrow, /body\[data-page-width="full"\] \{ max-width:none; \}/);
  const routes = createPagesRoutes({ pagesDir: "pages", homePage: "home", sourceName: "app", pageWidth: "full" }, {
    db: fakeDb(),
    engine: fakeEngine().engine,
    readPage: async () => "{}",
  });
  const full = (await makeRouter(routes)(req("GET", "/"))).body ?? "";
  assert.match(full, /data-page-width-default="full" data-page-width="full"/);
});

test("#699: the content-sized appView CSS has a 6rem floor and no inner scrollbar", async () => {
  const html = (await shellFor()).body ?? "";
  assert.match(html, /\.pc-appview-frame-content \{ min-height:6rem; overflow:hidden; box-sizing:content-box; \}/);
});
