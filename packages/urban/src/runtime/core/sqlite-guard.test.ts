import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as nodeSqlite from "node:sqlite";
import {
  guardSqlite,
  isDeniedSql,
  makeSqliteAuthorizer,
  SQLITE_ATTACH,
  SQLITE_DENY,
  SQLITE_DETACH,
  SQLITE_FUNCTION,
  SQLITE_OK,
} from "./sqlite-guard.ts";
import { createNodeHost } from "../adapters/node.ts";
import { openSqliteSource } from "./modules/datasource.ts";
import type { SqliteDb } from "./host.ts";

// Read through the namespace: older Node releases have no `constants` export (a named import would
// stop this whole file loading) or lack the authorizer codes; only the parity check needs them.
const native: Record<string, unknown> = { ...("constants" in nodeSqlite ? nodeSqlite.constants : {}) };
test("hardcoded SQLite action codes match node:sqlite constants", { skip: native.SQLITE_ATTACH === undefined }, () => {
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
    "EXPLAIN ATTACH 'x' AS y",
    "VACUUM INTO '/outside/copy.db'",
    "vacuum main into '/outside/copy.db'",
    "SELECT 1; VACUUM INTO 'x.db'",
    `SELECT "load_extension"('evil')`,
    "SELECT `load_extension`('evil')",
    "SELECT [load_extension]('evil')",
    `SELECT "LOAD_EXTENSION" ('evil')`,
    "SELECT load_extension/* c */('evil')",
    // Real calls in positions next to the table-name contexts stay denied.
    "SELECT a, load_extension('evil') AS y FROM t",
    "WITH x AS (SELECT load_extension('evil')) SELECT * FROM x",
    "SELECT * FROM t JOIN u ON load_extension('evil')",
    "CREATE INDEX i ON t(id) WHERE load_extension('evil')",
    "UPDATE t SET a = load_extension('evil')",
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
    "CREATE TABLE events (attach TEXT, detach INTEGER)",
    "SELECT attach, detach FROM events",
    "INSERT INTO events (attach, detach) VALUES ('a', 1)",
    "SELECT load_extension FROM t",
    `SELECT "load_extension" FROM t`,
    "SELECT 'load_extension'",
    `SELECT "load_extension(" FROM t`,
    "VACUUM",
    "VACUUM main",
    "SELECT * FROM attach_x",
    "CREATE TABLE attach_x (detach_y TEXT, load_extension_z INT)",
    "ALTER TABLE attach_x RENAME TO detach_x",
    "ALTER TABLE t ADD COLUMN attach_col TEXT",
    "SELECT 'x; ATTACH y' AS s",
    // A TABLE named load_extension (table-name position before `(`) is not a function call.
    "CREATE TABLE load_extension (id INTEGER)",
    "CREATE TABLE IF NOT EXISTS load_extension (id INTEGER)",
    'INSERT INTO "load_extension" (id) VALUES (1)',
    "INSERT INTO main.load_extension(id) VALUES (1)",
    "REPLACE INTO load_extension(id) VALUES (1)",
    "CREATE TABLE r (x INT REFERENCES load_extension(id))",
    "CREATE VIEW load_extension(a) AS SELECT 1",
    // CTE heads (WITH / `,` / RECURSIVE), index targets and FROM/JOIN/UPDATE table names.
    "WITH load_extension(a) AS (SELECT 1) SELECT a FROM load_extension",
    "WITH x AS (SELECT 1), load_extension(a) AS (SELECT 2) SELECT * FROM x",
    "WITH RECURSIVE load_extension(n) AS (SELECT 1) SELECT n FROM load_extension",
    "WITH x(a) AS MATERIALIZED (SELECT 1), load_extension(b) AS NOT MATERIALIZED (SELECT 2) SELECT 1",
    "CREATE INDEX i ON load_extension(id)",
    "CREATE UNIQUE INDEX IF NOT EXISTS i ON load_extension (id)",
    "UPDATE load_extension SET id = 2",
    "SELECT * FROM t JOIN load_extension USING (id)",
    "CREATE TABLE foo (a INT, b TEXT)",
    "WITH x AS (SELECT 1) SELECT * FROM x",
    "INSERT INTO t(a, b) VALUES (1, 2)",
    "CREATE TABLE r2 (x INT REFERENCES t(id))",
  ]) {
    assert.equal(isDeniedSql(sql), false, sql);
  }
});

const DENIED = [
  "ATTACH DATABASE ':memory:' AS other",
  "DETACH DATABASE main",
  "SELECT load_extension('nope')",
  `SELECT "load_extension"('nope')`,
  "SELECT [load_extension]('nope')",
  "VACUUM INTO 'copy.db'",
];

function opened(forceLexical: boolean): SqliteDb {
  const native = new nodeSqlite.DatabaseSync(":memory:");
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
  return guardSqlite(native, inner, { forceLexical });
}

for (const forceLexical of [false, true]) {
  test(`guardSqlite (${forceLexical ? "lexical fallback" : "native authorizer"}) denies ATTACH/DETACH/load_extension`, () => {
    const db = opened(forceLexical);
    for (const sql of DENIED) {
      assert.throws(() => db.exec(sql), /not authorized|authorization denied/i, sql);
      assert.throws(() => db.all(sql), /not authorized|authorization denied/i, sql);
    }
    db.exec("CREATE TABLE t (v TEXT)");
    db.exec("CREATE TABLE events (attach TEXT, detach INTEGER)");
    assert.deepEqual(db.all("SELECT attach, detach FROM events"), []);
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
    // `..` after a symlinked dir steps up from the link's TARGET, not lexically.
    await mkdir(join(outside, "nested"));
    await symlink(join(outside, "nested"), join(root, "dir"), "dir");
    await symlink("dir/../escaped.db", join(root, "dotdot.db"), "file");
    await assert.rejects(openSqliteSource(host, root, "file:dotdot.db"), /outside the project root/);
    // On POSIX a backslash is a filename character: `project\\x` is a sibling, not a child.
    if (process.platform !== "win32") {
      const sibling = `${root}\\outside`;
      await mkdir(sibling);
      await symlink(join(sibling, "x.db"), join(root, "bs.db"), "file");
      await assert.rejects(openSqliteSource(host, root, "file:bs.db"), /outside the project root/);
    }
    // A normal in-root path still opens.
    const db = await openSqliteSource(host, root, "file:./app.db");
    db.close();
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});

test("isDeniedSql denies every VACUUM INTO (containment cannot be proved synchronously)", () => {
  for (const sql of [
    "VACUUM INTO '/srv/app/data/copy.db'",
    "VACUUM main INTO 'data/copy.db'",
    "vacuum into './data/sub/../c.db'",
    // POSIX: a backslash is a filename character, not a separator, so this names a sibling file.
    "VACUUM INTO '/srv/app/data\\copy.db'",
    "VACUUM INTO '/etc/copy.db'",
    "VACUUM INTO 'file:data/x.db'",
    "VACUUM INTO ?",
    "VACUUM INTO '/srv/app/data/' || 'x.db'",
  ]) {
    assert.equal(isDeniedSql(sql), true, sql);
  }
  assert.equal(isDeniedSql("VACUUM"), false);
  assert.equal(isDeniedSql("VACUUM main"), false);
});

test("native authorizer allows only the internal temp ATTACH of plain VACUUM", () => {
  const auth = makeSqliteAuthorizer();
  assert.equal(auth(SQLITE_ATTACH, "", null), SQLITE_OK);
  assert.equal(auth(SQLITE_ATTACH, "/srv/app/data/c.db", null), SQLITE_DENY);
  assert.equal(auth(SQLITE_ATTACH, "/srv/app/data\\c.db", null), SQLITE_DENY);
  assert.equal(auth(SQLITE_ATTACH, "/etc/c.db", null), SQLITE_DENY);
  assert.equal(auth(SQLITE_ATTACH, null, null), SQLITE_DENY);
  assert.equal(auth(SQLITE_DETACH, "x", null), SQLITE_DENY);
  assert.equal(auth(SQLITE_FUNCTION, null, "LOAD_EXTENSION"), SQLITE_DENY);
});

for (const forceLexical of [false, true]) {
  test(`guard (${forceLexical ? "lexical only" : "native + lexical"}) allows ordinary table ops and VACUUM, denies VACUUM INTO`, async () => {
    const dir = await mkdtemp(join(tmpdir(), "urban-vac-"));
    const outside = await mkdtemp(join(tmpdir(), "urban-vac-out-"));
    try {
      const native = new nodeSqlite.DatabaseSync(join(dir, "a.db"));
      const inner: SqliteDb = {
        exec: (sql) => native.exec(sql),
        run: () => ({ changes: 0, lastInsertRowid: 0 }),
        all: () => [],
        close: () => native.close(),
      };
      // A symlink inside the datasource dir pointing outside it: a lexical path check would pass it.
      await symlink(outside, join(dir, "export"));
      const db = guardSqlite(native, inner, { forceLexical });
      db.exec("CREATE TABLE attach_x (detach_y TEXT)");
      db.exec("INSERT INTO attach_x VALUES ('attach')");
      db.exec("ALTER TABLE attach_x RENAME TO detach_x");
      db.exec("ALTER TABLE detach_x ADD COLUMN load_extension_z INT");
      db.exec("VACUUM");
      db.exec("CREATE TABLE load_extension (id INTEGER)");
      db.exec('INSERT INTO "load_extension" (id) VALUES (1)');
      for (const sql of [
        `VACUUM INTO '${join(dir, "copy.db")}'`,
        `VACUUM INTO '${join(dir, "export", "copy.db")}'`,
        `VACUUM INTO '${dir}\\copy.db'`,
        `VACUUM INTO '${join(outside, "copy.db")}'`,
        `ATTACH DATABASE '${join(dir, "b.db")}' AS b`,
        "ATTACH '' AS t",
        "DETACH DATABASE main",
        "SELECT load_extension('nope')",
        `SELECT "load_extension"('nope')`,
        "SELECT [load_extension] ('nope')",
      ]) {
        assert.throws(() => db.exec(sql), /not authorized/i, sql);
      }
      db.close();
    } finally {
      await rm(dir, { recursive: true, force: true });
      await rm(outside, { recursive: true, force: true });
    }
  });
}

test("isDeniedSql screens large statements in linear time (no per-token context rescans)", () => {
  const rows = Array.from({ length: 50_000 }, (_, n) => `(${n}, 'v${n}')`).join(", ");
  const sql = `INSERT INTO t(a, b) VALUES ${rows}`;
  const start = performance.now();
  assert.equal(isDeniedSql(sql), false);
  assert.ok(performance.now() - start < 2_000, "screening a 50k-row INSERT must not be quadratic");
  assert.equal(isDeniedSql(`${sql}; SELECT load_extension('x')`), true);
});
