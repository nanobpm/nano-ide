// Feature + drift coverage for the agent-components pack.
//
// Defect classes guarded:
// - generated-artifact drift: components/*.json must equal what the catalog
//   builds (one source of truth: src/catalog.ts + src/envelope.ts);
// - manifest drift: nano-ide.ext.json components[] must list exactly the catalog;
// - schema drift: every template validates against the element-template schema
//   version the console's modeler pins;
// - envelope drift: every header key lives under the reserved namespace, no
//   per-instance input target contains a dot (a dotted target nests the variable
//   and the worker never sees it), and the result mapping never references the
//   dotted result key (FEEL would read it as member access → null).
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";
import { Ajv } from "ajv";
import { CATALOG, JOB_TYPE_PATTERN, SCHEMA_URL, SCHEMA_VERSION, buildTemplate, componentPath, serialize } from "./catalog.ts";
import { AGENT_RESULT_KEY, AGENT_TASK_NS, HEADER, PROPERTY, RESULT_FIELDS, TOOLCHAINS } from "./envelope.ts";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const read = (rel: string): string => readFileSync(join(root, rel), "utf8");
const readJson = (rel: string): any => JSON.parse(read(rel));
const require = createRequire(import.meta.url);

const templates = CATALOG.map((def) => ({ def, tmpl: readJson(componentPath(def)) }));
const props = (t: any): any[] => t.properties ?? [];

test("committed components/*.json are exactly what the catalog generates (run `npm run gen`)", () => {
  for (const def of CATALOG) {
    assert.equal(read(componentPath(def)), serialize(buildTemplate(def)), `${componentPath(def)} drifted`);
  }
  const onDisk = readdirSync(join(root, "components")).sort();
  assert.deepEqual(onDisk, CATALOG.map((d) => `${d.slug}.json`).sort(), "stray or missing template files");
});

test("manifest declares exactly the catalog's components", () => {
  const m = readJson("nano-ide.ext.json");
  assert.equal(m.id, "nano-ide-components-agents");
  assert.deepEqual(m.components, CATALOG.map(componentPath));
  const pkg = readJson("package.json");
  assert.ok(pkg.files.includes("components") && pkg.files.includes("nano-ide.ext.json"), "published files");
});

test("the schema pin matches the installed schema package", () => {
  const pkg = readJson("package.json");
  assert.equal(pkg.devDependencies["@camunda/zeebe-element-templates-json-schema"], SCHEMA_VERSION);
  for (const { tmpl } of templates) assert.equal(tmpl.$schema, SCHEMA_URL);
});

test("every template validates against the pinned element-template schema", () => {
  const schema = require("@camunda/zeebe-element-templates-json-schema/resources/schema.json");
  // The schema carries ajv-errors `errorMessage` keywords; non-strict ignores them.
  const validate = new Ajv({ strict: false, allErrors: true }).compile(schema);
  for (const { def, tmpl } of templates) {
    const ok = validate(tmpl);
    assert.ok(ok, `${def.slug}: ${JSON.stringify(validate.errors, null, 2)}`);
  }
});

test("a schema-invalid template is rejected (the validator is live)", () => {
  const schema = require("@camunda/zeebe-element-templates-json-schema/resources/schema.json");
  const validate = new Ajv({ strict: false }).compile(schema);
  const bad = JSON.parse('{"name":"x","id":"x","appliesTo":["bpmn:Task"],"properties":[{"type":"Hidden","value":"a","binding":{"type":"zeebe:nope"}}]}');
  assert.equal(validate(bad), false);
});

test("ids are unique, namespaced and in the Agents palette group with an icon", () => {
  const ids = templates.map(({ tmpl }) => tmpl.id);
  assert.equal(new Set(ids).size, ids.length);
  for (const { tmpl } of templates) {
    assert.match(tmpl.id, /^io\.nanobpm\.agents\./);
    assert.equal(tmpl.category.name, "Agents");
    assert.match(tmpl.icon.contents, /^data:image\/svg\+xml,/);
    assert.equal(tmpl.elementType.value, "bpmn:ServiceTask");
  }
});

test("every job type is on the worker's rank×capability matrix", () => {
  const re = new RegExp(JOB_TYPE_PATTERN);
  for (const { def, tmpl } of templates) {
    const td = props(tmpl).find((p) => p.binding.type === "zeebe:taskDefinition:type");
    assert.ok(td, `${def.slug}: no task type`);
    assert.match(td.value, re, `${def.slug}: ${td.value}`);
    for (const c of td.choices ?? []) assert.match(c.value, re);
  }
  for (const t of ["senior", "senior:code-review", "senior:a+b-c"]) assert.match(t, re);
  for (const t of ["boss", "senior:", "Senior:x", "senior:a+"]) assert.doesNotMatch(t, re);
});

test("envelope bindings use the worker's reserved names", () => {
  const headerKeys = new Set<string>(Object.values(HEADER));
  for (const { def, tmpl } of templates) {
    for (const p of props(tmpl)) {
      const b = p.binding;
      if (b.type === "zeebe:taskHeader") {
        assert.ok(b.key.startsWith(`${AGENT_TASK_NS}.`), `${def.slug}: ${b.key}`);
        assert.ok(headerKeys.has(b.key), `${def.slug}: unknown header ${b.key}`);
      }
      if (b.type === "zeebe:input") {
        assert.ok(!b.name.includes("."), `${def.slug}: dotted input target ${b.name} would nest, not reach the envelope`);
      }
      if (b.type === "zeebe:output") {
        assert.ok(!b.source.includes(AGENT_RESULT_KEY), `${def.slug}: FEEL cannot address ${AGENT_RESULT_KEY}`);
        for (const f of RESULT_FIELDS) assert.ok(b.source.includes(`${f}: ${f}`), `${def.slug}: result field ${f}`);
      }
    }
    const tc = props(tmpl).find((p) => p.binding.key === HEADER.toolchain);
    assert.deepEqual(tc.choices.map((c: any) => c.value), [...TOOLCHAINS]);
    const img = props(tmpl).find((p) => p.binding.key === HEADER.image);
    assert.equal(img.group, "advanced");
    assert.equal(img.optional, true);
  }
});

test("only the decider component is a decide-protocol task; curated stacks preselect their toolchain", () => {
  for (const { def, tmpl } of templates) {
    const proto = props(tmpl).find((p) => p.binding.type === "zeebe:property" && p.binding.name === PROPERTY.protocol);
    assert.equal(proto?.value === "decide", def.decide === true, def.slug);
    const tc = props(tmpl).find((p) => p.binding.key === HEADER.toolchain);
    assert.equal(tc.value, def.toolchain ?? "generalist", def.slug);
  }
});

test("repository url is optional so an unset field never emits a blank url (worker fails closed on it)", () => {
  for (const { tmpl } of templates) {
    const url = props(tmpl).find((p) => p.binding.key === HEADER.repositoryUrl);
    assert.equal(url.optional, true);
    assert.equal(url.value, undefined);
  }
});
