// Guard: a browser test that launches Chromium itself can miss the URBAN_E2E_CHROMIUM override and
// fail on a machine without the pinned revision while its siblings pass (nano-ide#484 retro).
import { test } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";

const SRC = new URL("../../", import.meta.url);

test("every browser-e2e file starts Chromium through launchChromium()", () => {
  const files = readdirSync(SRC, { recursive: true, encoding: "utf8" }).filter((f) => f.endsWith(".browser-e2e.ts"));
  assert.ok(files.length > 0, "found no browser-e2e files to check");
  const offenders = files.filter((f) => {
    const source = readFileSync(new URL(f, SRC), "utf8");
    return /\bchromium\s*\.\s*launch/.test(source) || !source.includes("launchChromium()");
  });
  assert.deepEqual(offenders, [], "use launchChromium() from src/runtime/browser/chromium.test-utils.ts");
});
