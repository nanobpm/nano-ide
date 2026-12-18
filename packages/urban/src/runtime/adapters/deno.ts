// Deno adapter — implements HostContext against the `Deno` global (plus `node:*` compat
// modules Deno supports). This and node.ts are the only files that touch a concrete runtime.
// A minimal ambient `Deno` declaration lets this compile under Node's tsc; at runtime the
// adapter is only ever selected when the real `Deno` global is present (see detect.ts).

import { isAbsolute, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { existsSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { AsyncLocalStorage } from "node:async_hooks";
import type {
  AsyncStore,
  HostContext,
  HttpHandler,
  HttpRequest,
  HttpServer,
  SqliteDb,
} from "../core/host.ts";
import { resolveModulePath } from "../core/module-path.ts";
import { confinementFor, guardSqlite } from "../core/sqlite-guard.ts";
import { canonicalPath } from "./canonical-path.ts";
import { LOOPBACK_HOST } from "../core/manifest.ts";
import { formatLogRecord, levelEnabled, parseLogLevel } from "../core/logger.ts";
import { scopedRequestSignal } from "./request-signal.ts";

type SqliteParam = string | number | bigint | Uint8Array | null;

function sqliteParams(params: unknown[]): SqliteParam[] {
  return params.map((param) => {
    if (
      param === null ||
      typeof param === "string" ||
      typeof param === "number" ||
      typeof param === "bigint" ||
      param instanceof Uint8Array
    ) {
      return param;
    }
    if (typeof param === "boolean") return param ? 1 : 0;
    throw new TypeError(`unsupported SQLite parameter type: ${typeof param}`);
  });
}

interface DenoHttpServer {
  finished: Promise<void>;
  shutdown(): Promise<void>;
}
interface DenoFsWatcher extends AsyncIterable<{ kind: string; paths: string[] }> {
  close(): void;
}
interface DenoFsFile {
  stat(): Promise<{ isFile: boolean }>;
  close(): void;
}
interface DenoGlobal {
  env: { get(name: string): string | undefined };
  cwd(): string;
  readTextFile(path: string): Promise<string>;
  readDir(path: string): AsyncIterable<{ name: string; isFile: boolean; isDirectory: boolean }>;
  stat(path: string): Promise<{ isFile: boolean }>;
  open(path: string, options?: { read?: boolean }): Promise<DenoFsFile>;
  watchFs(paths: string | string[], options?: { recursive?: boolean }): DenoFsWatcher;
  serve(
    opts: { port: number; hostname?: string; onListen?: (a: { port: number }) => void },
    handler: (req: Request) => Response | Promise<Response>,
  ): DenoHttpServer;
}
declare const Deno: DenoGlobal;

export interface DenoHostOptions {
  cwd?: string;
  log?: HostContext["log"];
  /** See NodeHostOptions.importNonce — appended as `?v=<nonce>` to dynamic imports. */
  importNonce?: string;
}

/** Read `URBAN_LOG_LEVEL` without requiring `--allow-env`. `Deno.env.get` throws when env access is
 *  not granted, but an app that only logs shouldn't be forced to open env permission just to emit a
 *  line — so treat a permission (or any) error as an unset value and let logging fall back to the
 *  default `info` level. Logging must stay safe by default. */
function readLogLevelEnv(): string | undefined {
  try {
    return Deno.env.get("URBAN_LOG_LEVEL");
  } catch {
    return undefined;
  }
}

export function createDenoHost(opts: DenoHostOptions = {}): HostContext {
  const cwd = opts.cwd ?? Deno.cwd();
  const abs = (p: string) => (isAbsolute(p) ? p : resolve(cwd, p));
  const log: HostContext["log"] =
    opts.log ??
    ((level, msg, fields) => {
      if (!levelEnabled(level, parseLogLevel(readLogLevelEnv()))) return;
      // console.* appends the newline; NDJSON stays one object per line. warn/error → stderr.
      const line = formatLogRecord(level, msg, fields, Date.now());
      (level === "warn" || level === "error" ? console.error : console.log)(line);
    });

  return {
    runtime: "deno",
    env: (name) => Deno.env.get(name),
    readTextFile: (p) => Deno.readTextFile(abs(p)),
    async listDir(dir) {
      try {
        const names: string[] = [];
        for await (const e of Deno.readDir(abs(dir))) {
          if (e.isFile) names.push(e.name);
        }
        return names;
      } catch {
        return [];
      }
    },
    async listSubdirs(dir) {
      try {
        const names: string[] = [];
        for await (const e of Deno.readDir(abs(dir))) {
          if (e.isDirectory) names.push(e.name);
        }
        return names;
      } catch {
        return [];
      }
    },
    async exists(p) {
      try {
        await Deno.stat(abs(p));
        return true;
      } catch {
        return false;
      }
    },
    async statFile(p) {
      // Classify with a bare `stat` FIRST, then only open a *regular file* to confirm it is
      // readable. The order matters: a read-only open of a FIFO (named pipe) blocks indefinitely
      // waiting for a writer, so opening before the type check would hang every shell request on
      // a FIFO sitting at this conventional asset path. A plain `stat` never blocks, so it safely
      // rejects non-regular entries (directory, FIFO, socket, device) up front. The subsequent
      // open/stat still answers the real serving condition — a file `stat` reports as regular can
      // be unreadable (ACLs / permissions), and the shell must not link an asset that then 404s.
      // Missing path → `null`; non-regular → `isFile: false`; unreadable → `null`.
      try {
        const meta = await Deno.stat(abs(p));
        if (!meta.isFile) return { isFile: false };
      } catch {
        return null;
      }
      let file: DenoFsFile | undefined;
      try {
        file = await Deno.open(abs(p), { read: true });
        const s = await file.stat();
        return { isFile: s.isFile };
      } catch {
        return null;
      } finally {
        file?.close();
      }
    },
    realPath: (p) => canonicalPath(abs(p)),
    openSqlite(path) {
      const file = abs(path);
      const db = new DatabaseSync(file);
      return guardSqlite(db, wrapSqlite(db), { confinement: confinementFor(file, Deno.cwd()) });
    },
    importModule: (p) => {
      const resolved = resolveModulePath(abs(p), existsSync);
      const href =
        pathToFileURL(resolved).href + (opts.importNonce ? `?v=${opts.importNonce}` : "");
      const mod: Promise<Record<string, unknown>> = import(href);
      return mod;
    },
    async serveHttp(port, handler, bindHost) {
      return startDenoServer(port, handler, bindHost);
    },
    watch(onChange) {
      const w = Deno.watchFs(cwd, { recursive: true });
      let closed = false;
      (async () => {
        try {
          for await (const ev of w) {
            for (const p of ev.paths) onChange(p);
          }
        } catch (err) {
          // Deno.watchFs throws when close() is called mid-await — expected on shutdown.
          // Any other failure (permissions, path removed, …) silently disables hot reload,
          // so surface it instead of swallowing it.
          if (!closed) log("warn", "file watch error — hot reload may be disabled", {
            error: String(err),
          });
        }
      })();
      return {
        close: () => {
          if (closed) return;
          closed = true;
          w.close();
        },
      };
    },
    now: () => Date.now(),
    createAsyncStore<T>(): AsyncStore<T> {
      const als = new AsyncLocalStorage<T>();
      return { run: <R>(value: T, fn: () => R): R => als.run(value, fn), current: () => als.getStore() };
    },
    log,
  };
}

function wrapSqlite(db: DatabaseSync): SqliteDb {
  return {
    exec: (sql) => db.exec(sql),
    run: (sql, params = []) => {
      const stmt = db.prepare(sql);
      const r = stmt.run(...sqliteParams(params));
      return { changes: Number(r.changes), lastInsertRowid: r.lastInsertRowid };
    },
    all: <T>(sql: string, params: unknown[] = []) => {
      const stmt = db.prepare(sql);
      // biome-ignore lint/plugin: Deno sqlite returns untyped row objects; SqliteDb.all<T> is the host adapter boundary.
      return stmt.all(...sqliteParams(params)) as T[];
    },
    close: () => db.close(),
  };
}

function startDenoServer(
  port: number,
  handler: HttpHandler,
  bindHost?: string,
): Promise<HttpServer> {
  return new Promise<HttpServer>((resolveServer) => {
    // `hostname` binds the interface (issue #235): `"127.0.0.1"` loopback-only, `"0.0.0.0"`
    // all interfaces. When no bind host is resolved we fail *closed* to loopback rather than
    // inheriting Deno's default, so a caller that omits it can never silently expose the server
    // off-box.
    const server = Deno.serve({ port, hostname: bindHost ?? LOOPBACK_HOST, onListen: ({ port: p }) => {
      resolveServer({
        port: p,
        stop: () => server.shutdown(),
      });
    } }, async (request: Request): Promise<Response> => {
      const url = new URL(request.url);
      const bodyText = request.body ? await request.text() : "";
      // Deno's default legacy abort mode also aborts request.signal after a successful
      // response; scope it to the handler's lifetime so the HttpRequest.signal contract holds.
      const scoped = scopedRequestSignal(request.signal);
      const req: HttpRequest = {
        method: request.method,
        path: url.pathname,
        query: url.searchParams,
        headers: request.headers,
        text: () => Promise.resolve(bodyText),
        signal: scoped.signal,
      };
      let res: Awaited<ReturnType<HttpHandler>>;
      try {
        res = await handler(req);
      } finally {
        scoped.settle();
      }
      const headers = new Headers(res.headers);
      for (const c of res.cookies ?? []) headers.append("set-cookie", c);
      return new Response(res.body ?? "", { status: res.status ?? 200, headers });
    });
  });
}
