// The manifest `api` binding reader (ADR 0058 / ADR 0059) — the ONE place that decides whether an
// app declares an OpenAPI surface and which spec/dir it uses. The runtime mount, `urban gen`, the
// operation scaffolder, `urban check` and the testkit all read the binding through this module. The
// reader and its defaults are owned by `@nanobpm/nano-app-schema`, which the Nano console reads the
// binding through too, so convention-over-config defaults can never drift between them.

export {
  DEFAULT_API_DIR,
  DEFAULT_API_SPEC,
  readApiBinding,
  type ResolvedApiBinding as ApiBinding,
} from "@nanobpm/nano-app-schema";
