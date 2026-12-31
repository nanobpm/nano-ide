// The full pure OpenAPI document gate (ADR 0059 layers 2a + 2b): `urban check` and any editor call
// `specIssues`, so both show the same findings. Browser-safe: no `node:` import, and the JSON Schema
// validator interprets schemas rather than compiling them with `new Function`, so it works under a
// strict CSP. Kept apart from `spec.ts` so `@nanobpm/urban/runtime` does not load the meta-schemas.
import { Validator, type OutputUnit, type Schema } from "@cfworker/json-schema";
import { OAS_30_SCHEMA, OAS_31_DIALECT_SCHEMAS, OAS_31_SCHEMA } from "./oas-schemas.ts";
import { isOpenApi30, parseSpec, specCoherenceIssues, type OpenApiDoc, type SpecCoherenceIssue } from "./spec.ts";

const JSON_SCHEMA_2020_12 = "https://json-schema.org/draft/2020-12/schema";
const OAS_31_DIALECT = "^https://spec\\.openapis\\.org/oas/3\\.1/dialect/";

/** The 3.1 document schema with Schema Objects checked against the OpenAPI dialect. Like the
 *  published `schema-base`, but that one also REJECTS any other declared dialect, which 3.1 allows;
 *  here a Schema Object whose `$schema` names another dialect is left unchecked. */
const OAS_31_WITH_DIALECT: Schema = {
  $id: "urban:oas-3.1-with-dialect",
  $schema: JSON_SCHEMA_2020_12,
  $ref: String(OAS_31_SCHEMA.$id),
  $defs: {
    schema: {
      $dynamicAnchor: "meta",
      if: { properties: { $schema: { anyOf: [{ const: JSON_SCHEMA_2020_12 }, { pattern: OAS_31_DIALECT }] } } },
      then: { $ref: String(OAS_31_DIALECT_SCHEMAS[0].$id) },
    },
  },
};

/** A copy of a schema without its `format` assertions. JSON Schema 2020-12 makes `format` an
 *  annotation, and asserting it would reject patterns and URLs that the runtime accepts. */
function withoutFormat(schema: Schema): Schema {
  const text = JSON.stringify(schema, (key, value: unknown) =>
    key === "format" && typeof value === "string" ? undefined : value,
  );
  const copy: Schema = JSON.parse(text);
  return copy;
}

function lazyValidator(root: Schema, draft: "4" | "2020-12", refs: Schema[]): () => Validator {
  let validator: Validator | undefined;
  return () => {
    if (!validator) {
      validator = new Validator(withoutFormat(root), draft, false);
      for (const ref of refs) validator.addSchema(withoutFormat(ref));
    }
    return validator;
  };
}

const validator30 = lazyValidator(OAS_30_SCHEMA, "4", []);
const validator31 = lazyValidator(OAS_31_WITH_DIALECT, "2020-12", [OAS_31_SCHEMA, ...OAS_31_DIALECT_SCHEMAS]);
/** For a 3.1 document whose `jsonSchemaDialect` is one we have no meta-schema for. */
const validator31ForeignDialect = lazyValidator(OAS_31_SCHEMA, "2020-12", []);

function selectValidator(doc: OpenApiDoc): Validator | undefined {
  if (isOpenApi30(doc)) return validator30();
  if (!/^3\.1(\.|$)/.test(String(doc.openapi))) return undefined;
  const dialect: unknown = Reflect.get(doc, "jsonSchemaDialect");
  const foreign = typeof dialect === "string" && dialect !== JSON_SCHEMA_2020_12 && !new RegExp(OAS_31_DIALECT).test(dialect);
  return foreign ? validator31ForeignDialect() : validator31();
}

/** Keywords whose error only says "a nested error follows". */
const WRAPPER_KEYWORDS = new Set([
  "$ref", "$dynamicRef", "allOf", "if", "properties", "patternProperties", "additionalProperties",
  "unevaluatedProperties", "propertyNames", "dependentSchemas", "items", "prefixItems",
]);

/** Reduce the validator's pre-order error trace to the errors that name an actual defect. */
function leafErrors(errors: OutputUnit[]): OutputUnit[] {
  const out: OutputUnit[] = [];
  for (let i = 0; i < errors.length; i++) {
    const error = errors[i];
    if (error.keyword !== "oneOf" && error.keyword !== "anyOf") {
      if (!WRAPPER_KEYWORDS.has(error.keyword)) out.push(error);
      continue;
    }
    // Collect the errors of each alternative. A `false`-schema error carries no keyword location, but
    // always follows the wrapper that raised it, so it belongs to the alternative being read.
    const branches = new Map<string, OutputUnit[]>();
    const prefix = `${error.keywordLocation}/`;
    let branch: OutputUnit[] | undefined;
    for (; i + 1 < errors.length; i++) {
      const next = errors[i + 1];
      if (next.keywordLocation.startsWith(prefix)) {
        const index = next.keywordLocation.slice(prefix.length).split("/", 1)[0];
        branch = branches.get(index) ?? [];
        branches.set(index, branch);
      } else if (next.keyword !== "false" || !branch) break;
      branch?.push(next);
    }
    out.push(...closestAlternative(error, [...branches.values()].map(leafErrors)));
  }
  return out;
}

const ENUM_ERROR = /^Instance does not match any of (\[.*\])\.$/s;

/** The errors of the alternative the author most likely meant. */
function closestAlternative(parent: OutputUnit, branches: OutputUnit[][]): OutputUnit[] {
  // An alternative of another type, or the `$ref` form of a value with no `$ref`, was not meant.
  const plausible = branches.filter(
    (errors) =>
      !errors.some(
        (e) =>
          e.instanceLocation === parent.instanceLocation &&
          (e.keyword === "type" || (e.keyword === "required" && e.error.includes('"$ref"'))),
      ),
  );
  if (plausible.length === 0) return [parent];
  const cost = (errors: OutputUnit[]): number =>
    errors.reduce((sum, e) => sum + (e.keyword === "false" ? 2 : 1), 0);
  const lowest = Math.min(...plausible.map(cost));
  const closest = plausible.filter((errors) => cost(errors) === lowest);
  // On a tie, an alternative whose discriminating enum (a parameter's `in`) matched is the one meant.
  const best = closest.find((errors) => !errors.some((e) => e.keyword === "enum")) ?? closest[0];
  if (best.length !== 1 || best[0].keyword !== "enum") return best;
  // None matched: offer the values of every alternative, not just this one's.
  const values = new Set<unknown>();
  for (const e of plausible.flat()) {
    const list = e.instanceLocation === best[0].instanceLocation ? ENUM_ERROR.exec(e.error) : null;
    if (list) for (const value of JSON.parse(list[1])) values.add(value);
  }
  return values.size === 0 ? best : [{ ...best[0], error: `Instance does not match any of ${JSON.stringify([...values])}.` }];
}

/** Drop "unexpected property" errors that only echo another error: when a subschema fails, the
 *  properties it would have evaluated count as unevaluated in the enclosing object. */
function withoutEchoes(errors: OutputUnit[]): OutputUnit[] {
  const real = errors.filter((e) => e.keyword !== "false").map((e) => e.instanceLocation);
  const parentOf = (location: string): string => location.slice(0, location.lastIndexOf("/"));
  const unexpected = errors.filter((e) => e.keyword === "false").map((e) => e.instanceLocation);
  return errors.filter((e) => {
    if (e.keyword !== "false") return true;
    const at = e.instanceLocation;
    const parent = parentOf(at);
    return (
      !unexpected.some((other) => other.startsWith(`${at}/`)) &&
      !real.some((other) => other === at || other.startsWith(`${at}/`) || other === parent || parentOf(other) === parent)
    );
  });
}

function structureIssue(location: string, problem: string): SpecCoherenceIssue {
  return { rule: "invalid-structure", location, message: `${location}: ${problem}` };
}

/** Layer 2a of the ADR 0059 gate: check a parsed spec against the official OpenAPI 3.0 or 3.1
 *  meta-schema (chosen by its `openapi` version). Each issue names its location as a JSON Pointer. */
export function specStructureIssues(doc: OpenApiDoc): SpecCoherenceIssue[] {
  try {
    const validator = selectValidator(doc);
    if (!validator) {
      const found = doc.openapi === undefined ? "is missing" : `is ${JSON.stringify(doc.openapi)}`;
      return [structureIssue("#/openapi", `the OpenAPI version ${found}; expected 3.0.x or 3.1.x`)];
    }
    const result = validator.validate(doc);
    if (result.valid) return [];
    const issues = new Map<string, SpecCoherenceIssue>();
    for (const e of withoutEchoes(leafErrors(result.errors))) {
      const problem = e.keyword === "false" ? "unexpected property" : e.error.replace(/\.$/, "");
      // The validator reports a URI-encoded pointer; show the key as authored (`/a/{id}`).
      const issue = structureIssue(decodeURIComponent(e.instanceLocation), problem);
      issues.set(issue.message, issue);
    }
    // Never let an invalid document pass because its errors could not be reduced.
    if (issues.size === 0) return [structureIssue("#", "does not match the OpenAPI meta-schema")];
    return [...issues.values()];
  } catch (e) {
    // e.g. a YAML alias that contains itself, which no recursive walk can finish.
    return [structureIssue("#", `could not be validated: ${e instanceof Error ? e.message : String(e)}`)];
  }
}

/** Every finding of the pure document gate: structure (2a), then coherence (2b). */
export function specIssues(doc: OpenApiDoc): SpecCoherenceIssue[] {
  return [...specStructureIssues(doc), ...specCoherenceIssues(doc)];
}

/** The finding for a spec that could not be read or parsed. */
export function unreadableSpecFinding(error: unknown): string {
  return `unreadable OpenAPI spec: ${error instanceof Error ? error.message : String(error)}`;
}

/** The findings `urban check` reports for a spec's text, as it words them. Empty when it is valid. */
export function specFindings(text: string): string[] {
  let doc: OpenApiDoc;
  try {
    doc = parseSpec(text);
  } catch (e) {
    return [unreadableSpecFinding(e)];
  }
  return specIssues(doc).map((i) => `${i.message} [${i.rule}]`);
}
