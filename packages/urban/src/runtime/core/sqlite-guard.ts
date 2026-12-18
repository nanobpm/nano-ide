// sqlite-guard — the single connection-level SQLite policy every host adapter installs on the
// handles it opens (`HostContext.openSqlite`), so an app's SQL (or a DB-manager query through
// `urban data --serve`) can never reach outside its own database file:
//
// - `ATTACH` / `DETACH` are denied — ATTACH would open (and create) an arbitrary file on the host,
//   sidestepping the datasource path confinement in `modules/datasource.ts`.
// - `load_extension(...)` is denied — loading a native shared library is arbitrary code execution.
//
// Primary mechanism is SQLite's authorizer (`DatabaseSync#setAuthorizer`, Node >= 24.10 / recent
// Deno). Where a runtime lacks it, a literal/comment-aware lexical check rejects the same
// statements before they are prepared. Parity with the hardened console data SDK in nano-bpm.

import type { SqliteDb } from "./host.ts";

// SQLite C API constants (stable ABI: sqlite3.h). Hardcoded so this runtime-agnostic module never
// imports `node:sqlite`; `sqlite-guard.test.ts` pins them against `node:sqlite`'s `constants`.
export const SQLITE_OK = 0;
export const SQLITE_DENY = 1;
export const SQLITE_ATTACH = 24;
export const SQLITE_DETACH = 25;
export const SQLITE_FUNCTION = 31;

/** The authorizer callback: deny ATTACH, DETACH and calls to `load_extension`; allow the rest.
 * For SQLITE_FUNCTION, SQLite passes the function name as the SECOND argument. */
export function sqliteAuthorizer(
  action: number,
  _arg1: string | null,
  arg2: string | null,
): number {
  if (action === SQLITE_ATTACH || action === SQLITE_DETACH) return SQLITE_DENY;
  if (action === SQLITE_FUNCTION && arg2 != null && DENIED_FUNCTIONS.has(arg2.toLowerCase())) {
    return SQLITE_DENY;
  }
  return SQLITE_OK;
}

/** Function names the policy denies (matched case-insensitively, quoted or not). */
const DENIED_FUNCTIONS: ReadonlySet<string> = new Set(["load_extension"]);

/** Strip string literals, quoted identifiers and comments from `sql`, replacing each with a space,
 * so the lexical check only sees SQL keywords/identifiers the parser would act on. */
export function stripSqlLiteralsAndComments(sql: string): string {
  let out = "";
  let i = 0;
  const n = sql.length;
  while (i < n) {
    const c = sql[i];
    if (c === "-" && sql[i + 1] === "-") {
      const nl = sql.indexOf("\n", i + 2);
      i = nl === -1 ? n : nl + 1;
      out += " ";
    } else if (c === "/" && sql[i + 1] === "*") {
      const end = sql.indexOf("*/", i + 2);
      i = end === -1 ? n : end + 2;
      out += " ";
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
      // A quoted IDENTIFIER (`"x"`, `` `x` ``, `[x]`) naming a denied function is kept unquoted, so
      // `SELECT "load_extension"('x')` — which SQLite executes as a call — is still seen as one.
      // Everything else quoted (string literals, other identifiers) is opaque to the check.
      out += c !== "'" && DENIED_FUNCTIONS.has(body.toLowerCase()) ? ` ${body} ` : " ";
    } else {
      out += c;
      i += 1;
    }
  }
  return out;
}

/** A statement (after an optional `EXPLAIN [QUERY PLAN]` prefix) that attaches/detaches a database,
 * or `VACUUM … INTO` (which SQLite implements via SQLITE_ATTACH and which writes a new file). Only
 * STATEMENT position counts, so `attach`/`detach` as column or table names stay valid. */
const DENIED_STATEMENT = /^(?:explain\s+(?:query\s+plan\s+)?)?(?:(?:attach|detach)\b|vacuum\b[\s\S]*\binto\b)/i;
/** A CALL of `load_extension` (an identifier of that name is not a call). */
const DENIED_CALL = /\bload_extension\s*\(/i;

/** Lexical fallback: true when `sql` (outside literals and comments) attaches/detaches a database,
 * runs `VACUUM … INTO`, or calls `load_extension(...)`. */
export function isDeniedSql(sql: string): boolean {
  const stripped = stripSqlLiteralsAndComments(sql);
  if (DENIED_CALL.test(stripped)) return true;
  return stripped.split(";").some((stmt) => DENIED_STATEMENT.test(stmt.trim()));
}

/**
 * Install the policy on a freshly opened native handle and return the wrapped `SqliteDb`. When
 * the native authorizer is available it is installed (and is authoritative); otherwise every
 * `exec`/`run`/`all` is screened by {@link isDeniedSql}. `forceLexical` exists for tests of the
 * fallback path on runtimes that do have the authorizer.
 */
export function guardSqlite(native: object, inner: SqliteDb, forceLexical = false): SqliteDb {
  // Feature-detect (the `@types/node` floor predates `setAuthorizer`, so this is typed structurally).
  if (!forceLexical && "setAuthorizer" in native && typeof native.setAuthorizer === "function") {
    native.setAuthorizer(sqliteAuthorizer);
    return inner;
  }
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
