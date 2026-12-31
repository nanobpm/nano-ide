import { test } from "node:test";
import assert from "node:assert/strict";
import { PAGE_NODE_TYPES as SCHEMA_PAGE_NODE_TYPES } from "@nanobpm/nano-app-schema";
import { LOCAL_PAGE_NODE_TYPES, PAGE_NODE_TYPES } from "./page-nodes.ts";

test("the local page-node bridge holds only types the schema has not absorbed (#484)", () => {
  const schema = new Set<string>(SCHEMA_PAGE_NODE_TYPES);
  assert.deepEqual(
    LOCAL_PAGE_NODE_TYPES.filter((type) => schema.has(type)),
    [],
    "the installed schema now owns these types: delete them from LOCAL_PAGE_NODE_TYPES",
  );
});

test("the page-node registry has no duplicate type", () => {
  assert.equal(new Set(PAGE_NODE_TYPES).size, PAGE_NODE_TYPES.length);
});
