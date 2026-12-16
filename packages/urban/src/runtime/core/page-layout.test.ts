import { test } from "node:test";
import assert from "node:assert/strict";
import { PAGE_WIDTHS, PAGE_WIDTH_DEFAULT, collectPageIssues, isAppViewHeight, isPageWidth } from "./page-layout.ts";

test("#699: page widths are narrow | wide | full, default narrow", () => {
  assert.deepEqual([...PAGE_WIDTHS], ["narrow", "wide", "full"]);
  assert.equal(PAGE_WIDTH_DEFAULT, "narrow");
  assert.equal(isPageWidth("wide"), true);
  assert.equal(isPageWidth("huge"), false);
});

test("#699: appView height accepts content or a CSS length", () => {
  for (const v of ["content", "32rem", "480px", "60vh", "50%", "1.5em"]) assert.equal(isAppViewHeight(v), true, v);
  for (const v of ["", "auto", "-1px", "32", 32, null, "calc(1px)"]) assert.equal(isAppViewHeight(v), false, String(v));
});

test("#699: collectPageIssues accepts valid layout + appView props", () => {
  const doc = {
    layout: { width: "full", mobile: "stack" },
    nodes: [
      { type: "appView", props: { embed: "./e.html", height: "content" } },
      { type: "appView", props: { embed: "./f.html", fill: true } },
      { type: "text", props: { text: "x", height: "whatever" } },
    ],
  };
  assert.deepEqual(collectPageIssues(doc, "pages/home.page.json"), []);
});

test("#699: collectPageIssues rejects unknown width/height and height+fill (incl. mobile variant)", () => {
  const doc = {
    layout: { width: "huge" },
    nodes: [
      { type: "appView", props: { height: "tall" } },
      { type: "appView", props: { height: "content", fill: true } },
    ],
    mobile: { nodes: [{ type: "appView", props: { height: "auto" } }] },
  };
  assert.deepEqual(
    collectPageIssues(doc, "p").map((i) => i.path),
    ["p: layout.width", "p: nodes[0].props.height", "p: nodes[1].props", "p: mobile.nodes[0].props.height"],
  );
  assert.deepEqual(collectPageIssues("x", "p").map((i) => i.path), ["p"]);
  assert.deepEqual(collectPageIssues({ layout: "wide" }, "p").map((i) => i.path), ["p: layout"]);
});
