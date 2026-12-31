// nano-ide#484: the mobile page runtime, end to end. A REAL Urban app (createNodeHost +
// createUrbanApp over a temporary app directory with SQLite data) serves its own shell and runtime
// to headless Chromium at phone size, so the page schema, the data gateway, the renderer and the
// shell CSS are exercised together.
//
// The un-annotated pages mirror the main consumer (nano-workforce): a sticky "bar" nav with no
// `group`, grids with no `mobile` block, and an app-wide `gridLayout: "cards"`. They must become a
// phone UI without a page-file change. `annotated` alone opts into the new vocabulary.
//
// Run with `npm run test:browser -w packages/urban`; see appview-viewport.browser-e2e.ts for the
// Chromium it needs.
import { after, before, test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer, request, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { chromium, type Browser, type Frame, type Locator, type Page } from "playwright-core";
import { createNodeHost } from "../adapters/node.ts";
import type { EngineClient } from "../core/host.ts";
import { createUrbanApp, type UrbanApp } from "../core/runtime.ts";

const PHONE = { width: 375, height: 812 };
const DESKTOP = { width: 1280, height: 800 };
/** Far beyond a test's duration, so the grid never rebuilds a row under a tap: a test that wants
 * the poll fires it itself, through the page clock. */
const POLL_MS = 600_000;
/** Needs encoding, so a test sees whether the key was encoded exactly once. */
const INSTANCE = "22517/9 a";
const EXPLORER_HREF = "/console/explorer?instance=22517%2F9%20a";

const NAV_ITEMS = [
  { label: "Overview", page: "overview" },
  { label: "Lineage", page: "lineage" },
  { label: "Convergence", page: "home" },
  { label: "Epics", page: "epic" },
  { label: "Feature", page: "feature" },
  { label: "Delivery Graphs", page: "delivery-graphs" },
  {
    label: "Tasks",
    page: "tasks",
    badge: { source: "app", table: "user_tasks", filter: [], tone: "danger", refreshMs: 200, hideWhenZero: true },
  },
  { label: "Cockpit", page: "cockpit" },
  { label: "Board", page: "board" },
  { label: "Velocity", page: "velocity" },
];
const LABELS = NAV_ITEMS.map((i) => i.label);
const nav = { type: "nav", id: "nav", props: { variant: "bar", title: "Workforce Mirror", items: NAV_ITEMS, sticky: true } };
const heading = (text: string) => ({ type: "text", id: "title", props: { text, variant: "heading" } });
const longText = { type: "text", id: "long", props: { text: `See ${"https://example.com/a_long_path/".repeat(3)}`, variant: "sub" } };
const grid = (id: string, table: string, props: Record<string, unknown>) => ({
  type: "dataGrid",
  id,
  props: { title: id, data: { kind: "datasource", source: "app", table, filter: [] }, ...props },
});
const explorer = { kind: "processExplorer", keyField: "process_key" };

const TASK_GRID = {
  rowKey: "task_key",
  refreshMs: POLL_MS,
  columns: [{ field: "title", header: "Item" }, { field: "note", header: "Note" }],
  detail: {
    fields: [{ field: "question", label: "Question" }],
    children: [
      {
        title: "Rounds",
        table: "rounds",
        rowKey: "id",
        parentField: "task_key",
        childField: "task_key",
        columns: [{ field: "label", header: "Round" }, { field: "outcome", header: "Outcome" }],
        detail: {
          fields: [{ field: "log", label: "Log" }],
          form: {
            showWhenField: "log",
            inputKey: "comment",
            inputLabel: "Comment",
            submitLabel: "Send comment",
            action: { path: "/app/actions/message", body: { name: "commented", correlationKey: "{{row.id}}", variables: "{{form}}" } },
          },
        },
      },
    ],
    form: {
      showWhenField: "question",
      inputKey: "answer",
      inputLabel: "Your answer",
      submitLabel: "Send answer",
      action: {
        path: "/app/actions/message",
        body: { name: "answered", correlationKey: "{{row.task_key}}", variables: "{{form}}" },
      },
    },
  },
};

const PAGES: Record<string, unknown> = {
  overview: { title: "Overview", nodes: [nav, heading("Overview")] },
  epic: {
    title: "Epics",
    nodes: [
      nav,
      heading("Epics"), longText,
      grid("epics", "epics", {
        rowKey: "plan_key",
        columns: [
          { field: "title", header: "Epic", link: { kind: "page", page: "epic-detail", keyField: "plan_key" } },
          { field: "note", header: "Note" },
          { field: "phase", header: "Phase", link: explorer },
        ],
      }),
    ],
  },
  "epic-detail": { title: "Epic", nodes: [nav, heading("Epic {{param}}")] },
  lineage: {
    title: "Lineage",
    nodes: [
      nav,
      heading("Lineage"),
      grid("primary-link", "epics", {
        columns: [{ field: "title", header: "Run", link: explorer }, { field: "note", header: "Note" }],
      }),
      grid("status-link", "epics", {
        columns: [{ field: "title", header: "Run" }, { field: "note", header: "Note" }, { field: "phase", header: "Status", link: explorer }],
      }),
      grid("locus-link", "epics", {
        columns: [
          { field: "title", header: "Run" },
          { field: "note", header: "Note" },
          {
            field: "phase",
            header: "Progress",
            kind: "pipeline",
            activeField: "phase",
            stages: [{ key: "plan", label: "Plan" }, { key: "build", label: "Build" }],
            locus: { field: "process_key", link: { kind: "processExplorer" } },
          },
        ],
      }),
      grid("inert", "epics", { columns: [{ field: "title", header: "Run" }, { field: "note", header: "Note" }] }),
    ],
  },
  tasks: {
    title: "Tasks",
    nodes: [
      nav,
      heading("Tasks"),
      grid("tasks", "user_tasks", TASK_GRID),
    ],
  },
  grouped: { title: "Grouped", nodes: [nav, heading("Grouped"), grid("tasks", "user_tasks", { ...TASK_GRID, groupBy: "note" })] },
  annotated: {
    title: "Annotated",
    nodes: [
      {
        type: "nav",
        id: "nav",
        props: {
          variant: "bar",
          title: "Annotated",
          items: [
            { label: "Overview", page: "overview" },
            { label: "Epics", page: "epic", group: "primary" },
            { label: "Lineage", page: "lineage", group: "unheard-of" },
            { label: "Annotated", page: "annotated" },
            { label: "Settings", page: "home", group: "secondary", icon: "⚙" },
            { label: "Docs", href: "http://localhost:9/docs", group: "secondary" },
            { ...NAV_ITEMS[6], group: "secondary" },
          ],
        },
      },
      heading("Annotated"),
      grid("wide", "epics", {
        mobile: { presentation: "table" },
        columns: ["title", "note", "phase", "process_key", "plan_key", "title"].map((field) => ({ field, header: field })),
      }),
    ],
  },
  "cards-nav": {
    title: "Cards",
    nodes: [{ type: "nav", id: "nav", props: { variant: "cards", title: "Cards", items: NAV_ITEMS } }, heading("Cards")],
  },
};
for (const id of ["home", "feature", "delivery-graphs", "cockpit", "board", "velocity"]) {
  PAGES[id] = { title: id, nodes: [nav, heading(id)] };
}

const emptyPage = async () => ({
  items: [],
  page: { totalItems: 0, hasMoreTotalItems: false, startCursor: null, endCursor: null },
});

let dir: string;
let db: DatabaseSync;
let app: UrbanApp;
let proxy: Server;
let browser: Browser;
let base: string;
let proxyBase: string;

// Answering a task publishes a message; the stub engine finishes the task the way a process would.
const engine: EngineClient = {
  deployResources: async () => ({ deployed: 0 }),
  createInstance: async () => ({ processInstanceKey: "pi" }),
  cancelInstance: async () => {},
  publishMessage: async (m) => {
    db.prepare("DELETE FROM user_tasks WHERE task_key = ?").run(String(m.correlationKey));
    db.prepare("DELETE FROM rounds WHERE id = ?").run(String(m.correlationKey));
  },
  searchUserTasks: async () => [],
  openUserTasks: async () => [],
  getForm: async () => null,
  searchProcessInstances: async () => [],
  searchElementInstances: async () => [],
  searchElementInstanceWaitStates: async () => [],
  getElementInstance: async () => null,
  searchIncidents: async () => [],
  searchVariables: async () => [],
  searchJobs: async () => [],
  getProcessDefinitionXml: async () => null,
  searchAgentInstances: async () => [],
  searchAgentInstanceHistory: async () => [],
  searchAgentInstancesPage: emptyPage,
  searchUserTasksPage: emptyPage,
  searchProcessInstancesPage: emptyPage,
  searchVariablesPage: emptyPage,
  searchElementInstancesPage: emptyPage,
  searchElementInstanceWaitStatesPage: emptyPage,
  searchIncidentsPage: emptyPage,
  searchJobsPage: emptyPage,
  searchAgentInstanceHistoryPage: emptyPage,
  getAgentInstance: async () => null,
  resolveIncident: async () => {},
  updateJobRetries: async () => {},
  setVariables: async () => {},
  completeUserTask: async () => {},
  registerWorker: async (jobType) => ({ jobType, unsubscribe: async () => {} }),
  close: async () => {},
};

const PREFIX = "/console/app-view/mirror";
/** The console's part: a same-origin parent that frames the app and records what it is asked. */
const PARENT_HTML = `<!doctype html><html><head><meta name="viewport" content="width=device-width">
<style>html,body{margin:0}iframe{border:0;display:block;width:100vw;height:100vh}</style></head><body>
<script>window.__nav=[];addEventListener("message",(e)=>{if(e.data&&e.data.type==="nano-navigate")window.__nav.push(e.data)})</script>
<iframe name="app"></iframe><script>document.querySelector("iframe").src="${PREFIX}/"+location.hash</script></body></html>`;

function seed(): void {
  db.exec(`DELETE FROM user_tasks; DELETE FROM rounds;
    INSERT INTO rounds VALUES ('r1', 't1', 'Round 1', 'red', 'first log'), ('r2', 't1', 'Round 2', 'green', 'second log');`);
  const add = db.prepare("INSERT INTO user_tasks VALUES (?, ?, ?, ?)");
  for (const n of [1, 2, 3]) add.run(`t${n}`, `Task ${n}`, "waiting for a person", `Question ${n}?`);
}

function listen(server: Server): Promise<number> {
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const a = server.address();
      if (a && typeof a === "object") resolve(a.port);
      else reject(new Error("no TCP port"));
    });
  });
}

before(async () => {
  dir = await mkdtemp(join(tmpdir(), "urban-mobile-"));
  await mkdir(join(dir, "pages"));
  for (const [id, page] of Object.entries(PAGES)) {
    await writeFile(join(dir, "pages", `${id}.page.json`), JSON.stringify(page));
  }
  await writeFile(
    join(dir, "nano.app.json"),
    JSON.stringify({
      schemaVersion: 1,
      id: "mirror",
      name: "Mirror",
      surfaces: { pages: { enabled: true, homePage: "overview", gridLayout: "cards" } },
      data: { default: "app", sources: { app: { driver: "sqlite", url: "file:./app.db" } } },
    }),
  );
  db = new DatabaseSync(join(dir, "app.db"));
  db.exec(`PRAGMA busy_timeout = 5000;
    CREATE TABLE user_tasks (task_key TEXT PRIMARY KEY, title TEXT, note TEXT, question TEXT);
    CREATE TABLE rounds (id TEXT PRIMARY KEY, task_key TEXT, label TEXT, outcome TEXT, log TEXT);
    CREATE TABLE epics (plan_key TEXT PRIMARY KEY, title TEXT, note TEXT, phase TEXT, process_key TEXT);`);
  const epic = db.prepare("INSERT INTO epics VALUES (?, ?, ?, ?, ?)");
  epic.run("acme/shop#7", "Checkout", "a reasonably long note about this epic", "build", INSTANCE);
  // Identifiers are often one unbreakable word; a card must wrap it, not widen the page.
  epic.run("acme/shop#8", "Search", "a_long_unbroken_identifier/".repeat(3), "plan", INSTANCE);
  epic.run("acme/shop#9", "one_long_unbroken_title/".repeat(3), "short", "plan", INSTANCE);
  seed();

  app = await createUrbanApp({ host: createNodeHost({ cwd: dir, log: () => {} }), engine, root: ".", port: 0 });
  await app.start();
  base = `http://127.0.0.1:${app.httpPort}`;

  proxy = createServer((req, res) => {
    const url = req.url ?? "/";
    if (!url.startsWith(`${PREFIX}/`)) {
      res.writeHead(200, { "content-type": "text/html" }).end(PARENT_HTML);
      return;
    }
    const upstream = request(base + url.slice(PREFIX.length), { method: req.method, headers: req.headers }, (r) => {
      res.writeHead(r.statusCode ?? 502, r.headers);
      r.pipe(res);
    });
    upstream.on("error", () => res.writeHead(502).end());
    req.pipe(upstream);
  });
  proxyBase = `http://127.0.0.1:${await listen(proxy)}`;
  browser = await chromium.launch({ executablePath: process.env.URBAN_E2E_CHROMIUM || undefined });
});

after(async () => {
  await browser?.close();
  if (proxy) {
    proxy.closeAllConnections();
    await new Promise<void>((resolve) => proxy.close(() => resolve()));
  }
  await app?.stop();
  db?.close();
  if (dir) await rm(dir, { recursive: true, force: true });
});

async function open(t: TestContext, hash: string, viewport = PHONE): Promise<Page> {
  const context = await browser.newContext({ viewport, hasTouch: viewport === PHONE });
  t.after(() => context.close());
  const page = await context.newPage();
  await page.clock.install();
  page.setDefaultTimeout(10_000);
  const errors: string[] = [];
  page.on("pageerror", (e) => errors.push(String(e)));
  t.after(() => assert.deepEqual(errors, [], "no uncaught page error"));
  await page.goto(`${base}/${hash}`);
  await page.locator("#page .pc-nav").waitFor();
  return page;
}

async function openEmbedded(t: TestContext, hash: string): Promise<{ page: Page; frame: Frame }> {
  const context = await browser.newContext({ viewport: PHONE, hasTouch: true });
  t.after(() => context.close());
  const page = await context.newPage();
  page.setDefaultTimeout(10_000);
  await page.goto(`${proxyBase}/console${hash}`);
  await page.frameLocator("iframe").locator("#page .pc-nav").waitFor();
  const frame = page.frame({ name: "app" });
  assert.ok(frame, "the app is framed");
  return { page, frame };
}

const card = (page: Page | Frame, gridTitle: string, text: string): Locator =>
  page.locator(".pc-card", { hasText: gridTitle }).locator("tbody > tr:not(.pc-detail-row)", { hasText: text });

/** Tap the plain "Note" value: inside the card, on no link or button of its own. */
const tapBody = (row: Locator): Promise<void> => tapAt(row.locator("td", { hasText: /./ }).nth(1));
async function tapAt(target: Locator): Promise<void> {
  await target.scrollIntoViewIfNeeded();
  const box = await target.boundingBox();
  assert.ok(box, "the target is laid out");
  await target.page().touchscreen.tap(box.x + box.width / 2, box.y + box.height / 2);
}

async function assertNoSideScroll(page: Page | Frame): Promise<void> {
  const [scroll, client] = await page.evaluate(() => [document.documentElement.scrollWidth, document.documentElement.clientWidth]);
  assert.ok(scroll <= client, `the page scrolls sideways: ${scroll} > ${client}`);
}

async function assertCards(links: Locator, labels: string[]): Promise<void> {
  assert.deepEqual(await links.locator(".pc-nav-label").allTextContents(), labels);
  const lefts = new Set<number>();
  for (const link of await links.all()) {
    await link.scrollIntoViewIfNeeded();
    assert.ok(await link.isVisible());
    const box = await link.boundingBox();
    assert.ok(box && box.height >= 44, "a card is a 44px target");
    assert.ok(box.x >= 0 && box.x + box.width <= PHONE.width, "a card fits the screen");
    lefts.add(Math.round(box.x));
  }
  if (labels.length > 1) assert.equal(lefts.size, 2, "the cards form a two-column grid");
}

test("home: every item of an un-annotated bar nav is a card, with a live badge", async (t) => {
  seed();
  const page = await open(t, "");
  await assertCards(page.locator(".pc-nav-items .pc-nav-link"), LABELS);
  assert.equal(await page.locator(".pc-nav-toggle, .pc-back").count(), 0, "home has no menu, hamburger or back control");
  assert.equal(await page.locator('.pc-nav-link[aria-current="page"]').innerText(), "Overview");
  await page.getByRole("link", { name: "Tasks (3 open)", exact: true }).waitFor();
  db.exec("DELETE FROM user_tasks WHERE task_key = 't3'");
  await page.getByRole("link", { name: "Tasks (2 open)", exact: true }).waitFor();
  assert.equal(await page.locator(".pc-nav-badge").innerText(), "2");
  assert.equal(await page.locator(".pc-nav").evaluate((n) => getComputedStyle(n).position), "static", "an open grid is not pinned");
  await assertNoSideScroll(page);
});

test("another page: the same cards sit behind a labelled menu, closed by default", async (t) => {
  seed();
  const page = await open(t, "#/epic");
  const menu = page.getByRole("button", { name: "Menu: all pages" });
  const links = page.locator(".pc-nav-items .pc-nav-link");
  assert.equal(await menu.getAttribute("aria-expanded"), "false");
  assert.equal(await links.first().isVisible(), false);
  const box = await menu.boundingBox();
  assert.ok(box && box.height >= 44);

  await menu.tap();
  assert.equal(await menu.getAttribute("aria-expanded"), "true");
  await page.getByRole("link", { name: "Tasks (3 open)", exact: true }).waitFor();
  await assertCards(links, LABELS);
  await assertNoSideScroll(page);

  await page.keyboard.press("Escape");
  await links.first().waitFor({ state: "hidden" });
  assert.equal(await menu.evaluate((n) => n === document.activeElement), true, "Escape returns focus");

  // An outside tap only closes: it must not follow the card underneath.
  await menu.tap();
  await page.touchscreen.tap(PHONE.width / 2, 150);
  await links.first().waitFor({ state: "hidden" });
  assert.equal(await menu.evaluate((n) => n === document.activeElement), true, "an outside tap returns focus");
  assert.match(page.url(), /#\/epic$/);

  await menu.tap();
  await page.getByRole("link", { name: "Velocity" }).tap();
  await page.getByRole("heading", { name: "velocity" }).waitFor();
});

test("grid cards: a card-body tap drills down and back returns; its explorer link stays separate", async (t) => {
  const page = await open(t, "#/epic");
  const row = card(page, "epics", "Checkout");
  await row.waitFor();
  assert.equal(await row.evaluate((n) => getComputedStyle(n).display), "block");
  await assertNoSideScroll(page);

  const popup = page.waitForEvent("popup");
  await tapAt(row.locator("a", { hasText: "build" }));
  assert.ok((await popup).url().endsWith(EXPLORER_HREF));
  assert.match(page.url(), /#\/epic$/, "the explorer tap did not also drill in");

  await tapBody(row);
  await page.getByText("Epic acme/shop#7", { exact: true }).waitFor();
  assert.ok(page.url().endsWith("#/epic-detail/acme%2Fshop%237"));
  const back = page.getByRole("button", { name: "Back" });
  const box = await back.boundingBox();
  assert.ok(box && box.height >= 44 && box.y < 60, "back is at the top");
  await assertNoSideScroll(page);
  await back.tap();
  await row.waitFor();
  assert.match(page.url(), /#\/epic$/);
  assert.equal(await page.locator(".pc-back").count(), 0);
});

test("a directly opened drill-down goes back to the home page, not out of the app", async (t) => {
  const page = await open(t, "#/epic-detail/x");
  await page.getByRole("button", { name: "Back" }).tap();
  await page.getByText("Overview", { exact: true }).last().waitFor();
  await page.waitForURL(/#\/overview$/);
});

test("row detail: full-screen, keeps a half-typed answer across the poll, closes with back", async (t) => {
  seed();
  const page = await open(t, "#/tasks");
  const row = card(page, "tasks", "Task 1");
  await row.waitFor();
  await tapBody(row);
  const detail = page.locator("tr.pc-detail-row:not([hidden])").first();
  const input = detail.getByLabel("Your answer");
  await input.waitFor();
  assert.deepEqual(await detail.boundingBox(), { x: 0, y: 0, ...PHONE });
  await assertNoSideScroll(page);

  await input.fill("half-typed");
  // The poll pauses while a field has focus, so leave the field to let it run.
  const back = detail.getByRole("button", { name: "Back to list" }).first();
  await back.focus();
  db.exec("UPDATE user_tasks SET title = 'Task 2 updated' WHERE task_key = 't2'");
  await page.clock.fastForward(POLL_MS);
  await page.locator("td", { hasText: "Task 2 updated" }).waitFor({ state: "attached" });
  assert.equal(await input.inputValue(), "half-typed");
  assert.equal(await back.evaluate((n) => n === document.activeElement), true, "focus survives the poll");

  await back.tap();
  await detail.waitFor({ state: "hidden" });
  assert.equal(await row.locator(".pc-chevron").evaluate((n) => n === document.activeElement), true, "focus returns to the row");
});

test("nested child rows are cards with their own full-screen detail", async (t) => {
  seed();
  const page = await open(t, "#/tasks");
  const row = card(page, "tasks", "Task 1");
  await row.waitFor();
  await tapBody(row);
  const child = page.locator(".pc-child tbody > tr:not(.pc-detail-row)", { hasText: "Round 2" });
  await child.waitFor();
  assert.notEqual(
    await child.evaluate((n) => getComputedStyle(n).backgroundColor),
    await page.locator("body").evaluate((n) => getComputedStyle(n).backgroundColor),
    "a child card is distinguishable",
  );
  await assertNoSideScroll(page);
  await tapAt(child.locator("td").nth(1));
  const log = page.getByText("second log");
  await log.waitFor();
  const nested = page.locator(".pc-child tr.pc-detail-row:not([hidden])");
  assert.deepEqual(await nested.boundingBox(), { x: 0, y: 0, ...PHONE });
  await nested.getByRole("button", { name: "Back to list" }).tap();
  await log.waitFor({ state: "hidden" });
  assert.equal(await child.locator(".pc-chevron").evaluate((n) => n === document.activeElement), true);
  assert.equal(await page.getByLabel("Your answer").isVisible(), true, "the parent detail stays open");
});

const isFocused = (target: Locator): Promise<boolean> => target.evaluate((n) => n === document.activeElement);

/** Tab all the way round in both directions: focus stays in `inside`, or leaves the document. */
async function assertFocusContained(page: Page, inside: Locator): Promise<void> {
  for (const key of ["Shift+Tab", "Tab"]) {
    let reached = 0;
    for (let i = 0; i < 25; i++) {
      await page.keyboard.press(key);
      const where = await inside.evaluate((n) => {
        const a = document.activeElement;
        return !a || a === document.body ? "" : n.contains(a) ? "inside" : a.outerHTML;
      });
      if (where === "inside") reached++;
      else assert.equal(where, "", `${key} reached a covered control`);
    }
    assert.ok(reached > 0, `${key} reaches the view's own controls`);
  }
}

test("an open detail contains focus, innermost first, and gives the page back when dismissed", async (t) => {
  seed();
  const page = await open(t, "#/tasks");
  const row = card(page, "tasks", "Task 1");
  await row.waitFor();
  const rowToggle = row.locator(".pc-chevron");
  await rowToggle.focus();
  await page.keyboard.press("Enter");
  const detail = page.locator("tr.pc-detail-row:not([hidden])").first();
  assert.equal(await isFocused(detail.locator(".pc-back").first()), true);
  const childToggle = page.locator(".pc-child tbody > tr:not(.pc-detail-row)", { hasText: "Round 2" }).locator(".pc-chevron");
  await childToggle.waitFor();
  await assertFocusContained(page, detail);
  assert.equal(await page.getByRole("button", { name: "Menu: all pages" }).count(), 0, "covered content is not exposed");

  await childToggle.focus();
  await page.keyboard.press("Enter");
  const nested = page.locator(".pc-child tr.pc-detail-row:not([hidden])");
  await assertFocusContained(page, nested);
  assert.equal(await page.getByLabel("Your answer").isVisible(), false, "the parent detail is covered too");

  await nested.locator(".pc-back").focus();
  await page.keyboard.press("Escape");
  assert.equal(await isFocused(childToggle), true);
  await assertFocusContained(page, detail);
  await childToggle.focus();
  await page.keyboard.press("Escape");
  assert.equal(await isFocused(rowToggle), true);
  await page.getByRole("button", { name: "Menu: all pages" }).focus();
  assert.equal(await isFocused(page.getByRole("button", { name: "Menu: all pages" })), true, "the page is reachable again");
});

test("a detail that disappears on refresh hands focus and the page back", async (t) => {
  seed();
  const page = await open(t, "#/tasks");
  await card(page, "tasks", "Task 1").waitFor();
  await tapBody(card(page, "tasks", "Task 1"));
  // Even with a nested detail open, which goes with it.
  const child = page.locator(".pc-child tbody > tr:not(.pc-detail-row)", { hasText: "Round 2" });
  await child.locator(".pc-chevron").click();
  await page.locator(".pc-child tr.pc-detail-row:not([hidden]) .pc-back").waitFor();
  db.exec("DELETE FROM user_tasks WHERE task_key = 't1'");
  await page.clock.fastForward(POLL_MS);
  await card(page, "tasks", "Task 1").waitFor({ state: "detached" });
  assert.equal(await isFocused(page.locator("section.pc-card")), true, "focus lands on the grid it came from");
  assert.equal(await page.getByRole("button", { name: "Menu: all pages" }).isVisible(), true);
});

test("submitting a nested detail returns focus to the child rows in the open parent", async (t) => {
  seed();
  const page = await open(t, "#/tasks");
  await card(page, "tasks", "Task 1").waitFor();
  await tapBody(card(page, "tasks", "Task 1"));
  const child = page.locator(".pc-child tbody > tr:not(.pc-detail-row)", { hasText: "Round 2" });
  await child.locator(".pc-chevron").click();
  await page.getByLabel("Comment").fill("ok");
  await page.getByRole("button", { name: "Send comment" }).tap();
  await child.waitFor({ state: "detached" });
  assert.equal(await isFocused(page.locator(".pc-child")), true);
  await assertFocusContained(page, page.locator("tr.pc-detail-row:not([hidden])").first());
});

test("a row that moves into a collapsed group does not leave the page hidden", async (t) => {
  seed();
  db.exec("UPDATE user_tasks SET note = 'open'");
  const page = await open(t, "#/grouped");
  await page.getByRole("button", { name: /^. Note open/ }).waitFor();
  await page.evaluate(() => localStorage.setItem("pc:collapsed:grouped:tasks:g:done", "1"));
  await card(page, "tasks", "Task 1").locator(".pc-chevron").click();
  await page.locator(".pc-child tbody > tr:not(.pc-detail-row)", { hasText: "Round 2" }).locator(".pc-chevron").click();
  await page.locator(".pc-child tr.pc-detail-row:not([hidden]) .pc-back").waitFor();
  db.exec("UPDATE user_tasks SET note = 'done' WHERE task_key = 't1'");
  await page.clock.fastForward(POLL_MS);
  const group = page.getByRole("button", { name: /Note done/ });
  await group.waitFor();
  assert.equal(await group.getAttribute("aria-expanded"), "false");
  assert.equal(await group.isVisible(), true);
  assert.equal(await isFocused(page.locator("section.pc-card")), true);
});

test("a menu link that causes no navigation closes the sheet and returns focus to its button", async (t) => {
  const page = await open(t, "#/annotated");
  const menu = page.getByRole("button", { name: "Menu: all pages" });
  await menu.focus();
  await page.keyboard.press("Enter");
  await assertFocusContained(page, page.locator(".pc-nav"));
  await page.getByRole("link", { name: "Annotated" }).focus();
  await page.keyboard.press("Enter");
  await page.locator(".pc-nav-items").waitFor({ state: "hidden" });
  assert.equal(await isFocused(menu), true, "the current page's own link");

  const more = page.getByRole("button", { name: "More pages" });
  await more.focus();
  await page.keyboard.press("Enter");
  const popup = page.waitForEvent("popup");
  await page.getByRole("link", { name: "Docs" }).focus();
  await page.keyboard.press("Enter");
  await (await popup).close();
  assert.equal(await isFocused(more), true, "an external link");
});

test("submitting an answer drops the row and leaves a usable page", async (t) => {
  seed();
  const page = await open(t, "#/tasks");
  await card(page, "tasks", "Task 1").waitFor();
  await tapBody(card(page, "tasks", "Task 1"));
  await page.getByLabel("Your answer").fill("yes");
  await page.getByRole("button", { name: "Send answer" }).tap();
  await card(page, "tasks", "Task 1").waitFor({ state: "detached" });
  assert.equal(await page.locator("tr.pc-detail-row:not([hidden])").count(), 0);
  assert.equal(await isFocused(page.locator("section.pc-card")), true);
  // The page underneath reacts to a tap again: nothing is left covering or locking it.
  await tapBody(card(page, "tasks", "Task 2"));
  await page.getByText("Question 2?").first().waitFor();
});

/** Every grid on the lineage page has its rows, so nothing shifts under a tap. */
async function allLoaded(page: Page | Frame): Promise<void> {
  for (const id of [...EXPLORER_GRIDS, "inert"]) await card(page, id, "Checkout").waitFor();
}
const EXPLORER_GRIDS = ["primary-link", "status-link", "locus-link"];

test("processExplorer cards open the encoded explorer URL in a new tab when standalone", async (t) => {
  const page = await open(t, "#/lineage");
  await allLoaded(page);
  for (const id of EXPLORER_GRIDS) {
    const row = card(page, id, "Checkout");
    await row.waitFor();
    const popup = page.waitForEvent("popup");
    await tapBody(row);
    const tab = await popup;
    assert.equal(tab.url(), base + EXPLORER_HREF, id);
    await tab.close();
  }
  assert.equal(page.context().pages().length, 1, "one tap opened one tab");
  const inert = card(page, "inert", "Checkout");
  assert.equal(await inert.evaluate((n) => getComputedStyle(n).cursor), "auto", "a row with no drill-in is not made tappable");
  await assertNoSideScroll(page);
});

test("processExplorer cards ask the console to navigate when embedded", async (t) => {
  const { page, frame } = await openEmbedded(t, "#/lineage");
  await allLoaded(frame);
  for (const id of EXPLORER_GRIDS) {
    const row = card(frame, id, "Checkout");
    await row.waitFor();
    await tapBody(row);
  }
  await page.waitForFunction((n) => Reflect.get(window, "__nav").length >= n, EXPLORER_GRIDS.length);
  const posted = await page.evaluate(() => Reflect.get(window, "__nav"));
  const expected = { type: "nano-navigate", target: "processExplorer", params: { instance: INSTANCE } };
  assert.deepEqual(posted, EXPLORER_GRIDS.map(() => expected));
  assert.equal(page.context().pages().length, 1, "no new tab");
});

test("the duplicated title is hidden when embedded and shown when standalone", async (t) => {
  const standalone = await open(t, "");
  assert.equal(await standalone.locator(".pc-nav-title").isVisible(), true);

  const { frame } = await openEmbedded(t, "");
  assert.equal(await frame.locator(".pc-nav-title").isVisible(), false);
  assert.equal(await frame.locator(".pc-apidocs:visible").count(), 0);
  await frame.getByRole("navigation", { name: "Workforce Mirror" }).waitFor();
  assert.equal(await frame.locator(".pc-nav-items .pc-nav-link:visible").count(), LABELS.length);
  assert.equal(await frame.locator("#page").getByText("Overview", { exact: true }).last().isVisible(), true, "page headings stay");
  assert.equal(await frame.locator(".pc-back").count(), 0);

  const drill = await openEmbedded(t, "#/epic-detail/x");
  await drill.frame.getByRole("button", { name: "Back" }).tap();
  await drill.frame.waitForURL(/#\/overview$/);
});

test("secondary items: a hamburger sheet on a phone, inline on desktop", async (t) => {
  seed();
  const page = await open(t, "#/annotated");
  await page.getByRole("button", { name: "Menu: all pages" }).tap();
  await assertCards(page.locator(".pc-nav-items .pc-nav-link"), ["Overview", "Epics", "Lineage", "Annotated"]);
  await page.keyboard.press("Escape");
  const more = page.getByRole("button", { name: "More pages" });
  await more.tap();
  assert.equal(await more.getAttribute("aria-expanded"), "true");
  await page.getByRole("link", { name: "Tasks (3 open)", exact: true }).waitFor();
  await assertCards(page.locator(".pc-nav-secondary .pc-nav-link"), ["Settings", "Docs", "Tasks"]);
  assert.equal(await page.locator(".pc-nav-secondary .pc-nav-icon").innerText(), "⚙");
  await page.keyboard.press("Escape");
  await page.locator(".pc-nav-secondary").waitFor({ state: "hidden" });
  assert.equal(await more.evaluate((n) => n === document.activeElement), true);

  const desktop = await open(t, "#/annotated", DESKTOP);
  assert.equal(await desktop.locator(".pc-nav-secondary .pc-nav-link:visible").count(), 3);
  assert.equal(await desktop.locator(".pc-nav-toggle:visible").count(), 0);
});

test('mobile.presentation:"table" stays a table that scrolls in its own container', async (t) => {
  const page = await open(t, "#/annotated");
  const row = card(page, "wide", "Checkout");
  await row.waitFor();
  assert.equal(await row.evaluate((n) => getComputedStyle(n).display), "table-row");
  const box = page.locator(".pc-grid-scroll");
  assert.ok(await box.evaluate((n) => n.scrollWidth > n.clientWidth), "the wide table overflows its container");
  await assertNoSideScroll(page);
});

test("desktop: the bar is a bar, details expand inline, a param route has no back bar", async (t) => {
  seed();
  const page = await open(t, "#/tasks", DESKTOP);
  const tops = await page.locator(".pc-nav-items .pc-nav-link").evaluateAll((ns) => ns.map((n) => Math.round(n.getBoundingClientRect().top)));
  assert.equal(tops.length, LABELS.length);
  assert.equal(new Set(tops).size, 1, "one row of links");
  assert.equal(await page.locator(".pc-nav-toggle:visible").count(), 0);
  assert.equal(await page.locator(".pc-nav").evaluate((n) => getComputedStyle(n).position), "sticky");

  const row = card(page, "tasks", "Task 1");
  await row.locator(".pc-chevron").click();
  const detail = page.locator("tr.pc-detail-row:not([hidden])").first();
  await detail.getByLabel("Your answer").waitFor();
  assert.notEqual(await detail.evaluate((n) => getComputedStyle(n).position), "fixed");
  assert.equal(await detail.locator(".pc-back:visible").count(), 0);

  const drill = await open(t, "#/epic-detail/x", DESKTOP);
  assert.equal(await drill.locator(".pc-back").count(), 0);
});

test('variant:"cards" is the card grid at every width', async (t) => {
  const page = await open(t, "#/cards-nav", DESKTOP);
  assert.equal(await page.locator(".pc-nav-items").evaluate((n) => getComputedStyle(n).display), "grid");
  assert.equal(await page.locator(".pc-nav-items .pc-nav-link:visible").count(), LABELS.length);
});
