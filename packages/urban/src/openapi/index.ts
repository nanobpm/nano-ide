// `@nanobpm/urban/openapi`: the OpenAPI document gate for editors that run in a browser (ADR 0059).
// Nothing reachable from here may import a Node module or use a Node global; `index.test.ts` and
// `tsconfig.openapi.json` enforce that.
export { parseSpec, type OpenApiDoc, type SpecCoherenceIssue } from "./spec.ts";
export { specFindings, specIssues, unreadableSpecFinding } from "./validate.ts";
