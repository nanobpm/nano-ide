// The manifest `api` binding reader (ADR 0058 / ADR 0059) — the ONE place that decides whether an
// app declares an OpenAPI surface and which spec/dir it uses. The runtime mount, `urban gen`, the
// operation scaffolder, `urban check` and the testkit all read the binding through this function,
// so convention-over-config defaults can never drift between them. Pure + browser-safe (no `node:`).

/** The conventional spec path when the binding omits `spec` (ADR 0059: `api: { enabled: true }`). */
export const DEFAULT_API_SPEC = "openapi.yaml";

/** The conventional delegate directory when the binding omits `dir`. */
export const DEFAULT_API_DIR = "operations";

/** The manifest `api` binding (ADR 0058). Mirrored locally until `@nanobpm/nano-app-schema`
 *  republishes with the `api` field folded into `AppManifest` (the schema PR lands first). */
export interface ApiBinding {
  spec: string;
  dir?: string;
  validateResponses?: "dev" | "always" | "never";
  eject?: boolean;
  /** Human API docs (Swagger UI). `true`/omitted → on at `/app/api-docs` (ADR 0058); `false` →
   *  off; a string → a custom absolute route to mount the UI under. Spec-first apps get docs
   *  for free — the UI reads the SAME OpenAPI document the runtime routes + validates from. */
  docs?: boolean | string;
}

/**
 * Read the `api` binding from a manifest, or `undefined` when the app declares no api surface.
 *
 * - `api: { enabled: true }` → on, with `spec` defaulting to {@link DEFAULT_API_SPEC} (ADR 0059).
 * - `api: { spec: "…" }` → on (the explicit legacy form, still accepted).
 * - `api: { enabled: false, … }` → off, whatever else is declared.
 * - an `api` block with neither `enabled: true` nor a non-empty string `spec` → off.
 */
export function readApiBinding(manifest: unknown): ApiBinding | undefined {
  const raw = manifest && typeof manifest === "object" ? Reflect.get(manifest, "api") : undefined;
  if (!raw || typeof raw !== "object") return undefined;
  const enabled = Reflect.get(raw, "enabled");
  if (enabled === false) return undefined;
  const specRaw = Reflect.get(raw, "spec");
  const explicitSpec = typeof specRaw === "string" && specRaw.trim().length > 0 ? specRaw.trim() : undefined;
  if (!explicitSpec && enabled !== true) return undefined;
  const dir = Reflect.get(raw, "dir");
  const validateResponses = Reflect.get(raw, "validateResponses");
  const eject = Reflect.get(raw, "eject");
  const docs = Reflect.get(raw, "docs");
  // Trim benign manifest whitespace so it can't produce hard-to-diagnose path/import failures.
  return {
    spec: explicitSpec ?? DEFAULT_API_SPEC,
    dir: typeof dir === "string" && dir.trim().length > 0 ? dir.trim() : undefined,
    validateResponses:
      validateResponses === "dev" || validateResponses === "always" || validateResponses === "never"
        ? validateResponses
        : undefined,
    eject: eject === true,
    // Docs default ON (spec-first apps get Swagger for free); `false` disables; a non-empty
    // string overrides the route. Anything else (including whitespace) falls back to the default.
    docs: docs === false ? false : typeof docs === "string" && docs.trim().length > 0 ? docs.trim() : true,
  };
}
