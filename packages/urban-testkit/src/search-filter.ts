// Client-side evaluation of the engine's GENERATED search filter grammar (issue #636).
//
// The in-process WASM engine has no `/jobs/search`, `/element-instances/search` or
// `/element-instances/wait-states/search` read channel, so `WasmEngineClient` derives those rows
// from the engine snapshot. To keep the testkit honest about the generated filter, sort and page
// surface (`@nanobpm/engine-wasm/readmodel-types`), the WIRE request built by urban's shared
// request builders (the same `{ filter, sort, page }` `SdkEngineClient` sends) is evaluated here
// over the derived rows — one evaluator, so no per-operation selector code can drift behind the spec.
//
// A filter property the derived row does not carry evaluates against `undefined`: an equality or
// range never matches it, `$exists: false` does. An operator this evaluator does not know fails
// loudly rather than silently matching everything.

import { isRecord } from "./guards.ts";

/** Whether `row` satisfies the generated `filter` (top-level fields AND any `$or` group). */
export function matchesSearchFilter(row: object, filter: Record<string, unknown> | undefined): boolean {
  if (filter === undefined) return true;
  for (const [field, selector] of Object.entries(filter)) {
    if (selector === undefined || selector === null) continue;
    if (field === "$or") {
      if (!Array.isArray(selector)) throw new TypeError("search filter: `$or` must be an array");
      const groups = selector.filter(isRecord);
      if (groups.length > 0 && !groups.some((g) => matchesSearchFilter(row, g))) return false;
      continue;
    }
    if (!matchesProperty(Reflect.get(row, field), selector, field)) return false;
  }
  return true;
}

function matchesProperty(actual: unknown, selector: unknown, field: string): boolean {
  if (!isRecord(selector)) return equals(actual, selector);
  for (const [op, operand] of Object.entries(selector)) {
    if (operand === undefined) continue;
    let ok: boolean;
    switch (op) {
      case "$eq":
        ok = equals(actual, operand);
        break;
      case "$neq":
        ok = !equals(actual, operand);
        break;
      case "$exists":
        ok = (actual !== undefined && actual !== null) === (operand === true);
        break;
      case "$in":
        ok = Array.isArray(operand) && operand.some((o) => equals(actual, o));
        break;
      case "$notIn":
        ok = !(Array.isArray(operand) && operand.some((o) => equals(actual, o)));
        break;
      case "$like":
        ok = typeof actual === "string" && typeof operand === "string" && likeToRegExp(operand).test(actual);
        break;
      case "$gt":
      case "$gte":
      case "$lt":
      case "$lte": {
        const c = compare(actual, operand);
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

/** Spec keys are strings on the wire while a derived row may hold a number (or vice versa), so a
 *  scalar compares by its string form; anything else by identity. */
function equals(actual: unknown, expected: unknown): boolean {
  if (actual === expected) return true;
  if (actual === undefined || actual === null || expected === undefined || expected === null) return false;
  if (typeof actual === "object" || typeof expected === "object") return false;
  return String(actual) === String(expected);
}

/** Order two scalars: numerically when both are numeric, else lexically (ISO-8601 date-times order
 *  lexically). `undefined` when either side is absent. */
function compare(a: unknown, b: unknown): number | undefined {
  if (a === undefined || a === null || b === undefined || b === null) return undefined;
  const na = typeof a === "number" ? a : typeof a === "string" && a.trim() !== "" ? Number(a) : Number.NaN;
  const nb = typeof b === "number" ? b : typeof b === "string" && b.trim() !== "" ? Number(b) : Number.NaN;
  if (Number.isFinite(na) && Number.isFinite(nb)) return na - nb;
  const sa = String(a);
  const sb = String(b);
  return sa < sb ? -1 : sa > sb ? 1 : 0;
}

/** The spec's `$like` wildcard grammar: `*` any run, `?` one character, `\` escapes. */
function likeToRegExp(pattern: string): RegExp {
  let re = "";
  for (let i = 0; i < pattern.length; i++) {
    const ch = pattern[i] ?? "";
    if (ch === "\\" && i + 1 < pattern.length) {
      re += escapeRegExp(pattern[++i] ?? "");
    } else if (ch === "*") {
      re += ".*";
    } else if (ch === "?") {
      re += ".";
    } else {
      re += escapeRegExp(ch);
    }
  }
  return new RegExp(`^${re}$`, "s");
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** Apply a generated `sort` (`[{ field, order? }]`, ascending by default) to `rows`, stably. */
export function sortSearchRows<T extends object>(rows: readonly T[], sort: readonly unknown[] | undefined): T[] {
  const keys = (sort ?? []).filter(isRecord).flatMap((s) =>
    typeof s.field === "string" ? [{ field: s.field, desc: String(s.order ?? "ASC").toUpperCase() === "DESC" }] : [],
  );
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
        const c = compare(a, b) ?? 0;
        if (c !== 0) return desc ? -c : c;
      }
      return x.i - y.i;
    })
    .map((e) => e.row);
}
