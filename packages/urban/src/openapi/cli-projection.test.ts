import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  collectCliProjection,
  collectOperations,
  effectiveCliAudience,
  type OpenApiDoc,
  parseCliExtension,
  parseSpec,
} from "./spec.ts";

const HERE = dirname(fileURLToPath(import.meta.url));
const FIXTURE = resolve(HERE, "cli-projection.fixture.yaml");
const SNAPSHOT = resolve(HERE, "cli-projection.snapshot.json");

test("parseCliExtension: absent → undefined", () => {
  assert.equal(parseCliExtension(undefined), undefined);
});

test("parseCliExtension: minimal command form normalises optional keys", () => {
  assert.deepEqual(parseCliExtension({ command: ["start", "feature"] }), {
    command: ["start", "feature"],
    exclude: false,
    positional: [],
    aliases: [],
  });
});

test("parseCliExtension: full form", () => {
  assert.deepEqual(
    parseCliExtension({
      command: ["start", "feature"],
      exclude: false,
      audience: "operator",
      positional: ["issue"],
      aliases: [["feature", "start"]],
    }),
    {
      command: ["start", "feature"],
      exclude: false,
      audience: "operator",
      positional: ["issue"],
      aliases: [["feature", "start"]],
    },
  );
});

test("parseCliExtension: exclude: true makes command optional", () => {
  assert.deepEqual(parseCliExtension({ exclude: true }), { command: [], exclude: true, positional: [], aliases: [] });
});

test("parseCliExtension: table columns accept dotted paths and { path, header } objects, normalised", () => {
  assert.deepEqual(
    parseCliExtension({
      command: ["status"],
      table: { columns: ["prKey", "merge.effective", { path: "openEscalation.kind", header: "Escalation" }, { path: "updatedAt" }] },
    }),
    {
      command: ["status"],
      exclude: false,
      positional: [],
      aliases: [],
      table: {
        columns: [
          { path: "prKey" },
          { path: "merge.effective" },
          { path: "openEscalation.kind", header: "Escalation" },
          { path: "updatedAt" },
        ],
      },
    },
  );
});

test("collectOperations exposes x-cli.table on op.cli", () => {
  const ops = collectOperations(
    docWith({ "/s": { operationId: "s", "x-cli": { command: ["status"], table: { columns: ["a.b"] } } } }),
  );
  assert.deepEqual(ops[0].cli?.table, { columns: [{ path: "a.b" }] });
});

const errors: [string, unknown, RegExp][] = [
  ["non-object table", { command: ["a"], table: ["x"] }, /^Error: w\.table: must be an object/],
  ["unknown table key", { command: ["a"], table: { columns: ["x"], sort: "x" } }, /^Error: w\.table: unknown key "sort"/],
  ["missing columns", { command: ["a"], table: {} }, /^Error: w\.table\.columns: must be a non-empty array/],
  ["empty columns", { command: ["a"], table: { columns: [] } }, /^Error: w\.table\.columns: must be a non-empty array/],
  ["bad column path", { command: ["a"], table: { columns: ["a..b"] } }, /^Error: w\.table\.columns\[0\]: "a\.\.b" is not a dotted path/],
  ["non-string column", { command: ["a"], table: { columns: [1] } }, /^Error: w\.table\.columns\[0\]: 1 is not a dotted path/],
  ["object column bad path", { command: ["a"], table: { columns: [{ path: "" }] } }, /^Error: w\.table\.columns\[0\]\.path: "" is not a dotted path/],
  ["object column bad header", { command: ["a"], table: { columns: [{ path: "x", header: 3 }] } }, /^Error: w\.table\.columns\[0\]\.header: must be a non-empty string/],
  ["object column unknown key", { command: ["a"], table: { columns: [{ path: "x", width: 3 }] } }, /^Error: w\.table\.columns\[0\]: unknown key "width"/],
  ["duplicate column", { command: ["a"], table: { columns: ["x", { path: "x" }] } }, /^Error: w\.table\.columns: duplicate path "x"/],
  ["non-object", ["start"], /^Error: w: must be an object/],
  ["unknown key", { command: ["a"], verb: "x" }, /^Error: w: unknown key "verb"/],
  ["missing command", {}, /^Error: w\.command: must be a non-empty array/],
  ["empty command", { command: [] }, /^Error: w\.command: must be a non-empty array/],
  ["string command", { command: "start" }, /^Error: w\.command: must be a non-empty array/],
  ["non-kebab word", { command: ["start", "deliveryGraph"] }, /^Error: w\.command\[1\]: "deliveryGraph" is not a kebab-case word/],
  ["empty word", { command: [""] }, /^Error: w\.command\[0\]: "" is not a kebab-case word/],
  ["non-string word", { command: [1] }, /^Error: w\.command\[0\]: 1 is not a kebab-case word/],
  ["non-boolean exclude", { command: ["a"], exclude: "yes" }, /^Error: w\.exclude: must be a boolean/],
  ["unknown audience", { command: ["a"], audience: "admin" }, /^Error: w\.audience: "admin" is not one of: operator/],
  ["non-array positional", { command: ["a"], positional: "issue" }, /^Error: w\.positional: must be an array/],
  ["empty positional", { command: ["a"], positional: [""] }, /^Error: w\.positional\[0\]: must be a non-empty string/],
  ["duplicate positional", { command: ["a"], positional: ["x", "x"] }, /^Error: w\.positional: duplicate field "x"/],
  ["non-string positional", { command: ["a"], positional: [1] }, /^Error: w\.positional\[0\]: must be a non-empty string/],
  ["variadic marker on a non-last positional", { command: ["a"], positional: ["xs...", "y"] }, /^Error: w\.positional\[0\]: the variadic marker "\.\.\." is only allowed on the last positional/],
  ["bare variadic marker", { command: ["a"], positional: ["..."] }, /^Error: w\.positional\[0\]: must be a non-empty string/],
  ["duplicate positional via variadic", { command: ["a"], positional: ["x", "x..."] }, /^Error: w\.positional: duplicate field "x"/],
  ["non-array aliases", { command: ["a"], aliases: "b" }, /^Error: w\.aliases: must be an array of command word arrays/],
  ["non-array alias element", { command: ["a"], aliases: ["b"] }, /^Error: w\.aliases\[0\]: must be a non-empty array/],
  ["non-kebab alias", { command: ["a"], aliases: [["B"]] }, /^Error: w\.aliases\[0\]\[0\]: "B" is not a kebab-case word/],
];
for (const [name, ext, re] of errors) {
  test(`parseCliExtension rejects ${name} with a path-qualified error`, () => {
    assert.throws(() => parseCliExtension(ext, "w"), re);
  });
}

function docWith(ops: Record<string, Record<string, unknown>>): OpenApiDoc {
  const paths: Record<string, unknown> = {};
  for (const [path, op] of Object.entries(ops)) paths[path] = { post: { responses: {}, ...op } };
  return JSON.parse(JSON.stringify({ openapi: "3.1.0", info: { title: "t", version: "0" }, paths }));
}

test("collectOperations exposes the parsed x-cli as `cli` and errors are path-qualified", () => {
  const ops = collectOperations(docWith({ "/a": { operationId: "a", "x-cli": { command: ["do", "a"] } } }));
  assert.deepEqual(ops[0].cli?.command, ["do", "a"]);
  assert.throws(
    () => collectOperations(docWith({ "/a": { operationId: "a", "x-cli": { command: ["Do"] } } })),
    /^Error: paths\.\/a\.post\.x-cli\.command\[0\]/,
  );
  assert.equal(collectOperations(docWith({ "/b": { operationId: "b" } }))[0].cli, undefined);
});

test("collectOperations rejects duplicate command paths across operations", () => {
  assert.throws(
    () =>
      collectOperations(
        docWith({
          "/a": { operationId: "a", "x-cli": { command: ["start", "feature"] } },
          "/b": { operationId: "b", "x-cli": { command: ["start", "feature"] } },
        }),
      ),
    /paths\.\/b\.post\.x-cli\.command: duplicate command path "start feature" \(already declared at paths\.\/a\.post\.x-cli\.command\)/,
  );
});

test("an alias colliding with another operation's command is a duplicate", () => {
  assert.throws(
    () =>
      collectOperations(
        docWith({
          "/a": { operationId: "a", "x-cli": { command: ["start", "feature"] } },
          "/b": { operationId: "b", "x-cli": { command: ["go"], aliases: [["start", "feature"]] } },
        }),
      ),
    /paths\.\/b\.post\.x-cli\.aliases\[0\]: duplicate command path "start feature"/,
  );
});

test("excluded operations do not claim command paths", () => {
  const ops = collectOperations(
    docWith({
      "/a": { operationId: "a", "x-cli": { command: ["x"], exclude: true } },
      "/b": { operationId: "b", "x-cli": { command: ["x"] } },
    }),
  );
  assert.equal(ops.length, 2);
});

test("effectiveCliAudience: x-mcp-excluded without x-cli defaults to operator; x-cli wins", () => {
  const none = { exclude: false, command: ["a"], positional: [], aliases: [] };
  assert.equal(effectiveCliAudience({ mcpExcluded: true }), "operator");
  assert.equal(effectiveCliAudience({ mcpExcluded: false }), undefined);
  assert.equal(effectiveCliAudience({ mcpExcluded: true, cli: none }), undefined);
  assert.equal(effectiveCliAudience({ mcpExcluded: false, cli: { ...none, audience: "operator" } }), "operator");
});

test("CLI projection of the fixture matches the committed snapshot", () => {
  const current = `${JSON.stringify(collectCliProjection(parseSpec(readFileSync(FIXTURE, "utf8"))), null, 2)}\n`;
  if (process.env.UPDATE_CLI_SNAPSHOT === "1") writeFileSync(SNAPSHOT, current);
  assert.equal(current, readFileSync(SNAPSHOT, "utf8"), "regenerate with UPDATE_CLI_SNAPSHOT=1 and review the diff");
});

test("parseCliExtension: a trailing `...` marks the last positional variadic", () => {
  assert.deepEqual(parseCliExtension({ command: ["start", "batch"], positional: ["mode", "issues..."] }), {
    command: ["start", "batch"],
    exclude: false,
    positional: ["mode", "issues"],
    variadic: true,
    aliases: [],
  });
});

function variadicDoc(issuesSchema: unknown): OpenApiDoc {
  return docWith({
    "/batch": {
      operationId: "batch",
      "x-cli": { command: ["start", "batch"], positional: ["issues..."] },
      requestBody: {
        content: { "application/json": { schema: { type: "object", properties: { issues: issuesSchema } } } },
      },
    },
  });
}

test("collectOperations accepts a variadic positional bound to an array body field", () => {
  const ops = collectOperations(variadicDoc({ type: "array", items: { type: "string" } }));
  assert.equal(ops[0].cli?.variadic, true);
  assert.deepEqual(ops[0].cli?.positional, ["issues"]);
});

test("collectOperations resolves a $ref'd array field for a variadic positional", () => {
  const doc = variadicDoc({ $ref: "#/components/schemas/Issues" });
  doc.components = JSON.parse(JSON.stringify({ schemas: { Issues: { type: "array", items: { type: "string" } } } }));
  assert.equal(collectOperations(doc)[0].cli?.variadic, true);
});

test("collectOperations rejects a variadic positional on a non-array field", () => {
  assert.throws(
    () => collectOperations(variadicDoc({ type: "string" })),
    /^Error: paths\.\/batch\.post\.x-cli\.positional\[0\]: variadic positional "issues" must bind a request-body field of type array/,
  );
});

test("collectOperations rejects a variadic positional with no matching body field", () => {
  assert.throws(
    () => collectOperations(docWith({ "/b": { operationId: "b", "x-cli": { command: ["b"], positional: ["xs..."] } } })),
    /^Error: paths\.\/b\.post\.x-cli\.positional\[0\]: variadic positional "xs" must bind a request-body field of type array/,
  );
});

/** `variadicDoc` with a whole request-body schema, optional components and extra operation keys. */
function variadicBodyDoc(body: unknown, schemas: Record<string, unknown> = {}, extra: Record<string, unknown> = {}): OpenApiDoc {
  const doc = docWith({
    "/batch": {
      operationId: "batch",
      "x-cli": { command: ["start", "batch"], positional: ["issues..."] },
      requestBody: { content: { "application/json": { schema: body } } },
      ...extra,
    },
  });
  doc.components = JSON.parse(JSON.stringify({ schemas }));
  return doc;
}

const NODE = { type: "object", properties: { child: { $ref: "#/components/schemas/Node" } } };
const STRINGS = { type: "array", items: { type: "string" } };
const mcpOff = { "x-mcp": false };

const accepted: [string, OpenApiDoc][] = [
  [
    "an unrelated recursive property on an x-mcp-excluded op",
    variadicBodyDoc({ type: "object", properties: { issues: STRINGS, tree: { $ref: "#/components/schemas/Node" } } }, { Node: NODE }, mcpOff),
  ],
  [
    "an unrelated dangling property on an x-mcp-excluded op",
    variadicBodyDoc({ type: "object", properties: { issues: STRINGS, gone: { $ref: "#/components/schemas/Gone" } } }, {}, mcpOff),
  ],
  [
    "recursive array items on an x-mcp-excluded op",
    variadicBodyDoc(
      { type: "object", properties: { issues: { type: "array", items: { $ref: "#/components/schemas/Node" } } } },
      { Node: NODE },
      mcpOff,
    ),
  ],
  [
    "a self-referential allOf body on an x-mcp-excluded op",
    variadicBodyDoc(
      { $ref: "#/components/schemas/Body" },
      { Body: { properties: { issues: STRINGS }, allOf: [{ $ref: "#/components/schemas/Body" }] } },
      mcpOff,
    ),
  ],
  ["a field declared in an allOf member", variadicBodyDoc({ allOf: [{ type: "object", properties: { issues: STRINGS } }] })],
  [
    "a field declared in a nested, $ref'd allOf member",
    variadicBodyDoc(
      { allOf: [{ type: "object", properties: { planOnly: { type: "boolean" } } }, { allOf: [{ $ref: "#/components/schemas/Batch" }] }] },
      { Batch: { type: "object", properties: { issues: STRINGS } } },
    ),
  ],
  [
    "a field whose own schema is an allOf over an array",
    variadicBodyDoc({ type: "object", properties: { issues: { allOf: [STRINGS, { minItems: 1 }] } } }),
  ],
  [
    "a field refined without a type by another allOf member",
    variadicBodyDoc({ properties: { issues: { minItems: 1 } }, allOf: [{ properties: { issues: STRINGS } }] }),
  ],
  [
    "a declared field typed by another allOf member's additionalProperties",
    variadicBodyDoc({ allOf: [{ properties: { issues: {} } }, { additionalProperties: STRINGS }] }),
  ],
  ["a nullable array field", variadicBodyDoc({ properties: { issues: { type: ["array", "null"], items: { type: "string" } } } })],
];
for (const [name, doc] of accepted) {
  test(`collectOperations accepts a variadic positional with ${name}`, () => {
    assert.equal(collectOperations(doc)[0].cli?.variadic, true);
  });
}

const rejected: [string, OpenApiDoc][] = [
  [
    "is given conflicting types across allOf members",
    variadicBodyDoc({ allOf: [{ properties: { issues: STRINGS } }, { properties: { issues: { type: "string" } } }] }),
  ],
  [
    "is forbidden by a closed allOf member",
    variadicBodyDoc({
      allOf: [{ properties: { issues: STRINGS } }, { properties: { planOnly: { type: "boolean" } }, additionalProperties: false }],
    }),
  ],
  [
    "contradicts another allOf member's additionalProperties schema",
    variadicBodyDoc({ allOf: [{ properties: { issues: STRINGS } }, { additionalProperties: { type: "string" } }] }),
  ],
  ["is only covered by additionalProperties", variadicBodyDoc({ type: "object", additionalProperties: STRINGS })],
  ["is a cyclic $ref", variadicBodyDoc({ properties: { issues: { $ref: "#/components/schemas/C" } } }, { C: { $ref: "#/components/schemas/C" } }, mcpOff)],
  ["sits in a non-object body", variadicBodyDoc({ type: "string", properties: { issues: STRINGS } })],
  ["sits in a body with a non-object allOf member", variadicBodyDoc({ properties: { issues: STRINGS }, allOf: [{ type: "string" }] })],
  ["has a typeless properties (object) conjunct", variadicBodyDoc({ properties: { issues: { allOf: [STRINGS, { properties: { id: { type: "string" } } }] } } })],
  ["has a typeless required (object) conjunct", variadicBodyDoc({ properties: { issues: { allOf: [STRINGS, { required: ["id"] }] } } })],
  ["has a typeless additionalProperties (object) conjunct", variadicBodyDoc({ properties: { issues: { allOf: [STRINGS, { additionalProperties: false }] } } })],
  ["is an array/object union", variadicBodyDoc({ properties: { issues: { type: ["array", "object"], items: { type: "string" } } } })],
  ["has an array/object union conjunct", variadicBodyDoc({ properties: { issues: { allOf: [STRINGS, { type: ["array", "object"] }] } } })],
  [
    "is constrained to an array/object union by another allOf member's additionalProperties",
    variadicBodyDoc({ allOf: [{ properties: { issues: STRINGS } }, { additionalProperties: { type: ["array", "object"] } }] }),
  ],
  [
    "has a dangling $ref conjunct",
    variadicBodyDoc({ properties: { issues: { allOf: [STRINGS, { $ref: "#/components/schemas/Missing" }] } } }, {}, mcpOff),
  ],
  [
    "has a cyclic $ref conjunct",
    variadicBodyDoc({ properties: { issues: { allOf: [STRINGS, { $ref: "#/components/schemas/C" }] } } }, { C: { $ref: "#/components/schemas/C" } }, mcpOff),
  ],
  [
    "sits in a body with a dangling $ref allOf member",
    variadicBodyDoc({ properties: { issues: STRINGS }, allOf: [{ $ref: "#/components/schemas/Missing" }] }, {}, mcpOff),
  ],
];
for (const [name, doc] of rejected) {
  test(`collectOperations rejects a variadic positional whose field ${name}`, () => {
    assert.throws(
      () => collectOperations(doc),
      /^Error: paths\.\/batch\.post\.x-cli\.positional\[0\]: variadic positional "issues" must bind a request-body field of type array/,
    );
  });
}
