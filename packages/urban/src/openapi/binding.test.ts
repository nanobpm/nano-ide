import { test } from "node:test";
import assert from "node:assert/strict";
import { DEFAULT_API_SPEC, readApiBinding } from "./binding.ts";

test("api: { enabled: true } defaults spec to the conventional openapi.yaml (ADR 0059)", () => {
  const b = readApiBinding({ api: { enabled: true } });
  assert.equal(b?.spec, DEFAULT_API_SPEC);
  assert.equal(DEFAULT_API_SPEC, "openapi.yaml");
  assert.equal(b?.dir, undefined);
});

test("an explicit spec is still honoured (back-compat), with or without enabled", () => {
  assert.equal(readApiBinding({ api: { spec: " openapi.json " } })?.spec, "openapi.json");
  assert.equal(readApiBinding({ api: { enabled: true, spec: "api/spec.yaml" } })?.spec, "api/spec.yaml");
});

test("api: { enabled: false } disables the surface even when a spec is declared", () => {
  assert.equal(readApiBinding({ api: { enabled: false, spec: "openapi.yaml" } }), undefined);
});

test("an api block with neither enabled:true nor a spec declares no surface", () => {
  assert.equal(readApiBinding({ api: {} }), undefined);
  assert.equal(readApiBinding({ api: { spec: "  " } }), undefined);
  assert.equal(readApiBinding({ api: { enabled: "yes" } }), undefined);
  assert.equal(readApiBinding({}), undefined);
  assert.equal(readApiBinding(null), undefined);
});
