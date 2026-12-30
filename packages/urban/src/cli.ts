// The `urban` CLI — a thin command surface over the Urban runtime + toolkit.
//
//   urban new <name>     scaffold a new app (delegates to create-urban-app)
//   urban check          load + validate the manifest, report issues
//   urban gen            derive generated artifacts (migrations, worker I/O, code-first models)
//   urban derive         derive code-first models only (workflows/*.ts → processes/*.bpmn)
//   urban run            materialize + serve the app (deploy, data, workers, surfaces, triggers)
//   urban dev            like run, plus watch sources and hot-reload on change
//   urban deploy         deploy models only, then exit
//   urban data           DB-manager op gateway (stdin JSON → stdout JSON)
//
// Global flags: --root <dir> (default "."), --manifest <file> (default nano.app.json),
//               --port <n>, -h/--help, -v/--version.
//
// Module-load laziness (nano-ide#592): only argument parsing, the stdio/guard helpers and the
// dispatcher load eagerly. Every command's modules are dynamically imported inside its handler —
// a top-level import of the toolkit, the scaffold package or the runtime barrel made EVERY
// command (including the per-data-op `urban data` gateway) pay the full ~2s load on small
// hosts before dispatching. `urban data` loads only the host detector and the data-op runner.
// Guarded by cli-lazy.test.ts, which records the URLs each command resolves.

import { denoGlobal, processGlobal } from "./runtime/adapters/globals.ts";
import type { WritableStdio } from "./runtime/adapters/globals.ts";
import { errorMessage, isRecord } from "./runtime/core/guards.ts";
import type { DataRequest } from "./runtime/core/modules/dataops.ts";
import { pathToFileURL } from "node:url";
import { readFileSync } from "node:fs";
import { spawnSync } from "node:child_process";

// Read the package version from package.json (one hop up from both src/cli.ts and the
// compiled dist/cli.js) so `urban --version` never drifts from the published version.
function readVersion(): string {
  try {
    const url = new URL("../package.json", import.meta.url);
    const pkg: unknown = JSON.parse(readFileSync(url, "utf8"));
    return isRecord(pkg) && typeof pkg.version === "string" ? pkg.version : "0.0.0";
  } catch {
    return "0.0.0";
  }
}

const VERSION = readVersion();


interface Flags {
  root: string;
  manifest: string;
  port?: number;
  check: boolean;
  deno: boolean;
  models: boolean;
  stdout: boolean;
  install: boolean;
  serve: boolean;
  style?: "model" | "code";
  help: boolean;
  version: boolean;
  _: string[];
}

function parse(argv: string[]): Flags {
  const f: Flags = { root: ".", manifest: "nano.app.json", check: false, deno: false, models: true, stdout: false, install: true, serve: false, help: false, version: false, _: [] };
  const need = (i: number, flag: string): string => {
    const v = argv[i];
    if (v === undefined || v.startsWith("-")) throw new Error(`flag ${flag} requires a value`);
    return v;
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "-h" || a === "--help") f.help = true;
    else if (a === "-v" || a === "--version") f.version = true;
    else if (a === "--check") f.check = true;
    else if (a === "--serve") f.serve = true;
    else if (a === "--deno") f.deno = true;
    else if (a === "--no-models") f.models = false;
    else if (a === "--models") f.models = true;
    else if (a === "--stdout") f.stdout = true;
    else if (a === "--no-install") f.install = false;
    else if (a === "--install") f.install = true;
    else if (a === "--code-first") f.style = "code";
    else if (a === "--style") {
      const v = need(++i, a);
      if (v !== "model" && v !== "code") throw new Error(`flag --style requires "model" or "code" (got "${v}")`);
      f.style = v;
    }
    else if (a === "--") continue; // tolerate a bare "--" some runners inject (not an option terminator here)
    else if (a === "--root") f.root = need(++i, a);
    else if (a === "--manifest") f.manifest = need(++i, a);
    else if (a === "--port") {
      const raw = need(++i, a);
      const n = Number(raw);
      if (!Number.isInteger(n) || n < 0 || n > 65535) {
        throw new Error(`flag --port requires an integer in 0..65535 (got "${raw}")`);
      }
      f.port = n;
    } else if (a.startsWith("-")) throw new Error(`unknown flag: ${a}`);
    else f._.push(a);
  }
  return f;
}

const USAGE = `urban — build and run Urban apps (nano.app.json)

Usage:
  urban new <name> [--root <path>] [--deno] [--style model|code]    scaffold a new Urban app
                                    (--code-first is shorthand for --style code)
  urban check                       validate the manifest and the OpenAPI spec
  urban gen [--check] [--no-models] derive artifacts + scaffold write-once handler stubs
                                    (--check: verify up-to-date without writing; a missing stub or
                                    drifted artifact fails — run \`urban gen\`)
                                    (--no-models: skip writing derived .bpmn; type-contracts only)
  urban derive [--check|--stdout]   derive code-first models only (workflows/*.ts → processes/*.bpmn)
                                    (--stdout: print {models,incomplete} JSON without writing)
  urban add <pkg> [--no-install]    install a connector pack + wire it into nano.app.json
  urban run                         materialize + serve the app
  urban dev                         run + watch sources, hot-reload on change
  urban deploy                      deploy models only, then exit
  urban data                        DB-manager op gateway: read a JSON request on stdin
                                    ({op:sources|schema|query|exec|script|migrations|migrate,…}),
                                    write a JSON result on stdout
  urban data --serve                long-lived gateway: one JSON request per stdin line (with an
                                    \`id\`), one JSON response per stdout line echoing that \`id\`;
                                    exits 0 on stdin EOF

Global flags:
  --root <dir>        app root (default ".")
  --manifest <file>   manifest filename (default "nano.app.json")
  --port <n>          HTTP port for surfaces/triggers (default $PORT or 8090)
  -h, --help          show this help
  -v, --version       print version

Engine address: $CAMUNDA_REST_ADDRESS (default http://localhost:8080/v2).
`;

/** The `urban check` findings for an app's OpenAPI binding: an unreadable/unparseable spec, or each
 *  structural or coherence issue from the pure `specIssues`. Empty when the app declares no api. */
export async function collectApiSpecIssues(
  manifest: unknown,
  readText: (path: string) => Promise<string>,
): Promise<{ path: string; message: string }[]> {
  const { readApiBinding } = await import("./openapi/binding.ts");
  const binding = readApiBinding(manifest);
  if (!binding) return [];
  const { parseSpec } = await import("./openapi/spec.ts");
  const { specIssues } = await import("./openapi/validate.ts");
  const { resolveAppPath } = await import("./runtime/core/modules/datasource.ts");
  let doc: ReturnType<typeof parseSpec>;
  try {
    doc = parseSpec(await readText(resolveAppPath(".", binding.spec)));
  } catch (e) {
    return [{ path: binding.spec, message: `unreadable OpenAPI spec: ${e instanceof Error ? e.message : String(e)}` }];
  }
  return specIssues(doc).map((i) => ({ path: binding.spec, message: `${i.message} [${i.rule}]` }));
}

export async function cmdCheck(f: Flags): Promise<number> {
  const { selectHost } = await import("./runtime/adapters/detect.ts");
  const { loadManifest } = await import("./runtime/core/manifest.ts");
  const { collectManifestIssues } = await import("./runtime/core/validate.ts");
  // The host is anchored at f.root, so manifest paths are already root-relative —
  // pass the bare manifest filename (prefixing root again would double it).
  const host = selectHost({ cwd: f.root });
  const manifest = await loadManifest(host, f.manifest);
  const issues = collectManifestIssues(manifest);
  // Page documents (nano-ide#699): validate each `*.page.json`'s layout knobs when the
  // pages surface is enabled, so an unknown `layout.width` / `appView.height` fails here.
  const pagesDecl = manifest?.surfaces?.pages;
  if (pagesDecl?.enabled) {
    const { collectPageIssues } = await import("./runtime/core/page-layout.ts");
    const dir = typeof pagesDecl.pagesDir === "string" ? pagesDecl.pagesDir : "pages";
    const names = (await host.listDir(dir).catch(() => [])).filter((n) => n.endsWith(".page.json")).sort();
    for (const name of names) {
      const file = `${dir}/${name}`;
      let doc: unknown;
      try {
        doc = JSON.parse(await host.readTextFile(file));
      } catch (e) {
        issues.push({ path: file, message: `unreadable page JSON: ${e instanceof Error ? e.message : String(e)}` });
        continue;
      }
      issues.push(...collectPageIssues(doc, file));
    }
  }
  // OpenAPI surface (ADR 0059 layers 1 + 2a + 2b): parse the bound spec, check it against the OpenAPI
  // meta-schema and run every coherence lint, so `urban check` is the single toolkit gate for it.
  issues.push(...(await collectApiSpecIssues(manifest, (p) => host.readTextFile(p))));
  if (issues.length === 0) {
    console.log(`✔ ${manifest.name ?? manifest.id} — manifest is valid`);
    return 0;
  }
  console.error(`✖ ${issues.length} issue(s) in ${f.manifest}:`);
  for (const it of issues) console.error(`  • ${it.path}: ${it.message}`);
  return 1;
}

async function cmdGen(f: Flags): Promise<number> {
  const { createNodeGenIO, generate } = await import("./toolkit/index.ts");
  const io = createNodeGenIO();
  const res = await generate({ root: f.root, io, manifestFile: f.manifest, check: f.check, emitModels: f.models });
  if (res.incomplete) {
    console.error(`✖ ${res.modelErrors.length} workflow(s) failed to derive:`);
    for (const e of res.modelErrors) console.error(`  • ${e.path}: ${e.message}`);
    return 1;
  }
  // Non-fatal spec-hygiene advisories (e.g. a requestBody schema shared by >1 operation). Printed
  // in both gen and check; never change the exit code.
  if (res.warnings.length > 0) {
    console.warn(`⚠ ${res.warnings.length} spec warning(s):`);
    for (const w of res.warnings) console.warn(`  • ${w}`);
  }
  if (f.check) {
    if (res.drift.length === 0 && res.missingStubs.length === 0) {
      console.log(`✔ generated artifacts + handler stubs are up to date (${res.artifacts.length} checked)`);
      return 0;
    }
    if (res.drift.length > 0) {
      console.error(`✖ ${res.drift.length} generated artifact(s) are out of date — run \`urban gen\`:`);
      for (const p of res.drift) console.error(`  • ${p}`);
    }
    if (res.missingStubs.length > 0) {
      console.error(`✖ ${res.missingStubs.length} handler stub(s) missing — run \`urban gen\`:`);
      for (const p of res.missingStubs) console.error(`  • ${p}`);
    }
    return 1;
  }
  console.log(`✔ generated ${res.artifacts.length} artifact(s):`);
  for (const a of res.artifacts) console.log(`  • ${a.path}`);

  // Stale generated files removed from nano-generated/ (renamed/removed artifacts from a prior gen).
  if (res.swept.length > 0) {
    console.log(`✔ removed ${res.swept.length} stale generated file(s):`);
    for (const p of res.swept) console.log(`  - ${p}`);
  }

  // Write-once handler stubs scaffolded as part of generation (workers from the model, operation
  // delegates from the OpenAPI spec). Existing, human-owned stubs are kept verbatim.
  const created = [
    ...res.workerStubs.filter((o) => o.status === "created").map((o) => o.handlerPath),
    ...res.operationStubs.filter((o) => o.status === "created").map((o) => o.handlerPath),
  ];
  if (created.length > 0) {
    console.log(`✔ scaffolded ${created.length} handler stub(s):`);
    for (const p of created) console.log(`  + ${p}`);
  }
  if (res.manifestPatched) {
    console.log(`✔ wired ${res.wiredWorkers.length} worker(s) into ${f.manifest}`);
  }
  return 0;
}

async function cmdDerive(f: Flags): Promise<number> {
  // `urban derive` IS model derivation, so `--no-models` is contradictory. Reject it explicitly
  // rather than silently ignoring it (flags are global, so it's easy to pass by accident).
  if (!f.models) {
    console.error(
      "✖ `urban derive` derives models — `--no-models` is contradictory. Use `urban gen --no-models` for type-contracts only.",
    );
    return 2;
  }
  const { createNodeGenIO, previewModels, runGen } = await import("./toolkit/index.ts");
  const io = createNodeGenIO();

  // Non-writing preview: emit `{ models: [{ id, kind, xml }], incomplete }` to stdout for the
  // console's read-only model viewer (never touches `processes/`).
  if (f.stdout) {
    const d = await previewModels({ root: f.root, io, manifestFile: f.manifest });
    process.stdout.write(
      JSON.stringify({
        models: d.list.map((m) => ({ id: m.id, kind: m.kind, xml: m.xml })),
        incomplete: d.incomplete,
      }) + "\n",
    );
    if (d.incomplete) {
      for (const e of d.errors) console.error(`  • ${e.path}: ${e.message}`);
      return 1;
    }
    return 0;
  }

  // Derive + write models only (skip the type-contract derivers); `generate_models` delegates here.
  const res = await runGen({ root: f.root, io, manifestFile: f.manifest, check: f.check, modelsOnly: true });
  if (res.incomplete) {
    console.error(`✖ ${res.modelErrors.length} workflow(s) failed to derive:`);
    for (const e of res.modelErrors) console.error(`  • ${e.path}: ${e.message}`);
    return 1;
  }
  if (f.check) {
    if (res.drift.length === 0) {
      console.log(`✔ derived models are up to date (${res.artifacts.length} checked)`);
      return 0;
    }
    console.error(`✖ ${res.drift.length} derived model(s) are out of date — run \`urban derive\`:`);
    for (const p of res.drift) console.error(`  • ${p}`);
    return 1;
  }
  console.log(`✔ derived ${res.artifacts.length} model(s):`);
  for (const a of res.artifacts) console.log(`  • ${a.path}`);
  return 0;
}

async function cmdRun(f: Flags, mount?: Record<string, boolean>): Promise<number> {
  const { runFromEnv } = await import("./runtime/run.ts");
  const app = await runFromEnv({
    root: f.root,
    manifestPath: f.manifest,
    port: f.port,
    mount,
  });
  const info = app.inspect();
  console.log(`▲ ${info.name} — surfaces on :${info.httpPort ?? "n/a"} (Ctrl-C to stop)`);
  return -1; // keep the process alive; signal handlers stop it
}

async function cmdDev(f: Flags): Promise<number> {
  const { runDev } = await import("./runtime/devserver.ts");
  const { installSignalHandlers } = await import("./runtime/run.ts");
  const dev = await runDev({ root: f.root, manifestPath: f.manifest, port: f.port });
  installSignalHandlers(() => dev.stop());
  return -1; // keep the process alive; signal handlers stop the dev server
}

async function cmdDeploy(f: Flags): Promise<number> {
  const { runFromEnv } = await import("./runtime/run.ts");
  const app = await runFromEnv({
    root: f.root,
    manifestPath: f.manifest,
    mount: { deploy: true, data: false, workers: false, surfaces: false, triggers: false, security: false },
    handleSignals: false,
  });
  console.log(`✔ deployed models for ${app.manifest.name ?? app.manifest.id}`);
  await app.stop();
  return 0;
}

/** Read all of stdin as UTF-8 text (Node or Deno). Returns "" if stdin is empty/closed. */
async function readStdin(): Promise<string> {
  const deno = denoGlobal();
  const proc = processGlobal();
  const chunks: string[] = [];
  const dec = new TextDecoder();
  if (deno?.stdin?.readable) {
    for await (const chunk of deno.stdin.readable) chunks.push(dec.decode(chunk, { stream: true }));
    chunks.push(dec.decode());
    return chunks.join("");
  }
  if (proc?.stdin) {
    for await (const chunk of proc.stdin) {
      chunks.push(typeof chunk === "string" ? chunk : dec.decode(chunk, { stream: true }));
    }
    chunks.push(dec.decode());
    return chunks.join("");
  }
  return "";
}

/**
 * `urban data` — the DB-manager op gateway. Reads a single JSON request from stdin
 * (`{ op, source?, sql?, params?, statements? }`) and writes a single JSON response to stdout
 * (`{ ok: true, ...result }` or `{ ok: false, error }`). Every response — a handled op error *or*
 * an unreadable request — is a parseable `{ ok: false, error }` envelope and still exits 0, so the
 * caller can always parse the reply off stdout and never has to treat a non-zero exit as a lost
 * error; the process only exits non-zero on an unexpected crash. This is the seam the Nano console
 * re-points its Data panel at (host dry-out nano-bpm#576), replacing the vendored data-cli.ts.
 */
export async function cmdData(f: Flags, readInput: () => Promise<string> = readStdin): Promise<number> {
  let req: DataRequest;
  try {
    req = JSON.parse(await readInput());
  } catch (err) {
    console.log(JSON.stringify({ ok: false, error: `bad request: ${errorMessage(err)}` }));
    return 0;
  }
  const run = await loadDataRunner(f);
  console.log(JSON.stringify(await run(req)));
  return 0;
}

type DataEnvelope = { ok: true; [k: string]: unknown } | { ok: false; error: string };

/**
 * Lazily load the only modules `urban data` needs (nano-ide#592): the host detector (both
 * adapters, no toolkit) and the data-op runner (gateway + SQLite adapter; the toolkit derivers
 * behind the `domaintypes` op load only when that op is dispatched). Imported directly rather
 * than via the runtime barrel, which would pull in the whole runtime. Returns a runner that never
 * throws: a failed op becomes an `{ ok: false, error }` envelope.
 */
async function loadDataRunner(f: Flags): Promise<(req: DataRequest) => Promise<DataEnvelope>> {
  const { selectHost } = await import("./runtime/adapters/detect.ts");
  const { runDataOp } = await import("./runtime/core/modules/dataops.ts");
  const host = selectHost({ cwd: f.root });
  return async (req) => {
    try {
      // Mirror runFromEnv: the host is anchored at f.root, so pass root "." to avoid
      // double-prefixing every manifest/db path (host.abs already resolves against f.root).
      const result = await runDataOp(host, ".", f.manifest, req);
      return { ok: true, ...result };
    } catch (err) {
      return { ok: false, error: errorMessage(err) };
    }
  };
}

/** Split an async stream of text chunks into lines (LF or CRLF); a final unterminated line is yielded. */
async function* splitLines(chunks: AsyncIterable<string | Uint8Array>): AsyncGenerator<string> {
  const dec = new TextDecoder();
  let buf = "";
  for await (const chunk of chunks) {
    buf += typeof chunk === "string" ? chunk : dec.decode(chunk, { stream: true });
    let nl: number;
    while ((nl = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, nl);
      buf = buf.slice(nl + 1);
      yield line.endsWith("\r") ? line.slice(0, -1) : line;
    }
  }
  buf += dec.decode();
  if (buf.length > 0) yield buf;
}

function stdinChunks(): AsyncIterable<string | Uint8Array> {
  const stdin = processGlobal()?.stdin;
  if (stdin && Symbol.asyncIterator in stdin) return stdin;
  const readable = denoGlobal()?.stdin?.readable;
  if (readable) return readable;
  return (async function* () {})();
}

/** Write one line to stdout, honouring backpressure so large replies are never truncated (#549). */
async function writeStdoutLine(line: string): Promise<void> {
  const stdout = processGlobal()?.stdout;
  const write = stdout?.write?.bind(stdout);
  if (write) {
    await new Promise<void>((resolve) => {
      write(`${line}\n`, () => resolve());
    });
    return;
  }
  console.log(line);
}

/** Narrow a parsed request object to a `DataRequest`: `op` must be a string (an unknown op is
 * reported by the runner as an `{ ok: false }` envelope). */
function isDataRequest(v: Record<string, unknown>): v is Record<string, unknown> & DataRequest {
  return typeof v.op === "string";
}

/**
 * `urban data --serve` — the long-lived DB-manager op gateway (nano-bpm#1836). Instead of one
 * process per op, the caller keeps a single worker and streams NDJSON:
 *
 * - **request**: one JSON object per stdin line, `{ id, op, source?, sql?, … }`. `id` is any
 *   JSON value chosen by the caller (string or number); it is echoed back verbatim.
 * - **response**: one JSON object per stdout line, `{ id, ok: true, ...result }` or
 *   `{ id, ok: false, error }`. Requests are processed sequentially, so responses arrive in
 *   request order. An unparseable line (or a non-object) yields `{ id: null, ok: false, error }`
 *   — a bad request never crashes the worker. Blank lines are ignored.
 * - **lifecycle**: the process exits 0 when stdin reaches EOF.
 */
export async function cmdDataServe(
  f: Flags,
  input: AsyncIterable<string | Uint8Array> = stdinChunks(),
  writeLine: (line: string) => Promise<void> = writeStdoutLine,
): Promise<number> {
  const run = await loadDataRunner(f);
  for await (const line of splitLines(input)) {
    if (line.trim() === "") continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch (err) {
      await writeLine(JSON.stringify({ id: null, ok: false, error: `bad request: ${errorMessage(err)}` }));
      continue;
    }
    if (!isRecord(parsed) || Array.isArray(parsed)) {
      await writeLine(JSON.stringify({ id: null, ok: false, error: "bad request: expected a JSON object" }));
      continue;
    }
    const { id = null, ...req } = parsed;
    if (!isDataRequest(req)) {
      await writeLine(JSON.stringify({ id, ok: false, error: "bad request: \"op\" must be a string" }));
      continue;
    }
    const reply = await run(req);
    await writeLine(JSON.stringify({ id, ...reply }));
  }
  return 0;
}

async function cmdNew(f: Flags): Promise<number> {
  const name = f._[1];
  if (!name) {
    console.error("usage: urban new <name> [--root <path>] [--deno] [--style model|code] (or --code-first)");
    return 1;
  }
  const { scaffold, slugify } = await import("create-urban-app");
  const dir = f.root !== "." ? f.root : `./${slugify(name)}`;
  const res = await scaffold({ name, dir, deno: f.deno, style: f.style });
  console.log(`✔ scaffolded "${res.id}" in ${res.dir} (${res.files.length} files)`);
  console.log(`  cd ${res.dir}`);
  console.log(`  npm install && npm start`);
  if (f.style === "code") console.log(`  npm run greet -- Adam   # start a code-first instance`);
  if (f.deno) console.log(`  # or on Deno: deno task start`);
  return 0;
}

async function cmdAdd(f: Flags): Promise<number> {
  const pkg = f._[1];
  if (!pkg) {
    console.error("usage: urban add <pkg> [--no-install]");
    return 1;
  }
  // Install the connector pack (a subprocess — the toolkit stays runtime-agnostic).
  if (f.install) {
    console.log(`Installing ${pkg} …`);
    const res = spawnSync("npm", ["install", pkg], {
      cwd: f.root,
      stdio: "inherit",
    });
    if (res.error) {
      console.error(`npm install failed: ${res.error.message}`);
      return 1;
    }
    if (res.signal) {
      console.error(`npm install was terminated by signal ${res.signal}`);
      return 1;
    }
    if (res.status !== 0) {
      console.error(`npm install exited with code ${res.status}`);
      return res.status ?? 1;
    }
  }

  try {
    const { addConnector, createNodeGenIO } = await import("./toolkit/index.ts");
    const result = await addConnector({
      root: f.root,
      pkg,
      manifestFile: f.manifest,
      io: createNodeGenIO(),
    });
    const added = result.wired.filter((w) => !w.alreadyPresent);
    const kept = result.wired.filter((w) => w.alreadyPresent);
    console.log(`✔ enabled connector "${result.packId}" from ${pkg}`);
    for (const w of added) console.log(`  + worker ${w.taskType}`);
    for (const w of kept) console.log(`  = worker ${w.taskType} (already wired)`);
    if (result.connection) console.log(`  connection: ${result.connection}`);
    if (result.requiredEnv.length > 0) {
      console.log(`\nSet these environment variables before \`urban run\`:`);
      for (const name of result.requiredEnv) console.log(`  ${name}`);
    }
    return 0;
  } catch (err) {
    console.error(`✖ ${errorMessage(err)}`);
    return 1;
  }
}

export async function main(argv: string[]): Promise<number> {
  let f: Flags;
  try {
    f = parse(argv);
  } catch (err) {
    console.error(errorMessage(err));
    return 1;
  }
  if (f.version) {
    console.log(VERSION);
    return 0;
  }
  const cmd = f._[0];
  if (f.help || !cmd) {
    console.log(USAGE);
    return cmd ? 0 : f.help ? 0 : 1;
  }
  switch (cmd) {
    case "new":
    case "scaffold":
      return cmdNew(f);
    case "check":
      return cmdCheck(f);
    case "gen":
      return cmdGen(f);
    case "derive":
      return cmdDerive(f);
    case "add":
      return cmdAdd(f);
    case "data":
      return f.serve ? cmdDataServe(f) : cmdData(f);
    case "run":
      return cmdRun(f);
    case "dev":
      return cmdDev(f);
    case "deploy":
      return cmdDeploy(f);
    default:
      console.error(`unknown command: ${cmd}\n`);
      console.log(USAGE);
      return 1;
  }
}

/**
 * Flush a Node writable stdio stream, resolving once its buffered writes have drained to the OS.
 * `process.stdout`/`stderr` connected to a *pipe* is asynchronous in Node: `console.log` buffers
 * the write and an immediate `process.exit()` abandons anything not yet handed to the OS, so a
 * large reply (> the 64 KB pipe buffer on Linux) is silently truncated. Writing an empty chunk and
 * waiting for its completion callback drains the prior writes first. Deno's stdio has no such
 * `write(chunk, cb)` shape (its `console.log` is synchronous), so its absence is a no-op flush.
 */
function flushStream(stream: WritableStdio | undefined): Promise<void> {
  return new Promise((resolve) => {
    if (!stream || typeof stream.write !== "function") {
      resolve();
      return;
    }
    stream.write("", () => resolve());
  });
}

/** Drain both stdout and stderr before an explicit `process.exit` so no buffered output is lost. */
async function flushStdio(): Promise<void> {
  const p = processGlobal();
  if (!p) return;
  await Promise.all([flushStream(p.stdout), flushStream(p.stderr)]);
}

/**
 * Run the CLI as the process entrypoint: `main(argv)`, then drain stdio and exit with its code.
 * A negative code means a long-running command (`run`, `dev`) owns the process, so it is left
 * alive. Exported so the `urban` bin (`bin.mjs`) can run the CLI **in-process** via `import()`
 * instead of spawning a second Node (nano-ide#589): every `urban` command, notably each
 * gateway `urban data` op, used to pay two Node start-ups.
 */
export function runCli(argv: string[]): Promise<void> {
  const proc = processGlobal();
  const deno = denoGlobal();
  const exit = (code: number) => {
    if (proc?.exit) proc.exit(code);
    else if (deno?.exit) deno.exit(code);
  };
  return main(argv).then(
    async (code) => {
      if (code >= 0) {
        await flushStdio();
        exit(code);
      }
    },
    async (err) => {
      console.error(errorMessage(err));
      await flushStdio();
      exit(1);
    },
  );
}

const proc = processGlobal();
const deno = denoGlobal();
const importMetaMain: unknown = Reflect.get(import.meta, "main");
const argv1 = proc?.argv?.[1];
const nodeMain = argv1 ? import.meta.url === pathToFileURL(argv1).href : false;
if (importMetaMain === true || nodeMain) {
  // Node passes args via process.argv (slice off exec+script); Deno (run directly)
  // exposes them on Deno.args. Prefer whichever actually carries args.
  const fromNode = proc?.argv?.slice(2);
  const fromDeno = deno?.args;
  const argv = (fromNode && fromNode.length ? fromNode : fromDeno) ?? fromNode ?? [];
  void runCli(argv);
}
