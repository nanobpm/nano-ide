import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync, constants } from "node:sqlite";
import {
  guardSqlite,
  isDeniedSql,
  SQLITE_ATTACH,
  SQLITE_DENY,
  SQLITE_DETACH,
  SQLITE_FUNCTION,
  SQLITE_OK,
} from "./sqlite-guard.ts";
import { createNodeHost } from "../adapters/node.ts";
import { openSqliteSource } from "./modules/datasource.ts";
import type { SqliteDb } from "./host.ts";

test("hardcoded SQLite action codes match node:sqlite constants", () => {
  // Read structurally: the `@types/node` floor does not declare the authorizer constants yet.
  const native: Record<string, unknown> = { ...constants };
  assert.equal(SQLITE_OK, native.SQLITE_OK);
  assert.equal(SQLITE_DENY, native.SQLITE_DENY);
  assert.equal(SQLITE_ATTACH, native.SQLITE_ATTACH);
  assert.equal(SQLITE_DETACH, native.SQLITE_DETACH);
  assert.equal(SQLITE_FUNCTION, native.SQLITE_FUNCTION);
});

test("isDeniedSql flags ATTACH/DETACH/load_extension but ignores literals and comments", () => {
  for (const sql of [
    "ATTACH DATABASE '/etc/x.db' AS x",
    "attach '/tmp/x.db' as x",
    "  /* hi */ DeTaCh x",
    "SELECT load_extension('evil')",
    "SELECT LOAD_EXTENSION ('evil')",
    "SELECT 1; ATTACH 'x' AS y",
  ]) {
    assert.equal(isDeniedSql(sql), true, sql);
  }
  for (const sql of [
    "SELECT 'ATTACH DATABASE x' AS s",
    "SELECT 1 -- attach later\n",
    "SELECT 1 /* detach load_extension( */",
    'SELECT "attach" FROM t',
    "SELECT [detach] FROM t",
    "SELECT 'it''s attach' AS s",
    "SELECT attachment, detached FROM t",
    "CREATE TABLE t (id INTEGER PRIMARY KEY)",
  ]) {
    assert.equal(isDeniedSql(sql), false, sql);
  }
});

const DENIED = [
  "ATTACH DATABASE ':memory:' AS other",
  "DETACH DATABASE main",
  "SELECT load_extension('nope')",
];

function opened(forceLexical: boolean): SqliteDb {
  const native = new DatabaseSync(":memory:");
  const inner: SqliteDb = {
    exec: (sql) => native.exec(sql),
    run: (sql, params = []) => {
      const r = native.prepare(sql).run(...params.map(String));
      return { changes: Number(r.changes), lastInsertRowid: r.lastInsertRowid };
    },
    all: <T>(sql: string) => {
      // biome-ignore lint/plugin: test double — node:sqlite returns untyped rows.
      return native.prepare(sql).all() as T[];
    },
    close: () => native.close(),
  };
  return guardSqlite(native, inner, forceLexical);
}

for (const forceLexical of [false, true]) {
  test(`guardSqlite (${forceLexical ? "lexical fallback" : "native authorizer"}) denies ATTACH/DETACH/load_extension`, () => {
    const db = opened(forceLexical);
    for (const sql of DENIED) {
      assert.throws(() => db.exec(sql), /not authorized/i, sql);
      assert.throws(() => db.all(sql), /not authorized/i, sql);
    }
    db.exec("CREATE TABLE t (v TEXT)");
    db.run("INSERT INTO t (v) VALUES ('attach')");
    assert.deepEqual(db.all<{ v: string }>("SELECT v FROM t").map((r) => r.v), ["attach"]);
    db.close();
  });
}

test("node host openSqlite installs the guard on every handle", async () => {
  const dir = await mkdtemp(join(tmpdir(), "urban-guard-"));
  try {
    const db = createNodeHost({ cwd: dir, log: () => {} }).openSqlite(join(dir, "a.db"));
    assert.throws(() => db.exec(`ATTACH DATABASE '${join(dir, "b.db")}' AS b`), /not authorized/i);
    db.close();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("openSqliteSource refuses a path that escapes the project root through a symlink", async () => {
  const base = await mkdtemp(join(tmpdir(), "urban-confine-"));
  try {
    const root = join(base, "project");
    const outside = join(base, "outside");
    await mkdir(root);
    await mkdir(outside);
    await symlink(outside, join(root, "data"), "dir");
    await symlink(join(outside, "x.db"), join(root, "link.db"), "file");
    const host = createNodeHost({ cwd: root, log: () => {} });
    await assert.rejects(openSqliteSource(host, root, "file:data/app.db"), /outside the project root/);
    await assert.rejects(openSqliteSource(host, root, "file:data/sub/app.db"), /outside the project root/);
    await assert.rejects(openSqliteSource(host, root, "file:link.db"), /outside the project root/);
    await assert.rejects(openSqliteSource(host, root, "file:/etc/app.db"), /not absolute/);
    // A normal in-root path still opens.
    const db = await openSqliteSource(host, root, "file:./app.db");
    db.close();
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});
