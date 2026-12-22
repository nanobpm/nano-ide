// Issue #720 — guards on bootTestApp's per-boot overhead, so the defect classes stay fixed:
//   1. worker registration must not drain once per worker (quadratic `activateJobs`);
//   2. the OpenAPI spec is enumerated at most once per process for the same text;
//   3. `migrationTemplate` seeds the database from a migrated template instead of replaying.
// Issue #743 — an unchanged BPMN model is parsed once per process across engines/boots.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, rm, readdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { bootTestApp, buildMigrationTemplate, hasConnectionLocalEffect, operationsForSpec } from "./boot-app.ts";
import { createTestHost } from "./test-host.ts";
import { openSqliteSource } from "@nanobpm/urban/runtime";
import { createWasmEngineClient, parsedModelFor, parsedModelParseCount, parseUnretained } from "./wasm-engine.ts";

const WORKERS = 12;
const TYPES = Array.from({ length: WORKERS }, (_, i) => `perf.w${i}`);

const MIGRATIONS: Record<string, string> = {
  "001_items.sql": "CREATE TABLE items (id INTEGER PRIMARY KEY, name TEXT);",
  "002_tags.sql": "CREATE TABLE tags (id INTEGER PRIMARY KEY, label TEXT);",
};

const SPEC = `openapi: 3.1.0
info: { title: perf, version: "1" }
paths:
  /items:
    get: { operationId: listItems, responses: { "200": { description: ok } } }
`;

/** An app with {@link WORKERS} workers, a SQLite source with migrations and an OpenAPI binding. */
async function makeFixture(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "urban-testkit-perf-"));
  await mkdir(join(dir, "workers"), { recursive: true });
  await mkdir(join(dir, "db", "migrations"), { recursive: true });
  await mkdir(join(dir, "api", "operations"), { recursive: true });
  const handlers = TYPES.map((t) => `  ${JSON.stringify(t)}: async () => ({}),`).join("\n");
  await writeFile(join(dir, "workers", "handlers.ts"), `export const handlers = {\n${handlers}\n};\n`);
  for (const [name, sql] of Object.entries(MIGRATIONS)) {
    await writeFile(join(dir, "db", "migrations", name), sql);
  }
  await writeFile(join(dir, "api", "openapi.yaml"), SPEC);
  await writeFile(
    join(dir, "api", "operations", "listItems.ts"),
    "export default async () => ({ status: 200, body: [] });\n",
  );
  const manifest = {
    schemaVersion: 1,
    id: "testkit-perf-fixture",
    name: "Testkit Perf Fixture",
    data: {
      default: "app",
      sources: { app: { driver: "sqlite", url: "file:./db/app.db", migrations: "db/migrations" } },
    },
    api: { spec: "api/openapi.yaml" },
    workers: TYPES.map((taskType) => ({ taskType, handler: "workers/handlers.ts" })),
  };
  await writeFile(join(dir, "nano.app.json"), JSON.stringify(manifest, null, 2));
  return dir;
}

/** Count `TestEngine.activateJobs` calls made while `run` executes. */
async function countActivations(run: () => Promise<void>): Promise<number> {
  const mod = await import("@nanobpm/engine-wasm/readmodel");
  const proto = mod.TestEngine.prototype;
  const original = proto.activateJobs;
  let calls = 0;
  proto.activateJobs = function (...args: Parameters<typeof original>) {
    calls++;
    return original.apply(this, args);
  };
  try {
    await run();
  } finally {
    proto.activateJobs = original;
  }
  return calls;
}

test("bootTestApp mounts N workers with one drain, not one per registration (#720)", async () => {
  const dir = await makeFixture();
  let stop: (() => Promise<void>) | undefined;
  try {
    const calls = await countActivations(async () => {
      const app = await bootTestApp(dir);
      stop = app.stop;
    });
    // One drain = one activation pass over every registered type. A drain per registration
    // would cost WORKERS·(WORKERS+1)/2 = 78 calls here.
    assert.ok(calls <= WORKERS, `expected at most ${WORKERS} activateJobs calls during boot, got ${calls}`);
  } finally {
    await stop?.();
    await rm(dir, { recursive: true, force: true });
  }
});

test("deferDrains still serves a job that was waiting before its worker registered", async () => {
  const engine = await createWasmEngineClient();
  try {
    await engine.deployResources([oneTaskProcess("waiting")]);
    const { processInstanceKey } = await engine.createInstance({ processDefinitionId: "waiting" });
    const served: string[] = [];
    const calls = await countActivations(() =>
      engine.deferDrains(async () => {
        for (const t of ["a", "b", "c", "waiting"]) {
          await engine.registerWorker(t, () => {
            served.push(t);
            return {};
          });
        }
        assert.deepEqual(served, [], "no drain runs inside the deferral scope");
      }),
    );
    assert.deepEqual(served, ["waiting"], "the owed drain at scope exit served the waiting job");
    assert.ok(calls <= 8, `one drain (two passes over 4 types) at most, got ${calls}`);
    const [row] = await engine.searchProcessInstances({ processInstanceKey });
    assert.equal(row?.state, "COMPLETED");
  } finally {
    await engine.close();
  }
});

test("deferDrains propagates a rejection without draining, and later registrations drain again", async () => {
  const engine = await createWasmEngineClient();
  try {
    await engine.deployResources([oneTaskProcess("late")]);
    await engine.createInstance({ processDefinitionId: "late" });
    const served: string[] = [];
    await assert.rejects(
      engine.deferDrains(async () => {
        await engine.registerWorker("other", () => ({}));
        throw new Error("boot failed");
      }),
      /boot failed/,
    );
    await engine.registerWorker("late", () => {
      served.push("late");
      return {};
    });
    assert.deepEqual(served, ["late"], "outside a scope registration drains immediately again");
  } finally {
    await engine.close();
  }
});

test("overlapping independent deferDrains scopes each drain their own registrations (#720)", async () => {
  const engine = await createWasmEngineClient();
  try {
    await engine.deployResources([oneTaskProcess("first"), oneTaskProcess("second")]);
    const a = await engine.createInstance({ processDefinitionId: "first" });
    const b = await engine.createInstance({ processDefinitionId: "second" });
    const served: string[] = [];
    let releaseB!: () => void;
    const gateB = new Promise<void>((r) => {
      releaseB = r;
    });
    const scopeB = engine.deferDrains(async () => {
      await engine.registerWorker("second", () => {
        served.push("second");
        return {};
      });
      await gateB;
      throw new Error("B failed");
    });
    await engine.deferDrains(async () => {
      await engine.registerWorker("first", () => {
        served.push("first");
        return {};
      });
    });
    assert.ok(served.includes("first"), "scope A resolved only after its registration was drained");
    releaseB();
    await assert.rejects(scopeB, /B failed/);
    for (const key of [a.processInstanceKey, b.processInstanceKey]) {
      const [row] = await engine.searchProcessInstances({ processInstanceKey: key });
      assert.equal(row?.state, "COMPLETED", "no waiting job is stranded by the overlapping rejection");
    }
  } finally {
    await engine.close();
  }
});

test("a registration outside every deferDrains scope drains immediately, even while a failing scope is open (#720)", async () => {
  const engine = await createWasmEngineClient();
  try {
    await engine.deployResources([oneTaskProcess("outside")]);
    const inst = await engine.createInstance({ processDefinitionId: "outside" });
    let releaseB!: () => void;
    const gateB = new Promise<void>((r) => {
      releaseB = r;
    });
    const scopeB = engine.deferDrains(async () => {
      await gateB;
      throw new Error("B failed");
    });
    const served: string[] = [];
    await engine.registerWorker("outside", () => {
      served.push("outside");
      return {};
    });
    assert.deepEqual(served, ["outside"], "the outside registration served its waiting job before resolving");
    releaseB();
    await assert.rejects(scopeB, /B failed/);
    const [row] = await engine.searchProcessInstances({ processInstanceKey: inst.processInstanceKey });
    assert.equal(row?.state, "COMPLETED");
  } finally {
    await engine.close();
  }
});

for (const outcome of ["resolves", "rejects"] as const) {
  test(`a registration from an async descendant that outlives a scope that ${outcome} drains immediately (#720)`, async () => {
    const engine = await createWasmEngineClient();
    try {
      await engine.deployResources([oneTaskProcess("late")]);
      const inst = await engine.createInstance({ processDefinitionId: "late" });
      let release!: () => void;
      const gate = new Promise<void>((r) => {
        release = r;
      });
      const served: string[] = [];
      let child: Promise<unknown> | undefined;
      const scope = engine.deferDrains(async () => {
        // A descendant created inside the scope inherits its async context but runs after it settles.
        child = gate.then(() =>
          engine.registerWorker("late", () => {
            served.push("late");
            return {};
          }),
        );
        if (outcome === "rejects") throw new Error("scope failed");
      });
      if (outcome === "rejects") await assert.rejects(scope, /scope failed/);
      else await scope;
      release();
      await child;
      assert.deepEqual(served, ["late"], "the post-scope registration drained its waiting job");
      const [row] = await engine.searchProcessInstances({ processInstanceKey: inst.processInstanceKey });
      assert.equal(row?.state, "COMPLETED");
    } finally {
      await engine.close();
    }
  });
}

for (const outcome of ["resolves", "rejects"] as const) {
  test(`a successful overlapping scope awaits an in-progress owed drain that ${outcome} (#720)`, async () => {
    const engine = await createWasmEngineClient();
    try {
      let finish!: () => void;
      let fail!: (err: Error) => void;
      const gate = new Promise<void>((res, rej) => {
        finish = res;
        fail = rej;
      });
      let drainStarted!: () => void;
      const started = new Promise<void>((r) => {
        drainStarted = r;
      });
      engine.drain = async () => {
        drainStarted();
        await gate;
      };
      let releaseB!: () => void;
      const gateB = new Promise<void>((r) => {
        releaseB = r;
      });
      let bDone = false;
      const scopeB = engine
        .deferDrains(async () => {
          await engine.registerWorker("b", () => ({}));
          await gateB;
          return "B";
        })
        .finally(() => {
          bDone = true;
        });
      const scopeA = engine.deferDrains(async () => {
        await engine.registerWorker("a", () => ({}));
        return "A";
      });
      await started;
      releaseB();
      await new Promise((r) => setTimeout(r, 20));
      assert.equal(bDone, false, "scope B must not resolve while the owed drain is still running");
      if (outcome === "resolves") {
        finish();
        assert.equal(await scopeA, "A");
        assert.equal(await scopeB, "B");
      } else {
        fail(new Error("drain failed"));
        await assert.rejects(scopeA, /drain failed/);
        await assert.rejects(scopeB, /drain failed/);
      }
    } finally {
      await engine.close();
    }
  });
}

test("a scope that registers during a pending owed drain chains behind it, sharing its failure (#720)", async () => {
  const engine = await createWasmEngineClient();
  try {
    let fail!: (err: Error) => void;
    const gate = new Promise<void>((_res, rej) => {
      fail = rej;
    });
    let drainStarted!: () => void;
    const started = new Promise<void>((r) => {
      drainStarted = r;
    });
    let calls = 0;
    engine.drain = async () => {
      calls++;
      if (calls === 1) {
        drainStarted();
        await gate; // the first owed drain fails; later drains succeed
      }
    };
    const scopeA = engine.deferDrains(async () => {
      await engine.registerWorker("a", () => ({}));
      return "A";
    });
    await started;
    // Scope B registers ANOTHER worker while A's drain is still pending.
    const scopeB = engine.deferDrains(async () => {
      await engine.registerWorker("b", () => ({}));
      return "B";
    });
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(calls, 1, "B's drain is chained behind A's, not started concurrently");
    fail(new Error("drain failed"));
    await assert.rejects(scopeA, /drain failed/);
    await assert.rejects(scopeB, /drain failed/, "B shares the failure of the drain that served its earlier work");
    assert.equal(calls, 2, "B still runs its own drain after A's");
  } finally {
    await engine.close();
  }
});

test("a scope still open when a shared owed drain rejects observes the failure and re-drains (#720)", async () => {
  const engine = await createWasmEngineClient();
  try {
    let calls = 0;
    engine.drain = async () => {
      calls++;
      if (calls === 1) throw new Error("drain failed"); // A's owed drain fails; later drains succeed
    };
    let releaseB!: () => void;
    const gateB = new Promise<void>((r) => {
      releaseB = r;
    });
    const scopeB = engine.deferDrains(async () => {
      await engine.registerWorker("b", () => ({}));
      await gateB;
      return "B";
    });
    const scopeA = engine.deferDrains(async () => {
      await engine.registerWorker("a", () => ({}));
      return "A";
    });
    await assert.rejects(scopeA, /drain failed/);
    releaseB(); // B exits only after A's shared drain has rejected and settled
    await assert.rejects(scopeB, /drain failed/, "B observes the failure of the drain that owed its registration");
    assert.equal(calls, 2, "B re-runs the drain its registration is still owed");
  } finally {
    await engine.close();
  }
});

test("operationsForSpec enumerates a spec text once per process (#720)", () => {
  const first = operationsForSpec(SPEC);
  assert.equal(operationsForSpec(SPEC), first, "the same text hits the memo");
  assert.deepEqual(
    first.map((op) => op.operationId),
    ["listItems"],
  );
  assert.ok(Object.isFrozen(first) && first.every((op) => Object.isFrozen(op)), "shared result is immutable");
  const nested = operationsForSpec(`openapi: 3.1.0
info: { title: nested, version: "1" }
paths:
  /items/{id}:
    get: { operationId: getItem, responses: { "200": { description: ok } } }
`);
  assert.deepEqual(nested[0]?.pathParams, ["id"]);
  for (const op of nested) {
    for (const value of Object.values(op)) {
      if (value !== null && typeof value === "object") {
        assert.ok(Object.isFrozen(value), "nested metadata (e.g. pathParams) is frozen too");
      }
    }
  }
});

test("migrationTemplate seeds the database from a migrated template instead of replaying (#720)", async () => {
  const dirs = [await makeFixture(), await makeFixture()];
  try {
    for (const dir of dirs) {
      const app = await bootTestApp(dir, { migrationTemplate: true, captureLogs: true });
      try {
        const provisioned = app.logs.find((l) => l.msg.startsWith("datasource: provisioned"));
        assert.deepEqual(
          provisioned?.fields?.migrationsApplied,
          [],
          "every migration was already recorded in the template",
        );
        const items = app.db.table<{ id: number; name: string }>("items", "id");
        await items.insert({ name: "x" });
        assert.equal((await items.all()).length, 1, "the migrated schema is usable");
        const ledger = app.db
          .source()
          .db.all<{ name: string }>("SELECT name FROM _urban_migrations ORDER BY name");
        assert.deepEqual(ledger.map((r) => r.name), Object.keys(MIGRATIONS));
      } finally {
        await app.stop();
      }
    }
  } finally {
    for (const dir of dirs) await rm(dir, { recursive: true, force: true });
  }
});

test("operationsForSpec returns the same frozen array for an identical spec text built separately (#720)", () => {
  const text = `openapi: 3.1.0\ninfo: { title: memo-${process.pid}-${Date.now()}, version: "1" }\npaths: {}\n`;
  const first = operationsForSpec(text);
  // A distinct string instance with identical content must hit the memo (keyed by text, not identity).
  const second = operationsForSpec([...text].join(""));
  assert.equal(second, first, "identical spec text returns the memoised array, not a fresh enumeration");
  assert.ok(Object.isFrozen(second));
});

test("migrationTemplate builds the template once per migration set, and anew when a migration changes (#720)", async () => {
  // Point os.tmpdir() at a private directory so the templates this test builds are countable.
  const privateTmp = await mkdtemp(join(tmpdir(), "urban-testkit-tmpcount-"));
  const savedTmp = process.env.TMPDIR;
  process.env.TMPDIR = privateTmp;
  const templates = async () =>
    (await readdir(privateTmp)).filter((d) => d.startsWith("urban-testkit-migrated-")).length;
  const unique = `CREATE TABLE once_${process.pid}_${Date.now()} (id INTEGER PRIMARY KEY);`;
  const dirs: string[] = [];
  try {
    const bootWith = async (extra: string) => {
      const dir = await makeFixture();
      dirs.push(dir);
      await writeFile(join(dir, "db", "migrations", "003_unique.sql"), extra);
      const app = await bootTestApp(dir, { migrationTemplate: true });
      await app.stop();
    };
    await bootWith(unique);
    assert.equal(await templates(), 1, "the first boot builds one template");
    await bootWith(unique);
    assert.equal(await templates(), 1, "a second boot with the same migration set reuses the template");
    await bootWith(`${unique}\nCREATE TABLE changed_${process.pid} (id INTEGER PRIMARY KEY);`);
    assert.equal(await templates(), 2, "a changed migration file builds a new template");
  } finally {
    if (savedTmp === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = savedTmp;
    for (const dir of dirs) await rm(dir, { recursive: true, force: true });
    await rm(privateTmp, { recursive: true, force: true });
  }
});

test("migrationTemplate opens the template like runtime provisioning: WAL migrations work (#720)", async () => {
  for (const migrationTemplate of [false, true]) {
    const dir = await makeFixture();
    try {
      await writeFile(join(dir, "db", "migrations", "000_wal.sql"), "PRAGMA journal_mode=WAL;");
      const app = await bootTestApp(dir, { migrationTemplate });
      try {
        const mode = app.db.source().db.all<{ journal_mode: string }>("PRAGMA journal_mode");
        assert.equal(mode[0]?.journal_mode, "wal", `seeded DB is WAL (migrationTemplate=${migrationTemplate})`);
      } finally {
        await app.stop();
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }
});

test("buildMigrationTemplate builds from the hashed snapshot, never re-reading the app's files (#720)", async () => {
  const dir = await makeFixture();
  try {
    // The app's migration file on disk now differs from the snapshot (an edit landing mid-build).
    await writeFile(join(dir, "db", "migrations", "001_snap.sql"), "CREATE TABLE on_disk (id INTEGER);");
    const host = createTestHost({ cwd: dir, now: () => 0 }).host;
    const template = await buildMigrationTemplate(host, [
      { name: "001_snap.sql", sql: "CREATE TABLE from_snapshot (id INTEGER);" },
    ]);
    const db = await openSqliteSource(host, dirname(template), "template.db");
    try {
      const tables = db
        .all<{ name: string }>("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name")
        .map((r) => r.name);
      assert.ok(tables.includes("from_snapshot"), "the template holds the snapshotted schema");
      assert.ok(!tables.includes("on_disk"), "the template never re-read the edited file");
    } finally {
      db.close();
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("hasConnectionLocalEffect flags every connection-scoped statement class (#720)", () => {
  for (const sql of [
    "PRAGMA foreign_keys=ON;",
    "pragma main.cache_size = 10;",
    "CREATE TEMP TABLE t (x);",
    "CREATE TEMPORARY VIEW v AS SELECT 1;",
    "ATTACH DATABASE 'x.db' AS x;",
    "DETACH x;",
    // SQL comments are token separators: they must not hide a connection-local statement.
    "CREATE /* explanation */ TEMP TABLE scratch (x INTEGER);",
    "PRAGMA/* explanation */recursive_triggers=ON;",
    "CREATE -- explanation\nTEMPORARY TABLE t (x);",
    "SELECT 1;/**/ATTACH 'x.db' AS x;",
  ]) {
    assert.equal(hasConnectionLocalEffect(sql), true, sql);
  }
  for (const sql of [
    "PRAGMA journal_mode=WAL;",
    "PRAGMA /* c */ journal_mode=WAL;",
    "PRAGMA   journal_mode=WAL;",
    "CREATE TABLE t (x);",
    "CREATE TABLE t (x); -- PRAGMA foreign_keys=ON",
    "INSERT INTO t VALUES ('/* not a comment'); CREATE TABLE u (x); -- */",
  ]) {
    assert.equal(hasConnectionLocalEffect(sql), false, sql);
  }
});

for (const tempSql of [
  "CREATE TEMP TABLE scratch (x INTEGER);",
  "CREATE /* explanation */ TEMP TABLE scratch (x INTEGER);",
  "CREATE -- explanation\nTEMP TABLE scratch (x INTEGER);",
]) test(`migrationTemplate keeps connection-local migration effects identical to replay: ${JSON.stringify(tempSql)} (#720)`, async () => {
  for (const migrationTemplate of [false, true]) {
    const dir = await makeFixture();
    try {
      await writeFile(join(dir, "db", "migrations", "003_temp.sql"), tempSql);
      const app = await bootTestApp(dir, { migrationTemplate });
      try {
        const temp = app.db
          .source()
          .db.all<{ name: string }>("SELECT name FROM sqlite_temp_master WHERE type='table'");
        assert.deepEqual(temp.map((r) => r.name), ["scratch"], `TEMP table present (migrationTemplate=${migrationTemplate})`);
      } finally {
        await app.stop();
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }
});

test("migrationTemplate keeps a comment-separated PRAGMA identical to replay (#720)", async () => {
  for (const migrationTemplate of [false, true]) {
    const dir = await makeFixture();
    try {
      await writeFile(join(dir, "db", "migrations", "003_pragma.sql"), "PRAGMA/* explanation */recursive_triggers=ON;");
      const app = await bootTestApp(dir, { migrationTemplate });
      try {
        const rows = app.db.source().db.all<{ recursive_triggers: number }>("PRAGMA recursive_triggers");
        assert.equal(rows[0]?.recursive_triggers, 1, `recursive_triggers on (migrationTemplate=${migrationTemplate})`);
      } finally {
        await app.stop();
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }
});

/** A one-service-task process (with DI) whose task has job type `type`. */
function oneTaskProcess(type: string): { name: string; content: string; contentType: string } {
  return {
    name: `${type}.bpmn`,
    content: `<?xml version="1.0" encoding="UTF-8"?>
<definitions xmlns="http://www.omg.org/spec/BPMN/20100524/MODEL"
             xmlns:bpmndi="http://www.omg.org/spec/BPMN/20100524/DI"
             xmlns:dc="http://www.omg.org/spec/DD/20100524/DC"
             xmlns:di="http://www.omg.org/spec/DD/20100524/DI"
             xmlns:zeebe="http://camunda.org/schema/zeebe/1.0"
             targetNamespace="http://nanobpm/testkit">
  <process id="${type}" isExecutable="true">
    <startEvent id="s"/><sequenceFlow id="f" sourceRef="s" targetRef="t"/>
    <serviceTask id="t"><extensionElements><zeebe:taskDefinition type="${type}"/></extensionElements></serviceTask>
    <sequenceFlow id="f2" sourceRef="t" targetRef="e"/><endEvent id="e"/>
  </process>
  <bpmndi:BPMNDiagram id="diagram">
    <bpmndi:BPMNPlane id="plane" bpmnElement="${type}">
      <bpmndi:BPMNShape id="s_di" bpmnElement="s"><dc:Bounds x="150" y="100" width="36" height="36"/></bpmndi:BPMNShape>
      <bpmndi:BPMNShape id="t_di" bpmnElement="t"><dc:Bounds x="240" y="78" width="100" height="80"/></bpmndi:BPMNShape>
      <bpmndi:BPMNShape id="e_di" bpmnElement="e"><dc:Bounds x="400" y="100" width="36" height="36"/></bpmndi:BPMNShape>
      <bpmndi:BPMNEdge id="f_di" bpmnElement="f"><di:waypoint x="186" y="118"/><di:waypoint x="240" y="118"/></bpmndi:BPMNEdge>
      <bpmndi:BPMNEdge id="f2_di" bpmnElement="f2"><di:waypoint x="340" y="118"/><di:waypoint x="400" y="118"/></bpmndi:BPMNEdge>
    </bpmndi:BPMNPlane>
  </bpmndi:BPMNDiagram>
</definitions>`,
    contentType: "text/xml",
  };
}

const MODEL = (id: string) => `<?xml version="1.0" encoding="UTF-8"?>
<definitions xmlns="http://www.omg.org/spec/BPMN/20100524/MODEL" targetNamespace="http://nanobpm/testkit">
  <process id="${id}" isExecutable="true">
    <startEvent id="s"/>
    <sequenceFlow id="f" sourceRef="s" targetRef="e"/>
    <endEvent id="e"/>
  </process>
</definitions>`;

const DECISION = `<?xml version="1.0" encoding="UTF-8"?>
<definitions xmlns="https://www.omg.org/spec/DMN/20191111/MODEL/" id="perf-drd" name="perf" namespace="http://nanobpm/testkit">
  <decision id="perfDecision" name="perf">
    <decisionTable id="t">
      <input id="i"><inputExpression typeRef="string"><text>a</text></inputExpression></input>
      <output id="o" name="r" typeRef="string"/>
      <rule id="r1"><inputEntry id="ie"><text>-</text></inputEntry><outputEntry id="oe"><text>"x"</text></outputEntry></rule>
    </decisionTable>
  </decision>
</definitions>`;

test("deployResources parses an unchanged BPMN model once across engines; a changed one is re-parsed (#743)", async () => {
  const id = `perf_parse_${process.pid}_${Date.now()}`;
  const before = parsedModelParseCount();
  for (let boot = 0; boot < 3; boot++) {
    const engine = await createWasmEngineClient();
    try {
      await engine.deployResources([
        { name: "p.bpmn", content: MODEL(id), contentType: "text/xml" },
        { name: "d.dmn", content: DECISION, contentType: "text/xml" },
      ]);
      const { processInstanceKey } = await engine.createInstance({ processDefinitionId: id });
      const rows = await engine.searchProcessInstances({ processInstanceKeys: [processInstanceKey] });
      assert.equal(rows[0]?.state, "COMPLETED", `boot ${boot}: the shared parse deploys a runnable process`);
    } finally {
      await engine.close();
    }
  }
  assert.equal(parsedModelParseCount() - before, 1, "3 boots of an unchanged model parse it once");
  assert.equal(await parsedModelFor(MODEL(id)), await parsedModelFor(MODEL(id)), "same text, same parse");

  const changed = `${id}_v2`;
  const engine = await createWasmEngineClient();
  try {
    await engine.deployResources([{ name: "p.bpmn", content: MODEL(changed), contentType: "text/xml" }]);
    assert.equal(parsedModelParseCount() - before, 2, "a changed model is a cache miss and is re-parsed");
    const { processInstanceKey } = await engine.createInstance({ processDefinitionId: changed });
    assert.ok(processInstanceKey);
  } finally {
    await engine.close();
  }
});

test("a malformed BPMN model still fails deployResources and is not cached (#743)", async () => {
  const before = parsedModelParseCount();
  const engine = await createWasmEngineClient();
  try {
    await assert.rejects(
      engine.deployResources([{ name: "bad.bpmn", content: "<definitions/>", contentType: "text/xml" }]),
    );
    assert.equal(parsedModelParseCount(), before, "a failed parse is not counted as cached");
  } finally {
    await engine.close();
  }
});

test("parseUnretained clears the WASM-side parse cache after every parse, success or failure (#743)", () => {
  const calls: string[] = [];
  const parser = {
    parse(xml: string): string {
      calls.push(`parse:${xml}`);
      if (xml === "bad") throw new Error("parse error");
      return `handle:${xml}`;
    },
    clearCache(): void {
      calls.push("clear");
    },
  };
  assert.equal(parseUnretained(parser, "ok"), "handle:ok");
  assert.throws(() => parseUnretained(parser, "bad"), /parse error/);
  assert.deepEqual(calls, ["parse:ok", "clear", "parse:bad", "clear"]);
});

test("a namespace-free DMN document deployed as generic XML keeps the engine's text-deploy DMN fallback (#743)", async () => {
  // No DMN namespace and no `.dmn` extension: only the engine's own BPMN→DMN text fallback can
  // recognise it, so a failed shared BPMN parse must fall back to the text deploy, not reject.
  const bare = DECISION.replace(' xmlns="https://www.omg.org/spec/DMN/20191111/MODEL/"', "");
  assert.ok(!bare.includes("omg.org/spec/DMN/"));
  const engine = await createWasmEngineClient();
  try {
    const res = await engine.deployResources([{ name: "decision.xml", content: bare, contentType: "text/xml" }]);
    assert.equal(res.deployed, 1);
  } finally {
    await engine.close();
  }
});
