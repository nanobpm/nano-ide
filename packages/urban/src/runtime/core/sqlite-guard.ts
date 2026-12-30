// sqlite-guard — the single connection-level SQLite policy every host adapter installs on the
// handles it opens (`HostContext.openSqlite`), so an app's SQL (or a DB-manager query through
// `urban data --serve`) can never reach outside its own database file:
//
// - `ATTACH` / `DETACH` statements are denied — ATTACH would open (and create) an arbitrary file on
//   the host, sidestepping the datasource path confinement in `modules/datasource.ts`.
// - `VACUUM INTO` is denied: it writes a new host file, and containment of its target cannot be
//   proved synchronously (symlinks, platform filename semantics). Plain `VACUUM` is allowed.
// - `load_extension(...)` is denied — loading a native shared library is arbitrary code execution.
//
// Primary mechanism is SQLite's authorizer (`DatabaseSync#setAuthorizer`, Node >= 24.10 / recent
// Deno), plus a token-based statement check on every runtime (so both runtimes enforce the same
// policy and identifiers like `attach_x` stay valid). Parity with the hardened console data SDK in nano-bpm.

import type { SqliteDb } from "./host.ts";

// SQLite C API constants (stable ABI: sqlite3.h). Hardcoded so this runtime-agnostic module never
// imports `node:sqlite`; `sqlite-guard.test.ts` pins them against `node:sqlite`'s `constants`.
export const SQLITE_OK = 0;
export const SQLITE_DENY = 1;
export const SQLITE_ATTACH = 24;
export const SQLITE_DETACH = 25;
export const SQLITE_FUNCTION = 31;

/** Build the authorizer callback: deny DETACH and calls to `load_extension`; allow SQLITE_ATTACH
 * only for the anonymous temp database plain `VACUUM` attaches internally (empty filename — no host
 * file is reached). Every file ATTACH, including the one `VACUUM INTO` performs, is denied. A
 * user-written `ATTACH ''` is additionally refused at statement level by {@link isDeniedSql},
 * which `guardSqlite` runs on every runtime. For SQLITE_FUNCTION, SQLite passes the function name
 * as the SECOND argument. */
export function makeSqliteAuthorizer() {
  return (action: number, arg1: string | null, arg2: string | null): number => {
    if (action === SQLITE_ATTACH) return arg1 === "" ? SQLITE_OK : SQLITE_DENY;
    if (action === SQLITE_DETACH) return SQLITE_DENY;
    if (action === SQLITE_FUNCTION && arg2 != null && DENIED_FUNCTIONS.has(arg2.toLowerCase())) {
      return SQLITE_DENY;
    }
    return SQLITE_OK;
  };
}

/** Function names the policy denies (matched case-insensitively, quoted or not). */
const DENIED_FUNCTIONS: ReadonlySet<string> = new Set(["load_extension"]);

/** One lexical SQL token. `word` = bare keyword/identifier, `ident` = quoted identifier
 * (`"x"`, `` `x` ``, `[x]`), `string` = `'…'` literal, `punct` = any other non-space character. */
export interface SqlToken {
  kind: "word" | "ident" | "string" | "punct";
  text: string;
}

/** Tokenise `sql`, dropping whitespace and comments and unescaping quoted bodies. */
export function tokenizeSql(sql: string): SqlToken[] {
  const toks: SqlToken[] = [];
  let i = 0;
  const n = sql.length;
  while (i < n) {
    const c = sql[i];
    if (/\s/.test(c)) {
      i += 1;
    } else if (c === "-" && sql[i + 1] === "-") {
      const nl = sql.indexOf("\n", i + 2);
      i = nl === -1 ? n : nl + 1;
    } else if (c === "/" && sql[i + 1] === "*") {
      const end = sql.indexOf("*/", i + 2);
      i = end === -1 ? n : end + 2;
    } else if (c === "'" || c === '"' || c === "`" || c === "[") {
      const close = c === "[" ? "]" : c;
      i += 1;
      let body = "";
      while (i < n) {
        if (sql[i] === close) {
          // A doubled quote is an escaped quote inside the literal (not for `[...]`).
          if (close !== "]" && sql[i + 1] === close) {
            body += close;
            i += 2;
            continue;
          }
          i += 1;
          break;
        }
        body += sql[i];
        i += 1;
      }
      toks.push({ kind: c === "'" ? "string" : "ident", text: body });
    } else if (/[A-Za-z0-9_$\u0080-\uffff]/.test(c)) {
      let j = i + 1;
      while (j < n && /[A-Za-z0-9_$\u0080-\uffff]/.test(sql[j])) j += 1;
      toks.push({ kind: "word", text: sql.slice(i, j) });
      i = j;
    } else {
      toks.push({ kind: "punct", text: c });
      i += 1;
    }
  }
  return toks;
}

const isWord = (t: SqlToken | undefined, w: string): boolean =>
  t?.kind === "word" && t.text.toLowerCase() === w;

/** Statement-level check of one `;`-free token run. */
function isDeniedStatement(stmt: SqlToken[]): boolean {
  let k = 0;
  if (isWord(stmt[k], "explain")) {
    k += 1;
    if (isWord(stmt[k], "query") && isWord(stmt[k + 1], "plan")) k += 2;
  }
  if (isWord(stmt[k], "attach") || isWord(stmt[k], "detach")) return true;
  // `VACUUM [schema] INTO …` is denied; plain `VACUUM [schema]` is allowed.
  if (isWord(stmt[k], "vacuum")) return stmt.some((t, idx) => idx > k && isWord(t, "into"));
  return false;
}

/** Keywords after which a name followed by `(` is a TABLE/VIEW name (`INSERT INTO t(cols)`,
 * `CREATE TABLE t (…)`, `REFERENCES t(id)`), never a function call. A `.` qualifier likewise marks
 * a schema-qualified table: SQLite has no schema-qualified function calls. */
const TABLE_NAME_CONTEXT: ReadonlySet<string> = new Set([
  "into",
  "table",
  "exists",
  "references",
  "view",
  "from",
  "join",
  "update",
  "with",
  "recursive",
]);

/** True when the `(` at `open` closes into `) AS (` / `) AS [NOT] MATERIALIZED (` — a CTE head
 * `name(cols) AS (…)`, never a call (an expression alias is never followed by `(`). */
function isCteHead(toks: SqlToken[], open: number): boolean {
  let depth = 0;
  for (let j = open; j < toks.length; j += 1) {
    const t = toks[j];
    if (t.kind !== "punct") continue;
    if (t.text === "(") depth += 1;
    else if (t.text === ")") {
      depth -= 1;
      if (depth === 0) {
        if (!isWord(toks[j + 1], "as")) return false;
        let k = j + 2;
        if (isWord(toks[k], "not")) k += 1;
        if (isWord(toks[k], "materialized")) k += 1;
        return toks[k]?.kind === "punct" && toks[k].text === "(";
      }
    } else if (t.text === ";") return false;
  }
  return false;
}

/** True when `ON` at index `on` is the `CREATE [UNIQUE] INDEX … ON table(cols)` target (not a
 * JOIN … ON expression, where a call is real). */
function isIndexOn(toks: SqlToken[], on: number): boolean {
  for (let j = on - 1; j >= 0; j -= 1) {
    const t = toks[j];
    if (t.kind === "punct" && t.text === ";") return false;
    if (isWord(t, "index")) return true;
  }
  return false;
}

/** Token-based policy check: true when `sql` contains a statement that attaches/detaches a
 * database, a `VACUUM … INTO` (any target), or
 * a CALL of `load_extension` (bare or quoted-identifier name followed by `(`). Identifiers and
 * string literals merely CONTAINING these words (`attach_x`, `'attach'`) are allowed. */
export function isDeniedSql(sql: string): boolean {
  const toks = tokenizeSql(sql);
  for (let i = 0; i + 1 < toks.length; i += 1) {
    const t = toks[i];
    // Cheap candidate test first: only a denied name followed by `(` pays for the (linear)
    // context scans below, so screening stays linear for ordinary large statements.
    if (
      !(t.kind === "word" || t.kind === "ident") ||
      !DENIED_FUNCTIONS.has(t.text.toLowerCase()) ||
      toks[i + 1].kind !== "punct" ||
      toks[i + 1].text !== "("
    ) {
      continue;
    }
    const prev = toks[i - 1];
    const tableName =
      prev !== undefined &&
      ((prev.kind === "punct" && prev.text === ".") ||
        (prev.kind === "word" && TABLE_NAME_CONTEXT.has(prev.text.toLowerCase())) ||
        (isWord(prev, "on") && isIndexOn(toks, i - 1)) ||
        isCteHead(toks, i + 1));
    if (!tableName) return true;
  }
  let stmt: SqlToken[] = [];
  for (const t of [...toks, { kind: "punct" as const, text: ";" }]) {
    if (t.kind === "punct" && t.text === ";") {
      if (isDeniedStatement(stmt)) return true;
      stmt = [];
    } else {
      stmt.push(t);
    }
  }
  return false;
}

/** Options for {@link guardSqlite}. */
export interface GuardOptions {
  /** Skip the native authorizer (tests of the lexical-only path on runtimes that have it). */
  forceLexical?: boolean;
}

/**
 * Install the policy on a freshly opened native handle and return the wrapped `SqliteDb`. When
 * the native authorizer is available it is installed (it sees the real ATTACH filename and every
 * function call, however spelled); in addition every `exec`/`run`/`all` is screened by
 * {@link isDeniedSql} on every runtime. `forceLexical` exists for tests of the lexical-only path.
 */
export function guardSqlite(native: object, inner: SqliteDb, opts: GuardOptions = {}): SqliteDb {
  // Feature-detect (the `@types/node` floor predates `setAuthorizer`, so this is typed structurally).
  if (!opts.forceLexical && "setAuthorizer" in native && typeof native.setAuthorizer === "function") {
    native.setAuthorizer(makeSqliteAuthorizer());
  }
  // The statement-level check runs on EVERY runtime, so both paths enforce one policy: the native
  // authorizer cannot tell a user ATTACH from the temp ATTACH plain VACUUM performs internally.
  const check = (sql: string): void => {
    if (isDeniedSql(sql)) {
      throw new Error("not authorized: ATTACH, DETACH, VACUUM INTO and load_extension are denied on datasource connections");
    }
  };
  return {
    exec: (sql) => {
      check(sql);
      inner.exec(sql);
    },
    run: (sql, params) => {
      check(sql);
      return inner.run(sql, params);
    },
    all: <T>(sql: string, params?: unknown[]) => {
      check(sql);
      return inner.all<T>(sql, params);
    },
    close: () => inner.close(),
  };
}
