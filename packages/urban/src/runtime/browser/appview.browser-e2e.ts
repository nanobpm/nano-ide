// nano-ide#701: real-browser validation of the content-sized appView (nano-ide#699).
//
// The fake-DOM unit tests (runtime.layout.test.ts) pin the sizing state machine, but they
// cannot model what a real engine does: an iframe's documentElement.scrollHeight is coupled
// to the frame's own viewport, ResizeObserver/MutationObserver deliver feedback
// asynchronously, viewport-relative content grows with the frame, and late resources
// (an image arriving after the first layout) resize the embed long after `load`. This suite
// mounts renderAppView in headless Chromium, with the shipped renderer CSS, against real
// same-origin and cross-origin embeds served over HTTP.
//
// Run: `npm run test:browser -w packages/urban`. It needs a Chromium for playwright-core
// (`npx playwright-core install chromium`), or set URBAN_BROWSER_EXECUTABLE to a
// Chromium/Chrome binary.
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import { readFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { chromium, type Browser, type Frame, type Page } from "playwright-core";
import { RENDERER_CSS } from "../core/modules/pages.ts";

const RUNTIME_SRC = readFileSync(new URL("./runtime.browser.js", import.meta.url), "utf8");

// The host page: the real renderer CSS, plus a module that mounts one content-sized appView
// for `?embed=` and wires the runtime's own resize handler for the cross-origin leg.
const HOST_HTML = `<!doctype html><html><head><meta charset="utf-8"><style>${RENDERER_CSS}</style></head>
<body><div id="mount"></div><script type="module">
import { renderAppView, applyAppViewResize } from "./runtime.browser.js";
const embed = new URLSearchParams(location.search).get("embed");
const section = renderAppView({ type: "appView", props: { embed, height: "content" } });
document.getElementById("mount").append(section);
const frame = section.querySelector("iframe");
frame.loading = "eager";
window.addEventListener("message", (ev) => applyAppViewResize(ev, [frame]));
window.__frame = frame;
</script></body></html>`;

/** A 10x`h` SVG, so a late image has an intrinsic height without width/height attributes. */
const svg = (h: number): string =>
  `<svg xmlns="http://www.w3.org/2000/svg" width="10" height="${h}"><rect width="10" height="${h}"/></svg>`;

const EMBEDS: Record<string, string> = {
  "/tall.html": `<!doctype html><html><body style="margin:0">
<div id="box" style="height:640px"></div></body></html>`,
  "/full.html": `<!doctype html><html style="height:100%"><body style="margin:0;height:100%">
<div id="box" style="height:200px"></div></body></html>`,
  "/late-image.html": `<!doctype html><html><body style="margin:0">
<div style="height:150px"></div><img id="img" style="display:block"></body></html>`,
  "/vh.html": `<!doctype html><html><body style="margin:0">
<div style="height:calc(100vh + 100px)"></div></body></html>`,
  // Cross-origin: reports its height before `load` (a slow image holds `load` back).
  "/xo-early.html": `<!doctype html><html><body style="margin:0">
<div style="height:500px"></div>
<script>parent.postMessage({ type: "nano-app-resize", height: 500 }, "*");</script>
<img src="/slow.svg?h=10&delay=400"></body></html>`,
};

function serve(): Promise<Server> {
  const server = createServer((req, res) => {
    const url = new URL(req.url || "/", "http://localhost");
    if (url.pathname === "/host.html") {
      res.writeHead(200, { "content-type": "text/html" }).end(HOST_HTML);
    } else if (url.pathname === "/runtime.browser.js") {
      res.writeHead(200, { "content-type": "text/javascript" }).end(RUNTIME_SRC);
    } else if (url.pathname === "/slow.svg") {
      const h = Number(url.searchParams.get("h") || "10");
      const delay = Number(url.searchParams.get("delay") || "0");
      setTimeout(() => res.writeHead(200, { "content-type": "image/svg+xml" }).end(svg(h)), delay);
    } else if (EMBEDS[url.pathname] !== undefined) {
      res.writeHead(200, { "content-type": "text/html" }).end(EMBEDS[url.pathname]);
    } else {
      res.writeHead(404).end();
    }
  });
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve(server)));
}

let server: Server;
let browser: Browser;
let port = 0;

before(async () => {
  server = await serve();
  const addr: AddressInfo | string | null = server.address();
  assert.ok(addr && typeof addr === "object");
  port = addr.port;
  const executablePath = process.env.URBAN_BROWSER_EXECUTABLE || undefined;
  browser = await chromium.launch({ executablePath });
});

after(async () => {
  await browser?.close();
  await new Promise((r) => server?.close(r));
});

interface FrameState {
  height: number;
  scrolling: string | null;
  sized: boolean;
}

/** Mount the host (same origin: 127.0.0.1) with `embed`, which may be absolute (cross-origin). */
async function mount(embed: string): Promise<Page> {
  const page = await browser.newPage({ viewport: { width: 800, height: 600 } });
  await page.goto(`http://127.0.0.1:${port}/host.html?embed=${encodeURIComponent(embed)}`);
  await page.waitForFunction(() => Reflect.get(window, "__frame") !== undefined);
  return page;
}

function frameState(page: Page): Promise<FrameState> {
  return page.evaluate(() => {
    const f = document.querySelector("iframe");
    if (!f) throw new Error("no iframe mounted");
    return {
      height: f.clientHeight,
      scrolling: f.getAttribute("scrolling"),
      sized: f.classList.contains("pc-appview-frame-content"),
    };
  });
}

/** Wait until the frame's laid-out content height settles at `px` (observers are async). */
async function waitHeight(page: Page, px: number): Promise<void> {
  await page.waitForFunction((want) => document.querySelector("iframe")?.clientHeight === want, px, { timeout: 5000 });
}

function embedFrame(page: Page): Frame {
  const f = page.frames().find((fr) => fr !== page.mainFrame());
  assert.ok(f, "the embed frame exists");
  return f;
}

test("#701: a same-origin embed sizes the frame to its content, then shrinks with it", async () => {
  const page = await mount("./tall.html");
  try {
    await waitHeight(page, 640);
    const s = await frameState(page);
    assert.equal(s.sized, true);
    assert.equal(s.scrolling, "no");
    // Collapse: scrollHeight is coupled to the 640px viewport, so this is the real shrink path.
    await embedFrame(page).evaluate(() => {
      const box = document.getElementById("box");
      if (box) box.style.height = "200px";
    });
    await waitHeight(page, 200);
    // Grow again past the original height.
    await embedFrame(page).evaluate(() => {
      const box = document.getElementById("box");
      if (box) box.style.height = "900px";
    });
    await waitHeight(page, 900);
  } finally {
    await page.close();
  }
});

test("#701: html/body height:100% roots still follow descendant growth", async () => {
  const page = await mount("./full.html");
  try {
    await waitHeight(page, 200);
    await embedFrame(page).evaluate(() => {
      const box = document.getElementById("box");
      if (box) box.style.height = "700px";
    });
    await waitHeight(page, 700);
    assert.equal((await frameState(page)).scrolling, "no");
  } finally {
    await page.close();
  }
});

test("#701: a late resource (image loaded after the first layout) resizes the frame", async () => {
  const page = await mount("./late-image.html");
  try {
    await waitHeight(page, 150);
    await embedFrame(page).evaluate(() => {
      const img = document.getElementById("img");
      if (img) img.setAttribute("src", "/slow.svg?h=450&delay=300");
    });
    await waitHeight(page, 600);
  } finally {
    await page.close();
  }
});

test("#701: viewport-relative content keeps the inner scrollbar and does not feedback-loop", async () => {
  const page = await mount("./vh.html");
  try {
    await page.waitForFunction(() => document.querySelector("iframe")?.getAttribute("scrolling") === "auto", null, { timeout: 5000 });
    const first = await frameState(page);
    await page.waitForTimeout(500);
    const later = await frameState(page);
    assert.equal(later.height, first.height, "the frame height is stable, not growing on every observation");
    assert.equal(later.scrolling, "auto", "content taller than the frame stays reachable");
  } finally {
    await page.close();
  }
});

test("#701: a cross-origin report posted before `load` survives the load", async () => {
  // localhost vs 127.0.0.1: a different origin, so contentDocument is unreadable.
  const page = await mount(`http://localhost:${port}/xo-early.html`);
  try {
    await waitHeight(page, 500);
    // Wait for the slow image (and so the frame's `load`) to complete, then re-check.
    await embedFrame(page).waitForLoadState("load");
    await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => r(null))));
    const s = await frameState(page);
    assert.equal(s.height, 500, "the pre-load report is kept after load");
    assert.equal(s.sized, true);
  } finally {
    await page.close();
  }
});
