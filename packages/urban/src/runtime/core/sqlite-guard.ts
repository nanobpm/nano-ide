// sqlite-guard — the single connection-level SQLite policy every host adapter installs on the
// handles it opens (`HostContext.openSqlite`), so an app's SQL (or a DB-manager query through
// `urban data --serve`) can never reach outside its own database file:
//
// - `ATTACH` / `DETACH` statements are denied — ATTACH would open (and create) an arbitrary file on
//   the host, sidestepping the datasource path confinement in `modules/datasource.ts`.
// - `VACUUM INTO` is allowed only into the confined datasource directory; plain `VACUUM` is allowed.
// - `load_extension(...)` is denied — loading a native shared library is arbitrary code execution.
//
// Primary mechanism is SQLite's authorizer (`DatabaseSync#setAuthorizer`, Node >= 24.10 / recent
// Deno), plus a token-based statement check on every runtime (so both runtimes enforce the same
// policy and identifiers like `attach_x` stay valid). Parity with the hardened console data SDK in nano-bpm.

import type { SqliteDb } from "./host.ts";
import { isWithin, parentDir, resolveAppPath } from "./modules/datasource.ts";

// SQLite C API constants (stable ABI: sqlite3.h). Hardcoded so this runtime-agnostic module never
// imports `node:sqlite`; `sqlite-guard.test.ts` pins them against `node:sqlite`'s `constants`.
export const SQLITE_OK = 0;
export const SQLITE_DENY = 1;
export const SQLITE_ATTACH = 24;
export const SQLITE_DETACH = 25;
export const SQLITE_FUNCTION = 31;

/** A lexical path normaliser: resolve `p` against `cwd` (as SQLite does for a relative
 * `VACUUM INTO` target) and collapse `.`/`..` segments. Symlinks are NOT followed — the guard is
 * synchronous; the datasource path itself is symlink-confined at open time. */
export function normalizeSqlitePath(cwd: string, p: string): string {
  const abs = resolveAppPath(cwd, p);
  const sep = abs.includes("\\") && !abs.startsWith("/") ? "\\" : "/";
  const m = /^(?:[A-Za-z]:[/\\]|\\\\|[/\\])/.exec(abs);
  const prefix = m ? m[0].replace(/[/\\]/g, sep) : "";
  const out: string[] = [];
  for (const seg of abs.slice(prefix.length).split(/[/\\]+/)) {
    if (seg === "" || seg === ".") continue;
    if (seg === "..") out.pop();
    else out.push(seg);
  }
  return prefix + out.join(sep);
}

/** Where a guarded handle may write: the confined datasource directory, plus the cwd SQLite
 * resolves relative paths against. Absent (e.g. `:memory:`) means no file target is allowed. */
export interface SqliteConfinement {
  /** Canonical directory of the datasource file; `VACUUM INTO` may only target paths inside it. */
  dir: string;
  /** The process cwd SQLite resolves a relative filename against. */
  cwd: string;
}

/** True when `target` (a `VACUUM INTO` filename) resolves inside the confined directory. URI
 * filenames (`file:…`) are refused outright: their query parameters can redirect the open. */
function isAllowedVacuumTarget(target: string, conf: SqliteConfinement | undefined): boolean {
  if (!conf || conf.dir === "" || target === "" || /^file:/i.test(target)) return false;
  const dir = normalizeSqlitePath(conf.cwd, conf.dir);
  const abs = normalizeSqlitePath(conf.cwd, target);
  return abs !== dir && isWithin(dir, abs);
}

/** The confinement for a handle opened on `dbPath` (absolute) in a process whose cwd is `cwd`. */
export function confinementFor(dbPath: string, cwd: string): SqliteConfinement | undefined {
  const dir = parentDir(dbPath);
  return dir === "" ? undefined : { dir, cwd };
}

/** Build the authorizer callback: deny DETACH and calls to `load_extension`; allow SQLITE_ATTACH
 * only for (a) the anonymous temp database plain `VACUUM` attaches internally (empty filename —
 * no host file is reached) and (b) a `VACUUM INTO` target inside the confined directory. A
 * user-written `ATTACH` statement is additionally refused at statement level by
 * {@link isDeniedSql}, which `guardSqlite` runs on every runtime. For SQLITE_FUNCTION, SQLite
 * passes the function name as the SECOND argument. */
export function makeSqliteAuthorizer(conf?: SqliteConfinement) {
  return (action: number, arg1: string | null, arg2: string | null): number => {
    if (action === SQLITE_ATTACH) {
      return arg1 === "" || (arg1 != null && isAllowedVacuumTarget(arg1, conf)) ? SQLITE_OK : SQLITE_DENY;
    }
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
function isDeniedStatement(stmt: SqlToken[], conf: SqliteConfinement | undefined): boolean {
  let k = 0;
  if (isWord(stmt[k], "explain")) {
    k += 1;
    if (isWord(stmt[k], "query") && isWord(stmt[k + 1], "plan")) k += 2;
  }
  if (isWord(stmt[k], "attach") || isWord(stmt[k], "detach")) return true;
  if (isWord(stmt[k], "vacuum")) {
    const into = stmt.findIndex((t, idx) => idx > k && isWord(t, "into"));
    if (into === -1) return false; // plain `VACUUM [schema]`
    // Only a single string-literal target can be checked; any expression/parameter is refused.
    const rest = stmt.slice(into + 1);
    return !(rest.length === 1 && rest[0].kind === "string" && isAllowedVacuumTarget(rest[0].text, conf));
  }
  return false;
}

/** Token-based policy check: true when `sql` contains a statement that attaches/detaches a
 * database, a `VACUUM … INTO` whose target is not a literal path inside the confined directory, or
 * a CALL of `load_extension` (bare or quoted-identifier name followed by `(`). Identifiers and
 * string literals merely CONTAINING these words (`attach_x`, `'attach'`) are allowed. */
export function isDeniedSql(sql: string, conf?: SqliteConfinement): boolean {
  const toks = tokenizeSql(sql);
  for (let i = 0; i + 1 < toks.length; i += 1) {
    const t = toks[i];
    if (
      (t.kind === "word" || t.kind === "ident") &&
      DENIED_FUNCTIONS.has(t.text.toLowerCase()) &&
      toks[i + 1].kind === "punct" &&
      toks[i + 1].text === "("
    ) {
      return true;
    }
  }
  let stmt: SqlToken[] = [];
  for (const t of [...toks, { kind: "punct" as const, text: ";" }]) {
    if (t.kind === "punct" && t.text === ";") {
      if (isDeniedStatement(stmt, conf)) return true;
      stmt = [];
    } else {
      stmt.push(t);
    }
  }
  return false;
}

/** Options for {@link guardSqlite}. */
export interface GuardOptions {
  /** Confinement for `VACUUM INTO`; omitted → every `VACUUM INTO` is denied. */
  confinement?: SqliteConfinement;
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
  const conf = opts.confinement;
  // Feature-detect (the `@types/node` floor predates `setAuthorizer`, so this is typed structurally).
  if (!opts.forceLexical && "setAuthorizer" in native && typeof native.setAuthorizer === "function") {
    native.setAuthorizer(makeSqliteAuthorizer(conf));
  }
  // The statement-level check runs on EVERY runtime, so both paths enforce one policy: the native
  // authorizer cannot tell a user ATTACH from the temp ATTACH plain VACUUM performs internally.
  const check = (sql: string): void => {
    if (isDeniedSql(sql, conf)) {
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
