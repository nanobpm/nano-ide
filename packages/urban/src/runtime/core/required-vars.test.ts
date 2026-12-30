import { test } from "node:test";
import assert from "node:assert/strict";
import { isNonRetryableError, MissingVariableError, requireVar } from "./required-vars.ts";

test("requireVar returns a present value (including falsy non-null values)", () => {
  assert.equal(requireVar({ planKey: "p1" }, "planKey"), "p1");
  assert.equal(requireVar({ n: 0 }, "n"), 0);
  assert.equal(requireVar({ b: false }, "b"), false);
  assert.equal(requireVar({ s: "" }, "s"), "");
});

test("requireVar throws a named, non-retryable MissingVariableError for undefined/null/absent", () => {
  for (const vars of [{}, { planKey: undefined }, { planKey: null }]) {
    assert.throws(
      () => requireVar(vars, "planKey"),
      (err: unknown) =>
        err instanceof MissingVariableError &&
        err.variable === "planKey" &&
        err.message === "required variable `planKey` is not set" &&
        isNonRetryableError(err),
    );
  }
});

test("requireVar ignores inherited properties", () => {
  assert.throws(() => requireVar({}, "toString"), MissingVariableError);
});

test("isNonRetryableError is structural and rejects ordinary errors", () => {
  assert.equal(isNonRetryableError({ nonRetryable: true }), true);
  assert.equal(isNonRetryableError(new Error("x")), false);
  assert.equal(isNonRetryableError(null), false);
  assert.equal(isNonRetryableError("x"), false);
});

test("requireVar accepts interface-shaped variables without an index signature (compile-time guard)", () => {
  interface In {
    planKey: string;
    count?: number;
  }
  const vars: In = { planKey: "p1" };
  assert.equal(requireVar(vars, "planKey"), "p1");
  assert.throws(() => requireVar(vars, "count"), MissingVariableError);
});
