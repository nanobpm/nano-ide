import { test } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { parseSpec, unresolvedLocalRefs } from "./spec.ts";
import { OAS_31_DIALECT_SCHEMAS } from "./oas-schemas.ts";
import { specIssues, specStructureIssues } from "./validate.ts";

/** A one-operation spec, with `op` / `extra` spliced in as JSON (which is valid YAML). */
function spec(version: string, op: object = {}, extra: object = {}): ReturnType<typeof parseSpec> {
  return parseSpec(
    JSON.stringify({
      openapi: version,
      info: { title: "t", version: "1" },
      paths: { "/a/{id}": { get: { operationId: "a", responses: { "200": { description: "ok" } }, ...op } } },
      ...extra,
    }),
  );
}
const withSchema = (version: string, schema: unknown, extra: object = {}) =>
  spec(version, { responses: { "200": { description: "ok", content: { "application/json": { schema } } } } }, extra);

const OP = "#/paths/~1a~1{id}/get";
const SCHEMA = `${OP}/responses/200/content/application~1json/schema`;
const messages = (doc: ReturnType<typeof parseSpec>) => specStructureIssues(doc).map((i) => i.message);

for (const version of ["3.0.3", "3.1.0"]) {
  test(`${version}: each structural defect is one issue at its own location`, () => {
    assert.deepEqual(messages(spec(version)), []);
    assert.deepEqual(messages(spec(version, {}, { info: { title: "t" } })), [
      '#/info: Instance does not have required property "version"',
    ]);
    assert.deepEqual(messages(spec(version, { respnses: {} })), [`${OP}/respnses: unexpected property`]);
    assert.deepEqual(messages(spec(version, { responses: { "200": {} } })), [
      `${OP}/responses/200: Instance does not have required property "description"`,
    ]);
    const [param, ...rest] = specStructureIssues(
      spec(version, { parameters: [{ name: "q", in: "qurey", explode: true, schema: { type: "string" } }] }),
    );
    assert.deepEqual(rest, []);
    assert.equal(param.location, `${OP}/parameters/0/in`);
    for (const value of ["path", "query", "header", "cookie"]) assert.ok(param.message.includes(`"${value}"`), param.message);
  });

  test(`${version}: a security scheme is checked against the type it declares`, () => {
    const scheme = (s: object) => messages(spec(version, {}, { components: { securitySchemes: { s } } }));
    assert.deepEqual(scheme({ type: "apiKey", in: "header", name: "k", "x-nano-secret-env": "K" }), []);
    assert.deepEqual(scheme({ type: "apiKey", in: "header" }), [
      '#/components/securitySchemes/s: Instance does not have required property "name"',
    ]);
  });

  test(`${version}: Schema Objects are checked too`, () => {
    const issues = specStructureIssues(
      withSchema(version, { type: "strnig", properties: { x: { type: "string", minLength: "1" } } }),
    );
    assert.deepEqual(issues.map((i) => i.location).sort(), [`${SCHEMA}/properties/x/minLength`, `${SCHEMA}/type`]);
    assert.ok(issues.every((i) => i.rule === "invalid-structure"));
  });

  test(`${version}: format is not asserted, so a pattern the runtime accepts passes`, () => {
    assert.deepEqual(messages(withSchema(version, { type: "string", pattern: "^[a-z]+\\-[0-9]+$" })), []);
  });
}

test("each dialect's own idioms are valid in that dialect only", () => {
  const nullable30 = { type: "string", nullable: true };
  const nullable31 = { type: ["string", "null"] };
  assert.deepEqual(messages(withSchema("3.0.3", nullable30)), []);
  assert.deepEqual(messages(withSchema("3.1.0", nullable31)), []);
  assert.equal(specStructureIssues(withSchema("3.0.3", nullable31))[0]?.location, `${SCHEMA}/type`);
});

test("a 3.1 document may declare another JSON Schema dialect", () => {
  const draft04 = { type: "number", minimum: 1, exclusiveMinimum: true };
  const dialect = "http://json-schema.org/draft-04/schema#";
  assert.equal(specStructureIssues(withSchema("3.1.0", draft04))[0]?.location, `${SCHEMA}/exclusiveMinimum`);
  assert.deepEqual(messages(withSchema("3.1.0", { $schema: dialect, ...draft04 })), []);
  assert.deepEqual(messages(withSchema("3.1.0", draft04, { jsonSchemaDialect: dialect })), []);
  for (const known of ["https://json-schema.org/draft/2020-12/schema", "https://spec.openapis.org/oas/3.1/dialect/base"]) {
    assert.deepEqual(messages(withSchema("3.1.0", { type: "string" }, { jsonSchemaDialect: known })), []);
    assert.equal(specStructureIssues(withSchema("3.1.0", draft04, { jsonSchemaDialect: known })).length, 1);
  }
});

test("a missing or unsupported openapi version is reported", () => {
  for (const text of ["{}", "swagger: '2.0'", "openapi: 2.0.0", "openapi: 3.2.0", "openapi: 3.10.0"]) {
    assert.deepEqual(specStructureIssues(parseSpec(text)).map((i) => i.location), ["#/openapi"], text);
  }
});

test("specIssues reports structure and coherence findings together", () => {
  const doc = withSchema("3.1.0", { $ref: "#/components/schemas/Gone" }, { info: { title: "t" } });
  const rules = specIssues(doc).map((i) => i.rule);
  assert.ok(rules.includes("invalid-structure"), rules.join());
  assert.ok(rules.includes("unresolved-ref"), rules.join());
  assert.ok(rules.includes("undeclared-path-param"), rules.join());
});

test("a self-containing YAML alias is a finding, not a crash", () => {
  const doc = parseSpec("openapi: 3.0.3\ninfo: { title: t, version: '1' }\npaths: {}\ncomponents:\n  schemas:\n    A: &a\n      properties: { self: *a }\n");
  assert.ok(specIssues(doc).length > 0);
});

test("unresolvedLocalRefs reports a dangling $ref wherever a reference may appear", () => {
  const gone = { $ref: "#/components/x/Gone" };
  const doc = parseSpec(
    JSON.stringify({
      openapi: "3.1.0",
      paths: {
        "/a": {
          parameters: [gone],
          trace: { responses: { default: gone } },
          post: {
            requestBody: gone,
            callbacks: { cb: { "{$request.body#/url}": { post: { requestBody: gone } } }, ref: gone },
            responses: {
              "200": {
                headers: { H: gone },
                links: { L: gone },
                content: { "a/b": { schema: { items: { anyOf: [{}, gone] } }, examples: { e: gone }, encoding: { p: { headers: { H: gone } } } } },
              },
            },
          },
        },
      },
      webhooks: { w: gone },
      components: {
        // Author-chosen names that look like keywords are still names.
        schemas: { example: gone, default: { properties: { enum: gone, "x-y": gone }, additionalProperties: gone } },
        securitySchemes: { s: gone },
      },
    }),
  );
  const post = "#/paths/~1a/post";
  const media = `${post}/responses/200/content/a~1b`;
  assert.deepEqual(
    unresolvedLocalRefs(doc).map((r) => r.location).sort(),
    [
      "#/paths/~1a/parameters/0",
      "#/paths/~1a/trace/responses/default",
      `${post}/requestBody`,
      `${post}/callbacks/cb/{$request.body#~1url}/post/requestBody`,
      `${post}/callbacks/ref`,
      `${post}/responses/200/headers/H`,
      `${post}/responses/200/links/L`,
      `${media}/schema/items/anyOf/1`,
      `${media}/examples/e`,
      `${media}/encoding/p/headers/H`,
      "#/webhooks/w",
      "#/components/schemas/example",
      "#/components/schemas/default/properties/enum",
      "#/components/schemas/default/properties/x-y",
      "#/components/schemas/default/additionalProperties",
      "#/components/securitySchemes/s",
    ].map((l) => `${l}/$ref`).sort(),
  );
});

test("unresolvedLocalRefs accepts every resolvable form and ignores literal data", () => {
  const literal = { $ref: "#/not/a/reference" };
  const refs = [
    "#",
    "#/components/schemas/A",
    "#/components/schemas/A/allOf/0",
    "#/components/schemas/with~1slash",
    "#/components/schemas/with%20space",
    "#/paths/~1a/get",
    "#anchored",
    "other.yaml#/Gone",
    "https://example.com/s.json",
  ];
  const doc = parseSpec(
    JSON.stringify({
      openapi: "3.1.0",
      paths: { "/a": { get: { "x-note": literal } }, "x-ext": literal },
      components: {
        examples: { e: { value: literal } },
        schemas: {
          A: { allOf: [{ $anchor: "anchored" }], example: literal, examples: [literal], default: literal, const: literal, enum: [literal] },
          "with/slash": {},
          "with space": {},
          Resource: { $id: "https://example.com/r", $defs: { Inner: {} }, properties: { p: { $ref: "#/$defs/Inner" }, q: { $ref: "#/components/schemas/A" } } },
          Refs: { anyOf: refs.map(($ref) => ({ $ref })) },
        },
      },
    }),
  );
  assert.deepEqual(unresolvedLocalRefs(doc), []);
});

test("unresolvedLocalRefs rejects near misses", () => {
  const refs = ["#/components/schemas/a", "#/components/schemas/A/allOf/1", "#/components/schemas/A/allOf/length", "#/components/schemas/toString", "#nope", "#/%zz"];
  const doc = parseSpec(JSON.stringify({ openapi: "3.1.0", components: { schemas: { A: { allOf: [{}] }, Refs: { anyOf: refs.map(($ref) => ({ $ref })) } } } }));
  assert.deepEqual(unresolvedLocalRefs(doc).map((r) => r.ref), refs);
});

test("unresolvedLocalRefs looks inside every keyword the 3.1 meta-schema defines as holding schemas", () => {
  const gone = { $ref: "#/gone" };
  const keywords = OAS_31_DIALECT_SCHEMAS.flatMap((s) => Object.entries<unknown>(s.properties ?? {}))
    .filter(([, value]) => /"\$dynamicRef":"#meta"|#\/\$defs\/schemaArray/.test(JSON.stringify(value)))
    .map(([keyword]) => keyword);
  for (const known of ["properties", "allOf", "not", "contentSchema", "definitions", "dependencies"]) assert.ok(keywords.includes(known), known);
  // The keyword takes a schema, a list or a map of them: try each form.
  const missed = keywords.filter((keyword) =>
    [gone, [gone], { a: gone }].every((value) => unresolvedLocalRefs(withSchema("3.1.0", { [keyword]: value })).every((r) => !r.location.startsWith(`${SCHEMA}/${keyword}/`))),
  );
  assert.deepEqual(missed, []);
});

test("legacy definitions and dependencies hold anchors, and a property-name dependency is not a schema", () => {
  const legacy = {
    $id: "https://example.com/legacy",
    definitions: { B: { $anchor: "b" } },
    dependencies: { x: { $anchor: "x" }, y: ["x"] },
    properties: { b: { $ref: "#b" }, x: { $ref: "#x" } },
  };
  const doc = withSchema("3.1.0", legacy);
  assert.deepEqual(messages(doc), []);
  assert.deepEqual(unresolvedLocalRefs(doc), []);
});

test("the ignored siblings of a Reference Object are not checked", () => {
  const good = { $ref: "#/components/x" };
  const gone = { $ref: "#/gone" };
  const media = { "a/b": { schema: gone } };
  const reference = (siblings: object) => ({ ...good, ...siblings });
  const components = {
    x: {},
    parameters: { p: reference({ schema: gone }) },
    headers: { h: reference({ content: media }) },
    requestBodies: { b: reference({ content: media }) },
    responses: { r: reference({ content: media, headers: { h: gone } }) },
    callbacks: { c: reference({ "{$url}": { post: { requestBody: gone } } }) },
    schemas: { s: reference({ properties: { p: gone } }) },
  };
  const found = (version: string, extra: object) => unresolvedLocalRefs(spec(version, {}, extra)).map((r) => r.location);
  assert.deepEqual(found("3.0.3", { components }), []);
  // In 3.1 a Schema Object applies its siblings; a Path Item is never a Reference Object.
  assert.deepEqual(found("3.1.0", { components }), ["#/components/schemas/s/properties/p/$ref"]);
  for (const version of ["3.0.3", "3.1.0"]) {
    assert.deepEqual(found(version, { components: { x: {} }, paths: { "/a": reference({ parameters: [gone] }) } }), ["#/paths/~1a/parameters/0/$ref"]);
  }
  // The reference itself is still checked.
  assert.deepEqual(found("3.0.3", { components: { parameters: { p: { ...gone, schema: gone } } } }), ["#/components/parameters/p/$ref"]);
});

// ADR 0059: an editor runs the same gate in a browser.
test("the document gate stays browser-safe", async () => {
  for (const file of ["spec.ts", "validate.ts", "oas-schemas.ts"]) {
    const imports = [...(await readFile(new URL(file, import.meta.url), "utf8")).matchAll(/^import .* from "([^"]+)";/gm)].map((m) => m[1]);
    const allowed = ["yaml", "@cfworker/json-schema", "./spec.ts", "./oas-schemas.ts"];
    assert.deepEqual(imports.filter((i) => !allowed.includes(i)), [], file);
  }
});
