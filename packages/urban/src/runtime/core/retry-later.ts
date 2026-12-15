/**
 * Retry-later: fail a job WITH back-off WITHOUT spending a retry (issue nanobpm/nano-ide#696).
 *
 * A handler that hits an external outage with a known recovery time (e.g. a GitHub rate-limit
 * window) throws a {@link RetryLaterError} — or any error carrying `retryAt: Date` /
 * `backoffMs: number` (structural, so app error classes qualify without importing Urban). The
 * engine adapter then fails the job with `retryBackOff` and the job's CURRENT retries, so the
 * engine re-activates it after the back-off instead of burning the retry budget in seconds.
 *
 * Bounded total: the first retry-later stamps a wall-clock deadline on the job's element instance
 * (local variable {@link RETRY_LATER_UNTIL_VARIABLE}); once it has passed, a retry-later falls back
 * to a normal, retry-consuming failure, so a permanently failing dependency still ends in an
 * incident.
 *
 * {@link planRetryLater} is the single canonical decision shared by every engine adapter (the
 * live nano-sdk adapter and the urban-testkit WASM engine), so the two cannot drift.
 */

/** Local variable (on the job's element instance) holding the retry-later deadline (epoch ms). */
export const RETRY_LATER_UNTIL_VARIABLE = "urbanRetryLaterUntil";
/** Lower bound for a single back-off: a 0 ms back-off without spending a retry would let the
 *  engine re-activate the job in a hot loop (e.g. a stale `retryAt` already in the past). */
export const RETRY_LATER_MIN_BACKOFF_MS = 1_000;
/** Back-off a bare `new RetryLaterError(msg)` (neither `retryAt` nor `backoffMs`) uses. */
export const RETRY_LATER_DEFAULT_BACKOFF_MS = 60_000;
/** Upper bound for a single back-off. */
export const RETRY_LATER_MAX_BACKOFF_MS = 2 * 60 * 60 * 1000;
/** Default bounded total: how long retry-later may keep re-scheduling one job. */
export const RETRY_LATER_DEFAULT_MAX_TOTAL_MS = 24 * 60 * 60 * 1000;

export interface RetryLaterOptions {
  /** When the dependency is expected to recover. Back-off = `retryAt − now`. */
  retryAt?: Date;
  /** Explicit back-off in ms (used when `retryAt` is absent). A {@link RetryLaterError} with
   *  neither field defaults to {@link RETRY_LATER_DEFAULT_BACKOFF_MS}. */
  backoffMs?: number;
  /** Spend a retry anyway (default `false`). */
  consumeRetry?: boolean;
  /** Bounded total for this job, from its first retry-later (default 24h). */
  maxTotalMs?: number;
}

/** Throw from a job handler to fail the job with back-off, without spending a retry. */
export class RetryLaterError extends Error {
  readonly retryAt?: Date;
  readonly backoffMs?: number;
  readonly consumeRetry?: boolean;
  readonly maxTotalMs?: number;
  constructor(message: string, options: RetryLaterOptions = {}) {
    super(message);
    this.name = "RetryLaterError";
    if (options.retryAt !== undefined) this.retryAt = options.retryAt;
    if (options.backoffMs !== undefined) this.backoffMs = options.backoffMs;
    else if (options.retryAt === undefined) this.backoffMs = RETRY_LATER_DEFAULT_BACKOFF_MS;
    if (options.consumeRetry !== undefined) this.consumeRetry = options.consumeRetry;
    if (options.maxTotalMs !== undefined) this.maxTotalMs = options.maxTotalMs;
  }
}

/** The handler's view of a job's variables: the internal {@link RETRY_LATER_UNTIL_VARIABLE} deadline
 *  is hidden unless the worker explicitly requested it (adapters fetch it for retry planning only). */
export function retryLaterHandlerVariables(
  variables: Record<string, unknown>,
  requested: readonly string[] | undefined,
): Record<string, unknown> {
  if (!(RETRY_LATER_UNTIL_VARIABLE in variables) || requested?.includes(RETRY_LATER_UNTIL_VARIABLE)) {
    return variables;
  }
  const { [RETRY_LATER_UNTIL_VARIABLE]: _internal, ...rest } = variables;
  return rest;
}

/** The structural retry-later shape. */
export interface RetryLaterLike extends RetryLaterOptions {
  message?: string;
}

function finiteNumber(v: unknown): number | undefined {
  return typeof v === "number" && Number.isFinite(v) ? v : undefined;
}

/** Structural guard: an object carrying a valid `retryAt: Date` or a finite `backoffMs`. */
export function isRetryLaterError(err: unknown): err is RetryLaterLike {
  if (typeof err !== "object" || err === null) return false;
  const retryAt = "retryAt" in err ? err.retryAt : undefined;
  if (retryAt instanceof Date && !Number.isNaN(retryAt.getTime())) return true;
  const backoffMs = "backoffMs" in err ? err.backoffMs : undefined;
  return finiteNumber(backoffMs) !== undefined;
}

/** The decision an adapter applies for a retry-later throw. */
export type RetryLaterPlan =
  | {
    kind: "backoff";
    /** `retryBackOff` for FailJob (ms, clamped to `[RETRY_LATER_MIN_BACKOFF_MS, RETRY_LATER_MAX_BACKOFF_MS]`). */
    backoffMs: number;
    /** `retries` for FailJob. */
    retries: number;
    /** Deadline to stamp on the element instance when not yet stamped (else `undefined`). */
    stampUntil?: number;
  }
  | { kind: "fail" };

/**
 * Decide how to fail a job for a retry-later error.
 *
 * @param err the retry-later error
 * @param now the adapter's clock (epoch ms; the virtual clock in the testkit)
 * @param retries the job's current remaining retries, if known
 * @param until the job's {@link RETRY_LATER_UNTIL_VARIABLE} value, if any
 * @param canStamp whether the adapter can stamp the deadline (the job has an element instance key)
 *
 * Returns `{kind:"fail"}` (a normal, retry-consuming failure) when the bounded total has elapsed,
 * the current retries are unknown (we cannot preserve what we cannot see), or the deadline is not
 * yet stamped and cannot be (an unstamped deadline would never bound the total — fail closed).
 */
export function planRetryLater(
  err: RetryLaterLike,
  now: number,
  retries: number | undefined,
  until: unknown,
  canStamp: boolean,
): RetryLaterPlan {
  const current = finiteNumber(retries);
  if (current === undefined || current < 1) return { kind: "fail" };
  const stamped = finiteNumber(until);
  if (stamped !== undefined && now >= stamped) return { kind: "fail" };
  if (stamped === undefined && !canStamp) return { kind: "fail" };
  // An invalid `retryAt` (e.g. `new Date(NaN)`) is ignored, falling back to `backoffMs`.
  const at = err.retryAt instanceof Date ? finiteNumber(err.retryAt.getTime()) : undefined;
  const raw = at !== undefined ? at - now : finiteNumber(err.backoffMs) ?? 0;
  const backoffMs = Math.min(RETRY_LATER_MAX_BACKOFF_MS, Math.max(RETRY_LATER_MIN_BACKOFF_MS, Math.round(raw)));
  const nextRetries = err.consumeRetry === true ? Math.max(0, current - 1) : current;
  if (nextRetries === 0) return { kind: "fail" };
  const maxTotal = finiteNumber(err.maxTotalMs) ?? RETRY_LATER_DEFAULT_MAX_TOTAL_MS;
  return {
    kind: "backoff",
    backoffMs,
    retries: nextRetries,
    ...(stamped === undefined ? { stampUntil: now + Math.max(0, maxTotal) } : {}),
  };
}
