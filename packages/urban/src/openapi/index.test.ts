import { test } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import * as openapi from "./index.ts";
import { collectApiSpecIssues } from "../cli.ts";

const { parseSpec, specFindings, specIssues, unreadableSpecFinding } = openapi;
const pkgRoot = new URL("../../", import.meta.url);

/** Every module specifier in a source file: import, re-export, side-effect and dynamic import. */
function specifiers(source: string): string[] {
  const code = source.replace(/^\s*(\/\/|\/?\*).*$/gm, "");
  return [...code.matchAll(/(?:\bfrom|\bimport|\bimport\s*\(|\brequire\s*\()\s*["']([^"']+)["']/g)].map((m) => m[1]);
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
  const source = `import a from "a";\nimport {\n  b,\n} from "b";\nimport "c";\nexport * from "d";\nawait import("e");\nrequire('f');\n// from "comment"\n`;
  assert.deepEqual(specifiers(source), ["a", "b", "c", "d", "e", "f"]);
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
