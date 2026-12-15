import { test } from "node:test";
import assert from "node:assert/strict";
import {
  isRetryLaterError,
  planRetryLater,
  RETRY_LATER_DEFAULT_BACKOFF_MS,
  RETRY_LATER_DEFAULT_MAX_TOTAL_MS,
  RETRY_LATER_MAX_BACKOFF_MS,
  RETRY_LATER_MIN_BACKOFF_MS,
  RetryLaterError,
} from "./retry-later.ts";

test("isRetryLaterError: RetryLaterError and structural retryAt/backoffMs qualify", () => {
  assert.equal(isRetryLaterError(new RetryLaterError("x", { backoffMs: 1 })), true);
  assert.equal(isRetryLaterError({ retryAt: new Date(5) }), true);
  assert.equal(isRetryLaterError({ backoffMs: 10 }), true);
  assert.equal(isRetryLaterError(new Error("plain")), false);
  assert.equal(isRetryLaterError({ retryAt: new Date(Number.NaN) }), false);
  assert.equal(isRetryLaterError({ backoffMs: Number.POSITIVE_INFINITY }), false);
  assert.equal(isRetryLaterError(null), false);
  // A bare RetryLaterError (neither field) is still a retry-later, with the default back-off.
  const bare = new RetryLaterError("x");
  assert.equal(isRetryLaterError(bare), true);
  assert.equal(bare.backoffMs, RETRY_LATER_DEFAULT_BACKOFF_MS);
  assert.equal(new RetryLaterError("x", { retryAt: new Date(5) }).backoffMs, undefined);
});

test("planRetryLater: back-off from retryAt, keeps retries, stamps the deadline", () => {
  assert.deepEqual(planRetryLater({ retryAt: new Date(6_000) }, 1_000, 3, undefined, true), {
    kind: "backoff",
    backoffMs: 5_000,
    retries: 3,
    stampUntil: 1_000 + RETRY_LATER_DEFAULT_MAX_TOTAL_MS,
  });
});

test("planRetryLater: clamps back-off to [min, max] — never a 0 ms hot loop", () => {
  const past = planRetryLater({ retryAt: new Date(0) }, 1_000, 2, 9_999, true);
  assert.deepEqual(past, { kind: "backoff", backoffMs: RETRY_LATER_MIN_BACKOFF_MS, retries: 2 });
  for (const backoffMs of [0, -5, 1]) {
    const p = planRetryLater({ backoffMs }, 0, 2, 9_999, true);
    assert.equal(p.kind === "backoff" && p.backoffMs, RETRY_LATER_MIN_BACKOFF_MS, `backoffMs ${backoffMs}`);
  }
  const far = planRetryLater({ backoffMs: 10 * RETRY_LATER_MAX_BACKOFF_MS }, 0, 2, 9_999, true);
  assert.equal(far.kind === "backoff" && far.backoffMs, RETRY_LATER_MAX_BACKOFF_MS);
});

test("planRetryLater: bounded total, unknown retries and consumeRetry", () => {
  assert.deepEqual(planRetryLater({ backoffMs: 1 }, 100, 3, 100, true), { kind: "fail" });
  assert.deepEqual(planRetryLater({ backoffMs: 1 }, 0, undefined, undefined, true), { kind: "fail" });
  assert.deepEqual(planRetryLater({ backoffMs: 1, consumeRetry: true }, 0, 1, 5, true), { kind: "fail" });
  assert.deepEqual(planRetryLater({ backoffMs: 1, consumeRetry: true }, 0, 3, 5, true), {
    kind: "backoff",
    backoffMs: RETRY_LATER_MIN_BACKOFF_MS,
    retries: 2,
  });
  assert.deepEqual(planRetryLater({ backoffMs: 1, maxTotalMs: 50 }, 10, 3, undefined, true), {
    kind: "backoff",
    backoffMs: RETRY_LATER_MIN_BACKOFF_MS,
    retries: 3,
    stampUntil: 60,
  });
});

test("planRetryLater: fails closed when the deadline is unstamped and cannot be stamped", () => {
  assert.deepEqual(planRetryLater({ backoffMs: 5_000 }, 0, 3, undefined, false), { kind: "fail" });
  // Already stamped: no new stamp needed, so a missing element instance key does not matter.
  assert.deepEqual(planRetryLater({ backoffMs: 5_000 }, 0, 3, 9_999, false), {
    kind: "backoff",
    backoffMs: 5_000,
    retries: 3,
  });
});

test("planRetryLater falls back to backoffMs when retryAt is an invalid Date", () => {
  const plan = planRetryLater({ retryAt: new Date(NaN), backoffMs: 30_000 }, 1_000, 3, 99_999, true);
  assert.deepEqual(plan, { kind: "backoff", backoffMs: 30_000, retries: 3 });
});
