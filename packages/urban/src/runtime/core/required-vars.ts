/**
 * Required-variable contract (issue #154): when a worker/operation reads a variable the process
 * was supposed to seed but did not (e.g. the instance was started from the wrong entry point), it
 * must fail with a clear, typed, NON-RETRYABLE incident — "required variable `planKey` is not
 * set" — instead of a cryptic `undefined`/`null` blowup deeper down (a SQLite binder TypeError, a
 * FEEL `null >= null` comparison).
 *
 * A missing input is deterministic: redelivering the job re-reads the same variables and fails the
 * same way, so both engine adapters pin `retries: 0` for a {@link isNonRetryableError} throw and
 * the job parks as an incident immediately rather than burning its retry budget.
 */

/** Thrown when a required variable/parameter is missing (`undefined` or `null`). */
export class MissingVariableError extends Error {
  /** The missing variable (or column/parameter) name. */
  readonly variable: string;
  /** Marks the failure as deterministic: adapters fail the job with `retries: 0`. */
  readonly nonRetryable = true as const;
  constructor(variable: string, message?: string) {
    super(message ?? `required variable \`${variable}\` is not set`);
    this.name = "MissingVariableError";
    this.variable = variable;
  }
}

/** Structural guard: true for any error carrying `nonRetryable: true` (survives module
 *  duplication, like {@link isBpmnError}). Adapters fail such a job with `retries: 0`. */
export function isNonRetryableError(err: unknown): boolean {
  return typeof err === "object" && err !== null && "nonRetryable" in err && err.nonRetryable === true;
}

/**
 * Read a required variable, throwing a {@link MissingVariableError} naming it when it is absent
 * (`undefined`) or `null`. Use it at the top of a handler for every variable the process is
 * expected to have seeded: `const planKey = requireVar(job.variables, "planKey")`.
 */
export function requireVar(vars: object, name: string): unknown {
  // `object` (not a string-indexed record) so plain interfaces without an index signature — the
  // shape `EngineJob<In>`/`AppJobHandler<In>` support — are accepted without a cast.
  const v: unknown = Object.hasOwn(vars, name) ? Reflect.get(vars, name) : undefined;
  if (v === undefined || v === null) throw new MissingVariableError(name);
  return v;
}
