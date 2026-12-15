import { test } from "node:test";
import assert from "node:assert/strict";
import {
  isRetryLaterError,
  planRetryLater,
  RETRY_LATER_DEFAULT_MAX_TOTAL_MS,
  RETRY_LATER_MAX_BACKOFF_MS,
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
  // A bare RetryLaterError with neither field still backs off (0 ms) only via backoffMs/retryAt.
  assert.equal(isRetryLaterError(new RetryLaterError("x")), false);
});

test("planRetryLater: back-off from retryAt, keeps retries, stamps the deadline", () => {
  assert.deepEqual(planRetryLater({ retryAt: new Date(1_500) }, 1_000, 3, undefined), {
    kind: "backoff",
    backoffMs: 500,
    retries: 3,
    stampUntil: 1_000 + RETRY_LATER_DEFAULT_MAX_TOTAL_MS,
  });
});

test("planRetryLater: clamps back-off to [0, max]", () => {
  const past = planRetryLater({ retryAt: new Date(0) }, 1_000, 2, 9_999);
  assert.deepEqual(past, { kind: "backoff", backoffMs: 0, retries: 2 });
  const far = planRetryLater({ backoffMs: 10 * RETRY_LATER_MAX_BACKOFF_MS }, 0, 2, 9_999);
  assert.equal(far.kind === "backoff" && far.backoffMs, RETRY_LATER_MAX_BACKOFF_MS);
});

test("planRetryLater: bounded total, unknown retries and consumeRetry", () => {
  assert.deepEqual(planRetryLater({ backoffMs: 1 }, 100, 3, 100), { kind: "fail" });
  assert.deepEqual(planRetryLater({ backoffMs: 1 }, 0, undefined, undefined), { kind: "fail" });
  assert.deepEqual(planRetryLater({ backoffMs: 1, consumeRetry: true }, 0, 1, 5), { kind: "fail" });
  assert.deepEqual(planRetryLater({ backoffMs: 1, consumeRetry: true }, 0, 3, 5), {
    kind: "backoff",
    backoffMs: 1,
    retries: 2,
  });
  assert.deepEqual(planRetryLater({ backoffMs: 1, maxTotalMs: 50 }, 10, 3, undefined), {
    kind: "backoff",
    backoffMs: 1,
    retries: 3,
    stampUntil: 60,
  });
});
