// Client-side evaluation of the engine's GENERATED search filter grammar (issue #636).
//
// The in-process WASM engine has no `/jobs/search`, `/element-instances/search` or
// `/element-instances/wait-states/search` read channel, so `WasmEngineClient` derives those rows
// from the engine snapshot. To keep the testkit honest about the generated filter, sort and page
// surface (`@nanobpm/engine-wasm/readmodel-types`), the WIRE request built by urban's shared
// request builders (the same `{ filter, sort, page }` `SdkEngineClient` sends) is evaluated here
// over the derived rows — one evaluator, so no per-operation selector code can drift behind the spec.
//
// A filter property the derived row does not carry evaluates against `undefined`: an equality,
// negation (`$neq`/`$notIn`) or range never matches it; `$exists: false` and an explicit `null`
// selector do. An operator this evaluator does not know fails
// loudly rather than silently matching everything.

import { isRecord } from "./guards.ts";

/** A generated selector or sort field the snapshot-derived rows do not carry (e.g. an incident's
 *  `creationTime`): the emulation cannot answer it, so it fails loudly instead of silently matching
 *  nothing (or everything) — never a wrong answer. */
export class UnsupportedSearchSelectorError extends TypeError {
  readonly field: string;
  constructor(operation: string, field: string) {
    super(`${operation}: the testkit cannot evaluate the generated selector \`${field}\` (not derivable from the engine snapshot)`);
    this.name = "UnsupportedSearchSelectorError";
    this.field = field;
  }
}

/** The fields a snapshot-derived search row can answer, and the operation name for errors. */
export interface SearchRowSchema {
  readonly operation: string;
  readonly fields: ReadonlySet<string>;
}

function assertSupported(schema: SearchRowSchema | undefined, field: string): void {
  if (schema !== undefined && !schema.fields.has(field)) throw new UnsupportedSearchSelectorError(schema.operation, field);
}

/** Reject, up front and independent of how many rows there are, any filter (incl. `$or` groups)
 *  or sort field outside `schema` — so an empty row set cannot mask an unanswerable selector. */
export function assertSearchRequestSupported(
  request: { filter?: Record<string, unknown>; sort?: readonly unknown[] },
  schema: SearchRowSchema,
): void {
  const walk = (filter: Record<string, unknown>): void => {
    for (const [field, selector] of Object.entries(filter)) {
      if (selector === undefined) continue;
      if (field === "$or") {
        if (Array.isArray(selector)) for (const g of selector) if (isRecord(g)) walk(g);
        continue;
      }
      assertSupported(schema, field);
    }
  };
  if (request.filter) walk(request.filter);
  for (const s of request.sort ?? []) if (isRecord(s) && typeof s.field === "string") assertSupported(schema, s.field);
}

/** Whether `row` satisfies the generated `filter` (top-level fields AND any `$or` group). With a
 *  `schema`, a selector outside its fields throws {@link UnsupportedSearchSelectorError}. */
export function matchesSearchFilter(
  row: object,
  filter: Record<string, unknown> | undefined,
  schema?: SearchRowSchema,
): boolean {
  if (filter === undefined) return true;
  for (const [field, selector] of Object.entries(filter)) {
    if (selector === undefined) continue;
    if (field !== "$or") assertSupported(schema, field);
    if (selector === null) {
      // An explicit `null` on a spec-nullable selector (e.g. job `deadline`) selects rows where the
      // field is ABSENT — the shared builder only forwards `null` for such selectors.
      if (field === "$or") continue;
      if (isPresent(Reflect.get(row, field))) return false;
      continue;
    }
    if (field === "$or") {
      if (!Array.isArray(selector)) throw new TypeError("search filter: `$or` must be an array");
      const groups = selector.filter(isRecord);
      if (groups.length > 0 && !groups.some((g) => matchesSearchFilter(row, g, schema))) return false;
      continue;
    }
    if (!matchesProperty(Reflect.get(row, field), selector, field)) return false;
  }
  return true;
}

function matchesProperty(actual: unknown, selector: unknown, field: string): boolean {
  if (!isRecord(selector)) return equals(actual, selector, field);
  for (const [op, operand] of Object.entries(selector)) {
    if (operand === undefined) continue;
    let ok: boolean;
    switch (op) {
      case "$eq":
        ok = equals(actual, operand, field);
        break;
      case "$neq":
        // Value-based operators never match an absent field (engine parity): `$neq` does not
        // select rows that lack the property, nor does `$notIn`.
        ok = isPresent(actual) && !equals(actual, operand, field);
        break;
      case "$exists":
        ok = (actual !== undefined && actual !== null) === (operand === true);
        break;
      case "$in":
        ok = Array.isArray(operand) && operand.some((o) => equals(actual, o, field));
        break;
      case "$notIn":
        ok = isPresent(actual) && !(Array.isArray(operand) && operand.some((o) => equals(actual, o, field)));
        break;
      case "$like":
        ok = typeof actual === "string" && typeof operand === "string" && likeToRegExp(operand).test(actual);
        break;
      case "$gt":
      case "$gte":
      case "$lt":
      case "$lte": {
        const c = compare(actual, operand, field);
        ok = c !== undefined && (op === "$gt" ? c > 0 : op === "$gte" ? c >= 0 : op === "$lt" ? c < 0 : c <= 0);
        break;
      }
      default:
        throw new TypeError(`search filter: unsupported operator ${op} on ${field}`);
    }
    if (!ok) return false;
  }
  return true;
}

/** Equality with the FIELD's semantics — the same {@link compare} that orders values, so equality
 *  and ordering cannot disagree (engine parity): a date-time compares by instant (so
 *  `…T00:00:00Z` equals `…T00:00:00.000Z` and `…T01:00:00+01:00`), an engine key losslessly, and
 *  any other scalar by its string form (spec keys are strings on the wire while a derived row may
 *  hold a number). Objects never compare equal. */
function equals(actual: unknown, expected: unknown, field: string): boolean {
  if (actual === expected) return true;
  if (actual === undefined || actual === null || expected === undefined || expected === null) return false;
  if (typeof actual === "object" || typeof expected === "object") return false;
  if (isDateTimeField(field) || isKeyField(field)) return compare(actual, expected, field) === 0;
  return String(actual) === String(expected);
}

function isPresent(v: unknown): boolean {
  return v !== undefined && v !== null;
}

/** A field holding a date-time on the wire (`creationTime`, `endTime`, `deadline`, `dueDate`, …). */
function isDateTimeField(field: string): boolean {
  return /(Time|Date)$/.test(field) || field === "deadline";
}

/** A field holding an engine key (`jobKey`, `processInstanceKey`, …) — a 64-bit integer that may
 *  exceed `Number.MAX_SAFE_INTEGER`, so it is compared losslessly. */
function isKeyField(field: string): boolean {
  return /Key$/.test(field);
}

const INTEGER = /^-?\d+$/;

/** Order two scalars with the FIELD's semantics (engine parity): engine keys as lossless integers,
 *  date-times chronologically (offsets honoured), JSON numbers numerically, and every other value
 *  as text (so job types `"10"` < `"2"`, as the engine sorts them). `undefined` when either side is
 *  absent. */
function compare(a: unknown, b: unknown, field: string): number | undefined {
  if (!isPresent(a) || !isPresent(b)) return undefined;
  const sa = String(a);
  const sb = String(b);
  if (isKeyField(field) && INTEGER.test(sa) && INTEGER.test(sb)) {
    const ba = BigInt(sa);
    const bb = BigInt(sb);
    return ba < bb ? -1 : ba > bb ? 1 : 0;
  }
  if (isDateTimeField(field)) {
    const ta = Date.parse(sa);
    const tb = Date.parse(sb);
    if (Number.isFinite(ta) && Number.isFinite(tb)) return ta - tb;
  }
  if (typeof a === "number" || typeof b === "number") {
    const na = Number(a);
    const nb = Number(b);
    if (Number.isFinite(na) && Number.isFinite(nb)) return na - nb;
  }
  return sa < sb ? -1 : sa > sb ? 1 : 0;
}

/** The spec's `$like` wildcard grammar: `*` any run, `?` one character, `\` escapes. */
function likeToRegExp(pattern: string): RegExp {
  let re = "";
  // Iterate Unicode code points (not UTF-16 units) and match with the `u` flag, so `?` consumes one
  // CHARACTER — a non-BMP job type such as an emoji matches `?` (engine parity).
  const chars = Array.from(pattern);
  for (let i = 0; i < chars.length; i++) {
    const ch = chars[i] ?? "";
    if (ch === "\\" && i + 1 < chars.length) {
      re += escapeRegExp(chars[++i] ?? "");
    } else if (ch === "*") {
      re += ".*";
    } else if (ch === "?") {
      re += ".";
    } else {
      re += escapeRegExp(ch);
    }
  }
  return new RegExp(`^${re}$`, "su");
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** Apply a generated `sort` (`[{ field, order? }]`, ascending by default) to `rows`, stably. */
export function sortSearchRows<T extends object>(
  rows: readonly T[],
  sort: readonly unknown[] | undefined,
  schema?: SearchRowSchema,
): T[] {
  const keys = (sort ?? []).filter(isRecord).flatMap((s) =>
    typeof s.field === "string" ? [{ field: s.field, desc: String(s.order ?? "ASC").toUpperCase() === "DESC" }] : [],
  );
  for (const { field } of keys) assertSupported(schema, field);
  if (keys.length === 0) return [...rows];
  return rows
    .map((row, i) => ({ row, i }))
    .sort((x, y) => {
      for (const { field, desc } of keys) {
        const a = Reflect.get(x.row, field);
        const b = Reflect.get(y.row, field);
        // Absent values sort last regardless of direction.
        if (a === undefined || a === null) {
          if (b === undefined || b === null) continue;
          return 1;
        }
        if (b === undefined || b === null) return -1;
        const c = compare(a, b, field) ?? 0;
        if (c !== 0) return desc ? -c : c;
      }
      return x.i - y.i;
    })
    .map((e) => e.row);
}
