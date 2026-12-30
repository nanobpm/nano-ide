import assert from "node:assert/strict";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { publishCopyExclusive } from "./boot-app.ts";

test("publishCopyExclusive publishes a complete copy and leaves no temp file", async () => {
  const dir = await mkdtemp(join(tmpdir(), "publish-copy-"));
  try {
    await writeFile(join(dir, "src.db"), "template");
    await publishCopyExclusive(join(dir, "src.db"), join(dir, "app.db"));
    assert.equal(await readFile(join(dir, "app.db"), "utf8"), "template");
    assert.deepEqual((await readdir(dir)).sort(), ["app.db", "src.db"]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("publishCopyExclusive never replaces an existing (live) database and cleans up", async () => {
  const dir = await mkdtemp(join(tmpdir(), "publish-copy-"));
  try {
    await writeFile(join(dir, "src.db"), "template");
    await writeFile(join(dir, "app.db"), "live");
    await publishCopyExclusive(join(dir, "src.db"), join(dir, "app.db"));
    assert.equal(await readFile(join(dir, "app.db"), "utf8"), "live");
    assert.deepEqual((await readdir(dir)).sort(), ["app.db", "src.db"]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("concurrent publishes yield exactly one complete database", async () => {
  const dir = await mkdtemp(join(tmpdir(), "publish-copy-"));
  try {
    const payload = "x".repeat(1 << 20);
    await writeFile(join(dir, "src.db"), payload);
    await Promise.all(Array.from({ length: 8 }, () => publishCopyExclusive(join(dir, "src.db"), join(dir, "app.db"))));
    assert.equal(await readFile(join(dir, "app.db"), "utf8"), payload);
    assert.deepEqual((await readdir(dir)).sort(), ["app.db", "src.db"]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
