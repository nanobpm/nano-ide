// nano-ide#699: page-width layout + content-sized appView height, on the shared fake DOM.
import { test } from "node:test";
import assert from "node:assert/strict";
import { FakeElement, installFakeDom } from "./fake-dom.test-utils.ts";
import { renderAppView, applyAppViewResize, applyPageWidth, teardown } from "./runtime.browser.js";

// A fake ResizeObserver that records every live (connected) instance, so a test can fire
// a resize and assert teardown disconnects everything.
class FakeRO {
  static live = new Set<FakeRO>();
  targets: unknown[] = [];
  cb: () => void;
  constructor(cb: () => void) {
    this.cb = cb;
    FakeRO.live.add(this);
  }
  observe(t: unknown): void {
    this.targets.push(t);
  }
  disconnect(): void {
    FakeRO.live.delete(this);
  }
}

function installRO(): () => void {
  FakeRO.live.clear();
  const prior = Reflect.getOwnPropertyDescriptor(globalThis, "ResizeObserver");
  Reflect.set(globalThis, "ResizeObserver", FakeRO);
  return () => {
    if (prior) Reflect.defineProperty(globalThis, "ResizeObserver", prior);
    else Reflect.deleteProperty(globalThis, "ResizeObserver");
  };
}

function setup(t: { after(fn: () => void): void }): FakeElement[] {
  const created: FakeElement[] = [];
  t.after(installFakeDom(created));
  t.after(installRO());
  t.after(() => teardown());
  teardown();
  return created;
}

function frameOf(created: FakeElement[]): FakeElement {
  const f = created.find((n) => n.tagName === "IFRAME");
  assert.ok(f, "an iframe is mounted");
  return f;
}

test("#699: height:content sizes the frame to the same-origin embed and follows changes", async (t) => {
  const created = setup(t);
  renderAppView({ type: "appView", props: { embed: "./e.html", height: "content" } });
  const frame = frameOf(created);
  assert.equal(frame.className, "pc-appview-frame", "unsized: keeps the 24rem floor");
  assert.equal(frame.getAttribute("scrolling"), null, "unsized: keeps the inner scrollbar");
  const root = { scrollHeight: 640, ownerDocument: { body: {} } };
  frame.contentDocument = { documentElement: root };
  await frame.fire("load");
  assert.equal(frame.style.height, "640px");
  assert.match(frame.className, /pc-appview-frame-content/);
  assert.equal(frame.getAttribute("scrolling"), "no", "sized: no inner scrollbar");
  assert.equal(FakeRO.live.size, 1);
  // Content changes (data refresh / collapsed section) → the observer re-measures.
  root.scrollHeight = 300;
  for (const ro of FakeRO.live) ro.cb();
  assert.equal(frame.style.height, "300px");
  // The 6rem floor.
  root.scrollHeight = 10;
  for (const ro of FakeRO.live) ro.cb();
  assert.equal(frame.style.height, "96px");
  // Navigation inside the frame re-attaches without leaking the old observer.
  await frame.fire("load");
  assert.equal(FakeRO.live.size, 1, "re-attach on load disconnects the previous observer");
});

test("#699: teardown leaves no observers or listeners behind", async (t) => {
  const created = setup(t);
  renderAppView({ type: "appView", props: { embed: "./e.html", height: "content" } });
  const frame = frameOf(created);
  frame.contentDocument = { documentElement: { scrollHeight: 500, ownerDocument: { body: {} } } };
  await frame.fire("load");
  assert.equal(FakeRO.live.size, 1);
  const before = frame.listenerCount();
  teardown();
  assert.equal(FakeRO.live.size, 0, "teardown disconnects the ResizeObserver");
  assert.equal(frame.listenerCount(), before - 1, "teardown removes the auto-size load listener");
  assert.deepEqual(frame.listeners.load?.length, 1, "only the (inert) override-seeding listener remains");
});

test("#702: the outgoing embed document's pagehide detaches its observer before the next load", async (t) => {
  const created = setup(t);
  renderAppView({ type: "appView", props: { embed: "./e.html", height: "content" } });
  const frame = frameOf(created);
  const winListeners = new Map<string, Set<() => void>>();
  const embedWin = {
    addEventListener(type: string, fn: () => void): void {
      if (!winListeners.has(type)) winListeners.set(type, new Set());
      winListeners.get(type)?.add(fn);
    },
    removeEventListener(type: string, fn: () => void): void {
      winListeners.get(type)?.delete(fn);
    },
  };
  frame.contentDocument = { documentElement: { scrollHeight: 500, ownerDocument: { body: {}, defaultView: embedWin } } };
  await frame.fire("load");
  assert.equal(FakeRO.live.size, 1);
  assert.equal(winListeners.get("pagehide")?.size, 1, "watches the embed window's pagehide");
  // In-frame navigation: the old document unloads before the new one loads.
  for (const fn of [...(winListeners.get("pagehide") ?? [])]) fn();
  assert.equal(FakeRO.live.size, 0, "the outgoing document is no longer observed");
  assert.equal(winListeners.get("pagehide")?.size, 0, "the pagehide listener is removed with it");
  // The incoming document can paint before its `load`: it must not be clipped at the old size.
  assert.equal(frame.style.height, "500px", "keeps the last height until the next load");
  assert.equal(frame.getAttribute("scrolling"), "auto", "the loading document gets the inner scrollbar");
  // Teardown on a live document also drops the pagehide listener.
  await frame.fire("load");
  assert.equal(frame.getAttribute("scrolling"), "no", "sized again on load");
  assert.equal(winListeners.get("pagehide")?.size, 1);
  teardown();
  assert.equal(winListeners.get("pagehide")?.size, 0);
});

test("#702: a back/forward-cache pagehide re-attaches sizing on the persisted pageshow", async (t) => {
  const created = setup(t);
  renderAppView({ type: "appView", props: { embed: "./e.html", height: "content" } });
  const frame = frameOf(created);
  const winListeners = new Map<string, Set<(ev: { persisted: boolean }) => void>>();
  const embedWin = {
    addEventListener(type: string, fn: (ev: { persisted: boolean }) => void): void {
      if (!winListeners.has(type)) winListeners.set(type, new Set());
      winListeners.get(type)?.add(fn);
    },
    removeEventListener(type: string, fn: (ev: { persisted: boolean }) => void): void {
      winListeners.get(type)?.delete(fn);
    },
  };
  const fire = (type: string, persisted: boolean): void => {
    for (const fn of [...(winListeners.get(type) ?? [])]) fn({ persisted });
  };
  const root = { scrollHeight: 500, ownerDocument: { body: {}, defaultView: embedWin } };
  frame.contentDocument = { documentElement: root };
  await frame.fire("load");
  // Into the bfcache: detached, but waiting for the restore.
  fire("pagehide", true);
  assert.equal(FakeRO.live.size, 0, "a cached document is not observed");
  assert.equal(frame.getAttribute("scrolling"), "auto", "the document replacing it is not clipped while loading");
  assert.equal(winListeners.get("pageshow")?.size, 1, "waits for the bfcache restore");
  // A non-persisted pageshow is a fresh load (handled by the iframe load): ignored.
  fire("pageshow", false);
  assert.equal(FakeRO.live.size, 0);
  // Restored from the bfcache (no iframe load fires): sizing re-attaches, then follows growth.
  root.scrollHeight = 800;
  fire("pageshow", true);
  assert.equal(FakeRO.live.size, 1, "re-attached on restore");
  assert.equal(frame.style.height, "800px", "re-measured on restore");
  assert.equal(frame.getAttribute("scrolling"), "no", "sized again on restore");
  assert.equal(winListeners.get("pageshow")?.size, 0, "the restore listener is one-shot");
  assert.equal(winListeners.get("pagehide")?.size, 1);
  // A plain (non-persisted) pagehide does not wait for a restore; teardown while cached
  // drops the restore listener too.
  fire("pagehide", false);
  assert.equal(winListeners.get("pageshow")?.size, 0);
  await frame.fire("load");
  fire("pagehide", true);
  assert.equal(winListeners.get("pageshow")?.size, 1);
  teardown();
  assert.equal(winListeners.get("pageshow")?.size, 0, "teardown removes the restore listener");
  assert.equal(winListeners.get("pagehide")?.size, 0);
});

test("#699: a cross-origin embed falls back to the min-height and accepts nano-app-resize from its frame only", async (t) => {
  const created = setup(t);
  renderAppView({ type: "appView", props: { embed: "https://x.test/e.html", height: "content" } });
  const frame = frameOf(created);
  Object.defineProperty(frame, "contentDocument", {
    get() {
      throw new Error("SecurityError");
    },
  });
  const win = {};
  frame.contentWindow = win;
  await frame.fire("load");
  assert.equal(FakeRO.live.size, 0, "no observer on an unreadable document");
  assert.equal(frame.style.height, undefined, "falls back to the CSS min-height");
  assert.equal(frame.className, "pc-appview-frame", "unsized fallback keeps 24rem + scrolling");
  assert.equal(applyAppViewResize({ source: {}, data: { type: "nano-app-resize", height: 900 } }, [frame]), true);
  assert.equal(frame.style.height, undefined, "an unknown source is rejected");
  // Malformed heights must not be coerced (Number(null|""|false) === 0) into a 96px clip.
  for (const height of [null, "", false, "900", undefined, -1, Number.NaN, Number.POSITIVE_INFINITY, [], {}]) {
    assert.equal(applyAppViewResize({ source: win, data: { type: "nano-app-resize", height } }, [frame]), true);
    assert.equal(frame.style.height, undefined, `malformed height ${String(height)} is ignored`);
    assert.equal(frame.className, "pc-appview-frame", `malformed height ${String(height)} keeps the fallback`);
  }
  assert.equal(applyAppViewResize({ source: win, data: { type: "nano-app-resize", height: 900 } }, [frame]), true);
  assert.equal(frame.style.height, "900px");
  assert.match(frame.className, /pc-appview-frame-content/);
  // The load that follows a message keeps the size (the embed may post before load);
  // a further navigation that never reports restores the fallback.
  await frame.fire("load");
  assert.equal(frame.style.height, "900px", "a message landed this cycle: load keeps it");
  await frame.fire("load");
  assert.equal(frame.className, "pc-appview-frame");
  assert.equal(frame.getAttribute("scrolling"), "auto");
  assert.equal(frame.style.height, "");
  assert.equal(applyAppViewResize({ source: win, data: { type: "other" } }, [frame]), false, "other messages fall through to the relay");
});

test("#699: a viewport-coupled scrollHeight still lets the frame shrink", async (t) => {
  const created = setup(t);
  renderAppView({ type: "appView", props: { embed: "./e.html", height: "content" } });
  const frame = frameOf(created);
  let content = 640;
  // Like a real document: scrollHeight is at least the current viewport (the frame height).
  const root = {
    get scrollHeight() { return Math.max(content, Number.parseInt(frame.style.height ?? "0", 10) || 0); },
    ownerDocument: { body: {} },
  };
  frame.contentDocument = { documentElement: root };
  await frame.fire("load");
  assert.equal(frame.style.height, "640px");
  content = 200;
  for (const ro of FakeRO.live) ro.cb();
  assert.equal(frame.style.height, "200px");
});

test("#699: viewport-relative content that still overflows after sizing restores scrolling", async (t) => {
  const created = setup(t);
  renderAppView({ type: "appView", props: { embed: "./e.html", height: "content" } });
  const frame = frameOf(created);
  // height: calc(100vh + 100px) — content always exceeds the viewport by 100px.
  const root = {
    get scrollHeight() { return (Number.parseInt(frame.style.height ?? "0", 10) || 0) + 100; },
    ownerDocument: { body: {} },
  };
  frame.contentDocument = { documentElement: root };
  await frame.fire("load");
  assert.equal(frame.getAttribute("scrolling"), "auto", "unbounded content keeps an inner scrollbar");
  for (const ro of FakeRO.live) ro.cb();
  assert.equal(frame.getAttribute("scrolling"), "auto", "re-measure keeps the scrollbar");
});

test("#699: DOM changes under fixed-height roots re-measure via MutationObserver", async (t) => {
  const created = setup(t);
  const mos: { cb: () => void; disconnected: boolean }[] = [];
  class FakeMO {
    rec: { cb: () => void; disconnected: boolean };
    constructor(cb: () => void) { this.rec = { cb, disconnected: false }; mos.push(this.rec); }
    observe(): void {}
    disconnect(): void { this.rec.disconnected = true; }
  }
  const prior = Reflect.getOwnPropertyDescriptor(globalThis, "MutationObserver");
  Reflect.set(globalThis, "MutationObserver", FakeMO);
  t.after(() => {
    if (prior) Reflect.defineProperty(globalThis, "MutationObserver", prior);
    else Reflect.deleteProperty(globalThis, "MutationObserver");
  });
  renderAppView({ type: "appView", props: { embed: "./e.html", height: "content" } });
  const frame = frameOf(created);
  const root = { scrollHeight: 400, ownerDocument: { body: {} } };
  frame.contentDocument = { documentElement: root };
  await frame.fire("load");
  assert.equal(frame.style.height, "400px");
  // Neither observed box resized (html/body height:100%), but content grew.
  root.scrollHeight = 900;
  for (const m of mos) if (!m.disconnected) m.cb();
  assert.equal(frame.style.height, "900px");
  teardown();
  assert.ok(mos.every((m) => m.disconnected), "teardown disconnects the MutationObserver");
});

test("#699: a non-content frame ignores nano-app-resize; a fixed CSS height is applied", (t) => {
  const created = setup(t);
  renderAppView({ type: "appView", props: { embed: "./e.html", height: "32rem" } });
  const frame = frameOf(created);
  assert.equal(frame.style.height, "32rem");
  const win = {};
  frame.contentWindow = win;
  applyAppViewResize({ source: win, data: { type: "nano-app-resize", height: 900 } }, [frame]);
  assert.equal(frame.style.height, "32rem");
  assert.equal(FakeRO.live.size, 0);
});

test("#699: fill wins over height (no auto-size wiring when both are set)", (t) => {
  const created = setup(t);
  const section = renderAppView({ type: "appView", props: { embed: "./e.html", height: "content", fill: true } });
  assert.equal(section.className, "pc-appview pc-appview-fill");
  assert.equal(frameOf(created).className, "pc-appview-frame");
});

test("#699: applyPageWidth — page layout.width overrides the app default; default is narrow", () => {
  const dataset: Record<string, string> = { pageWidthDefault: "wide" };
  const body = { dataset };
  applyPageWidth(body, { layout: { width: "full" } });
  assert.equal(body.dataset.pageWidth, "full");
  applyPageWidth(body, { title: "x" });
  assert.equal(body.dataset.pageWidth, "wide");
  const bareDataset: Record<string, string> = {};
  const bare = { dataset: bareDataset };
  applyPageWidth(bare, {});
  assert.equal(bare.dataset.pageWidth, "narrow");
});

test("#700: a cross-origin resize posted before load survives that load", async (t) => {
  const created = setup(t);
  renderAppView({ type: "appView", props: { embed: "https://x.test/e.html", height: "content" } });
  const frame = frameOf(created);
  Object.defineProperty(frame, "contentDocument", {
    get() {
      throw new Error("SecurityError");
    },
  });
  const win = {};
  frame.contentWindow = win;
  applyAppViewResize({ source: win, data: { type: "nano-app-resize", height: 150 } }, [frame]);
  await frame.fire("load");
  assert.equal(frame.style.height, "150px");
  assert.match(frame.className, /pc-appview-frame-content/);
});

test("#700: a resize from the previous document cannot clip an unsized navigation", async (t) => {
  const created = setup(t);
  renderAppView({ type: "appView", props: { embed: "https://x.test/e.html", height: "content" } });
  const frame = frameOf(created);
  Object.defineProperty(frame, "contentDocument", {
    get() {
      throw new Error("SecurityError");
    },
  });
  const win = {};
  frame.contentWindow = win;
  await frame.fire("load");
  // The loaded document reports 900px, then navigates to one that never reports.
  applyAppViewResize({ source: win, data: { type: "nano-app-resize", height: 900 } }, [frame]);
  assert.equal(frame.getAttribute("scrolling"), "no");
  await frame.fire("load");
  assert.equal(frame.getAttribute("scrolling"), "auto", "stale size keeps the inner scrollbar");
  // A fresh report from the new document switches scrolling off again.
  applyAppViewResize({ source: win, data: { type: "nano-app-resize", height: 300 } }, [frame]);
  assert.equal(frame.style.height, "300px");
  assert.equal(frame.getAttribute("scrolling"), "no");
});

test("#700: the first measurement of short content is not floored at the 24rem fallback", async (t) => {
  const created = setup(t);
  renderAppView({ type: "appView", props: { embed: "./e.html", height: "content" } });
  const frame = frameOf(created);
  // Like a real document: scrollHeight is at least the viewport, which the fallback class
  // floors at 384px (24rem) while the sized class floors at 96px.
  const root = {
    get scrollHeight() {
      const floor = frame.className.includes("pc-appview-frame-content") ? 96 : 384;
      return Math.max(120, floor, Number.parseInt(frame.style.height ?? "0", 10) || 0);
    },
    ownerDocument: { body: {} },
  };
  frame.contentDocument = { documentElement: root };
  await frame.fire("load");
  assert.equal(frame.style.height, "120px");
});

test("#700: an invalid CSS height keeps the default 24rem minimum (not cleared)", (t) => {
  const created = setup(t);
  const prior = Reflect.getOwnPropertyDescriptor(globalThis, "CSS");
  Reflect.set(globalThis, "CSS", { supports: (_p: string, v: string) => v !== "tall" });
  t.after(() => {
    if (prior) Reflect.defineProperty(globalThis, "CSS", prior);
    else Reflect.deleteProperty(globalThis, "CSS");
  });
  renderAppView({ type: "appView", props: { embed: "./e.html", height: "tall" } });
  const bad = frameOf(created);
  assert.notEqual(bad.style.minHeight, "0", "invalid height must not drop the floor");
  assert.equal(bad.style.height ?? "", "", "invalid height is not applied");
});
