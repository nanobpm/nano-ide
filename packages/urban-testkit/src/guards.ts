/** Narrow an untyped JSON value to a plain object (not an array) — the one testkit guard used to
 *  bridge the wasm engine's JSON-string API and untyped wire bodies into typed shapes. */
export function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}
