// nano-ide#702: real-browser check of the content-sized appView (nano-ide#699).
//
// The fake-DOM tests (runtime.layout.test.ts) pin the sizing logic, but they cannot show what a
// real layout engine does with the synchronous "collapse to the floor, read scrollHeight, apply"
// step that autoSizeAppView runs inside ResizeObserver/MutationObserver callbacks. Here a
// headless Chromium renders the REAL runtime module (runtime.browser.js) with the REAL shell CSS
// (RENDERER_CSS) and drives an embed through growth, shrink and in-frame navigation, checking:
//   - the frame ends at the embed's content height each time;
//   - no ResizeObserver loop error is reported (the collapse happens inside the RO callback);
//   - no painted frame shows the collapsed 6rem floor or an overflowing (clipped/scrollbar) embed
//     between two sized states — sampled every animation frame (scrollbar flicker check).
//
// Run with `npm run test:browser -w packages/urban` (CI: the `urban-browser` job). It needs a
// Playwright Chromium: `npx playwright-core install chromium`, or point URBAN_E2E_CHROMIUM at a
// local Chromium/Chrome executable.
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { chromium, type Browser, type Page } from "playwright-core";
import { RENDERER_CSS } from "../core/modules/pages.ts";

const RUNTIME_SRC = readFileSync(new URL("../browser/runtime.browser.js", import.meta.url), "utf8");
const FLOOR_PX = 96; // APP_VIEW_MIN_HEIGHT_PX in runtime.browser.js

// The host page mounts ONE content-sized appView through the real renderer and records, on
// every animation frame, the frame's painted height and whether the embed overflows its
// viewport (which, with scrolling=no, is clipping; in the fallback it is an inner scrollbar).
const HOST_HTML = `<!doctype html>
<html><head><meta charset="utf-8"><style>${RENDERER_CSS}</style></head>
<body><div id="host"></div>
<script>
  window.__errors = [];
  window.addEventListener("error", (e) => window.__errors.push(String(e.message)));
  window.__samples = [];
  window.__sampling = false;
  // Sample AFTER each frame paints (a task queued from rAF runs after that frame's
  // layout, ResizeObserver delivery and paint), so a sample is the state the user saw — not
  // a pre-layout read that the frame's ResizeObserver pass corrects before painting.
  const sample = () => {
    const f = document.querySelector("iframe");
    if (window.__sampling && f) {
      let overflow = null;
      try {
        const d = f.contentDocument && f.contentDocument.documentElement;
        if (d) overflow = d.scrollHeight > d.clientHeight || f.contentWindow.innerWidth !== d.clientWidth;
      } catch (_e) {}
      window.__samples.push({ h: f.clientHeight, overflow, sized: f.getAttribute("scrolling") === "no" });
    }
  };
  const tick = () => {
    setTimeout(sample, 0);
    requestAnimationFrame(tick);
  };
  requestAnimationFrame(tick);
</script>
<script type="module">
  import { renderAppView } from "./runtime.js";
  document.getElementById("host").append(renderAppView({ type: "appView", props: { embed: "./embed-a.html", height: "content" } }));
  window.__mounted = true;
</script>
</body></html>`;

// Body margin 0 so the content height equals the box height. Each embed also reports its own
// errors (a loop error can surface on either window).
const embed = (px: number) => `<!doctype html>
<html><head><meta charset="utf-8"><style>html,body{margin:0}#box{height:${px}px;background:#345}</style></head>
<body><div id="box"></div><script>window.addEventListener("error",(e)=>parent.__errors.push("embed: "+e.message))</script></body></html>`;

const PIXEL_GIF = Buffer.from("R0lGODlhAQABAAAAACH5BAEKAAEALAAAAAABAAEAAAICTAEAOw==", "base64");

const ROUTES: Record<string, [string, string]> = {
  "/": ["text/html", HOST_HTML],
  "/runtime.js": ["text/javascript", RUNTIME_SRC],
  "/embed-a.html": ["text/html", embed(200)],
  "/embed-b.html": ["text/html", embed(700)],
  // Painted long before its `load`, which waits for the image the server holds back.
  "/embed-slow.html": ["text/html", embed(700).replace("</body>", '<img src="./held.png" hidden></body>')],
  "/favicon.ico": ["image/x-icon", ""],
};

let server: Server;
let browser: Browser;
let page: Page;
const consoleErrors: string[] = [];
let releaseHeldImage: (() => void) | undefined;

before(async () => {
  server = createServer((req, res) => {
    if (req.url === "/held.png") {
      releaseHeldImage = () => res.writeHead(200, { "content-type": "image/gif" }).end(PIXEL_GIF);
      return;
    }
    const route = ROUTES[(req.url ?? "/").split("?")[0]];
    if (!route) {
      res.writeHead(404).end();
      return;
    }
    res.writeHead(200, { "content-type": `${route[0]}; charset=utf-8` }).end(route[1]);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr: string | AddressInfo | null = server.address();
  assert.ok(addr && typeof addr === "object", "the server listens on a TCP port");
  const { port } = addr;
  browser = await chromium.launch({ executablePath: process.env.URBAN_E2E_CHROMIUM || undefined });
  page = await browser.newPage({ viewport: { width: 1000, height: 800 } });
  page.on("console", (m) => {
    if (m.type() === "error") consoleErrors.push(m.text());
  });
  page.on("pageerror", (e) => consoleErrors.push(String(e)));
  await page.goto(`http://127.0.0.1:${port}/`);
  await page.waitForFunction("window.__mounted === true");
});

after(async () => {
  await browser?.close();
  await new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve()));
});

/** Wait until the frame is sized to `px` and has stayed there for a few frames. */
async function settleAt(px: number): Promise<void> {
  await page.waitForFunction(
    `(() => { const f = document.querySelector("iframe"); return f && f.getAttribute("scrolling") === "no" && f.clientHeight === ${px}; })()`,
  );
  // Let a few more frames paint so a late observer callback (a loop) would show up.
  await page.evaluate("new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(() => setTimeout(r, 100))))");
}

type Sample = { h: number; overflow: boolean | null; sized: boolean };

/** Run `action` in the page, sampling every painted frame until the frame settles at `px`. */
async function sampled(action: string, px: number): Promise<Sample[]> {
  await page.evaluate("window.__samples = []; window.__sampling = true;");
  // Apply the change inside a rAF callback so it lands before that frame's layout: the
  // post-paint samples then never observe a mutation the next paint has not yet handled.
  await page.evaluate(`new Promise((r) => requestAnimationFrame(() => { ${action}; r(); }))`);
  await settleAt(px);
  const out = await page.evaluate("(() => { window.__sampling = false; return JSON.stringify(window.__samples); })()");
  const parsed: Sample[] = JSON.parse(String(out));
  return parsed;
}

async function errors(): Promise<string[]> {
  const out = await page.evaluate("JSON.stringify(window.__errors)");
  const parsed: string[] = JSON.parse(String(out));
  return [...parsed, ...consoleErrors];
}

/**
 * Between two sized states, no painted frame may show the floor, and no painted sized frame —
 * at the old height or the new one — may show an overflowing (clipped) embed.
 */
function assertNoFlicker(samples: Sample[], from: number, to: number): void {
  assert.ok(samples.length > 0, "frames were sampled");
  for (const s of samples) {
    assert.ok(s.h === from || s.h === to, `painted only the old (${from}px) or new (${to}px) height, saw ${s.h}px`);
    if (s.sized) assert.equal(s.overflow, false, `sized at ${s.h}px: the embed must not overflow (clip / scrollbar)`);
  }
}

test("#702: initial load sizes the frame to the embed content", async () => {
  await settleAt(200);
  assert.deepEqual(await errors(), []);
  const ov = await page.evaluate(
    `(() => { const d = document.querySelector("iframe").contentDocument.documentElement; return d.scrollHeight > d.clientHeight; })()`,
  );
  assert.equal(ov, false, "the sized embed has no overflow (no inner scrollbar needed)");
});

test("#702: growth follows the content without loops or flicker", async () => {
  const samples = await sampled(`document.querySelector("iframe").contentDocument.getElementById("box").style.height = "600px"`, 600);
  assertNoFlicker(samples, 200, 600);
  assert.deepEqual(await errors(), [], "no ResizeObserver loop / page errors");
});

test("#702: shrink collapses the frame back down (the floor read never paints)", async () => {
  const samples = await sampled(`document.querySelector("iframe").contentDocument.getElementById("box").style.height = "150px"`, 150);
  assertNoFlicker(samples, 600, 150);
  assert.ok(!samples.some((s) => s.h === FLOOR_PX), "the collapsed floor height is never painted");
  assert.deepEqual(await errors(), []);
});

test("#702: content below the floor holds the 6rem floor", async () => {
  const samples = await sampled(`document.querySelector("iframe").contentDocument.getElementById("box").style.height = "20px"`, FLOOR_PX);
  assertNoFlicker(samples, 150, FLOOR_PX);
  assert.deepEqual(await errors(), []);
});

test("#702: in-frame navigation re-attaches and re-sizes (taller, then shorter)", async () => {
  const taller = await sampled(`document.querySelector("iframe").contentWindow.location.href = "./embed-b.html"`, 700);
  // During navigation the frame keeps its last size until the new document loads.
  assertNoFlicker(taller, FLOOR_PX, 700);
  const shorter = await sampled(`document.querySelector("iframe").contentWindow.location.href = "./embed-a.html"`, 200);
  assertNoFlicker(shorter, 700, 200);
  // The re-attached observer still follows the new document.
  const grown = await sampled(`document.querySelector("iframe").contentDocument.getElementById("box").style.height = "450px"`, 450);
  assertNoFlicker(grown, 200, 450);
  assert.deepEqual(await errors(), []);
});

test("in-frame navigation: a document that paints before its load is scrollable, never clipped", async () => {
  await page.evaluate(`document.querySelector("iframe").contentWindow.location.href = "./embed-slow.html"`);
  await page.waitForFunction(
    `(() => { const f = document.querySelector("iframe"); return f.contentWindow.location.pathname === "/embed-slow.html" && f.contentDocument.readyState !== "loading"; })()`,
  );
  const loading = await page.evaluate(
    `(() => { const f = document.querySelector("iframe"); const d = f.contentDocument.documentElement; return JSON.stringify([f.contentDocument.readyState, d.scrollHeight > d.clientHeight, f.getAttribute("scrolling")]); })()`,
  );
  assert.equal(loading, JSON.stringify(["interactive", true, "auto"]), "overflows while loading, so it keeps the inner scrollbar");
  while (!releaseHeldImage) await new Promise((r) => setTimeout(r, 10));
  releaseHeldImage();
  await settleAt(700);
  assert.deepEqual(await errors(), []);
});
