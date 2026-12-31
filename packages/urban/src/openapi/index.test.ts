import { test } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import ts from "typescript";
import * as openapi from "./index.ts";
import { collectApiSpecIssues } from "../cli.ts";

const { parseSpec, specFindings, specIssues, unreadableSpecFinding } = openapi;
const pkgRoot = new URL("../../", import.meta.url);

/**
 * Every module a source file names, read from its syntax tree: imports, re-exports, `import()`,
 * `require()`, import types and reference directives. A specifier that is not a string literal is
 * returned as `non-literal: <source>`, which the allow-list never matches.
 */
function specifiers(source: string): string[] {
  const file = ts.createSourceFile("module.ts", source, ts.ScriptTarget.Latest, true);
  const found = [...file.typeReferenceDirectives, ...file.referencedFiles].map((ref) => ref.fileName);
  const add = (node: ts.Node | undefined) => {
    if (node) found.push(ts.isStringLiteralLike(node) ? node.text : `non-literal: ${node.getText(file)}`);
  };
  const visit = (node: ts.Node): void => {
    if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) add(node.moduleSpecifier);
    else if (ts.isExternalModuleReference(node)) add(node.expression);
    else if (ts.isImportTypeNode(node)) add(ts.isLiteralTypeNode(node.argument) ? node.argument.literal : node.argument);
    else if (ts.isCallExpression(node)) {
      const callee = node.expression;
      const isImport = callee.kind === ts.SyntaxKind.ImportKeyword;
      if (isImport || (ts.isIdentifier(callee) && callee.text === "require")) add(node.arguments[0]);
    }
    ts.forEachChild(node, visit);
  };
  visit(file);
  return found;
}

// The nano-bpm console bundles this entry for the browser (#825). `tsconfig.openapi.json` typechecks
// the same entry without Node's types, which also catches Node globals such as `Buffer`.
test("@nanobpm/urban/openapi reaches only browser-safe modules", async () => {
  const pkg = JSON.parse(await readFile(new URL("package.json", pkgRoot), "utf8"));
  assert.deepEqual(pkg.exports["./openapi"], { types: "./dist/openapi/index.d.ts", default: "./dist/openapi/index.js" });

  const files = new Set([new URL("./index.ts", import.meta.url).href]);
  const packages = new Set<string>();
  // A Set iterates over entries added during the loop, so this visits the whole import closure.
  for (const file of files) {
    for (const specifier of specifiers(await readFile(new URL(file), "utf8"))) {
      if (specifier.startsWith(".")) files.add(new URL(specifier, file).href);
      else packages.add(specifier);
    }
  }
  assert.ok(files.has(new URL("./oas-schemas.ts", import.meta.url).href), "the walk reaches the meta-schemas");
  // Both are pure JavaScript without Node imports. Check that before adding another package here.
  assert.deepEqual([...packages].sort(), ["@cfworker/json-schema", "yaml"]);
});

test("the import walk sees every way to import a module", () => {
  const cases: [source: string, expected: string[]][] = [
    [`import a from "a";`, ["a"]],
    [`import {\n  b,\n} from "b";`, ["b"]],
    [`import "c";`, ["c"]],
    [`export * from "d";`, ["d"]],
    [`await import("e");`, ["e"]],
    [`require('f');`, ["f"]],
    [`import f = require("f");`, ["f"]],
    [`let t: import("t").T;`, ["t"]],
    ["await import(`e`);", ["e"]],
    // Comments may sit between any two tokens (#828).
    [`import /* initialize */ "node:fs";`, ["node:fs"]],
    [`import // initialize\n  "node:fs";`, ["node:fs"]],
    [`import a from /* x */ "a";`, ["a"]],
    [`export * from /* x */ "d";`, ["d"]],
    [`await import(/* x */ "e");`, ["e"]],
    [`await import /* x */ ("e");`, ["e"]],
    [`require(/* x */ "f");`, ["f"]],
    [`/* x */ import "c";`, ["c"]],
    // A reference directive would bring Node's types back into the Node-free typecheck.
    [`/// <reference types="node" />`, ["node"]],
    // A specifier that is not a literal cannot be followed, even when it is named like an allowed package.
    [`await import(yaml);`, ["non-literal: yaml"]],
    // Text that only looks like an import is not one.
    [`// import "comment"\n/* from "comment" */\nconst s = 'import "string"';`, []],
  ];
  for (const [source, expected] of cases) assert.deepEqual(specifiers(source), expected, source);
});

const INCOHERENT = "openapi: 3.1.0\ninfo: { title: t, version: '1' }\npaths:\n  /a:\n    get:\n      operationId: getA\n";

test("specFindings words each issue as `message [rule]`", () => {
  const issues = specIssues(parseSpec(INCOHERENT));
  assert.ok(issues.length > 0);
  assert.deepEqual(specFindings(INCOHERENT), issues.map((i) => `${i.message} [${i.rule}]`));
  assert.deepEqual(specFindings("openapi: 3.1.0\ninfo: { title: t, version: '1' }\npaths: {}\n"), []);
});

test("specFindings reports an unparseable spec as a finding instead of throwing", () => {
  assert.deepEqual(specFindings("42"), ["unreadable OpenAPI spec: OpenAPI spec must be an object (a mapping at the document root)"]);
  assert.equal(unreadableSpecFinding("gone"), "unreadable OpenAPI spec: gone");
});

test("urban check reports exactly the shared findings", async () => {
  const manifest = { api: { enabled: true } };
  for (const text of [INCOHERENT, "42"]) {
    assert.deepEqual(
      await collectApiSpecIssues(manifest, async () => text),
      specFindings(text).map((message) => ({ path: "openapi.yaml", message })),
    );
  }
  const missing = new Error("no such file");
  assert.deepEqual(await collectApiSpecIssues(manifest, () => Promise.reject(missing)), [
    { path: "openapi.yaml", message: unreadableSpecFinding(missing) },
  ]);
});
