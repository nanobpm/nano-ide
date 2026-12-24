# Review guide for nano-ide

This is the one review guide for this repo. Copilot and every nano-workforce reviewer read it.

## What failure means here — always Important
- Engine or runtime semantics that diverge from Zeebe/BPMN parity, or lose or duplicate a job, token or variable.
- A broken public contract of a published `@nanobpm/*` package (exports, wire shapes, MCP tools) without a `!`/`BREAKING CHANGE` title.
- A guard or check that fails open (auth, PII gate, validation) or a migration that is destructive or edits a merged one.
- Personal data reaching the Urban context, logs or published artefacts.
- A flaky test, a new warning, an `as T` cast without a justified `biome-ignore`, or a duplicated source of truth.

## How to report a finding
- Every behaviour claim needs `file:line` evidence and a concrete failing input or scenario.
- If the bug is one instance of a pattern, say so and name the pattern, so the whole class gets fixed.
- Start a style or naming comment with `Nit:`.

## Skip — CI already enforces these
- `npm run lint` (Biome, incl. the no-`as T` plugin), `validate`, `build`, `typecheck`, `npm test`.
- MCP and conformance checks, engine e2e, browser and Deno tests, IntelliSense checks, `check:pii`.
- Migration prefixes (`scripts/check-migrations.mjs`), peer-dependency floors, publish drift, Conventional PR title.
- Versions, CHANGELOGs and release commits: release-please owns them.
- Generated files (`dist/`, `nano-generated/`, `*.tsbuildinfo`) and lockfiles (`package-lock.json`, committed `Cargo.lock`).

## Nits
- Style and naming are nits: at most 5 per review, and only on the first review of a PR.
- Nits beyond that cap are declined with a pointer to this guide.

## Re-review
- Review only the delta since your last review.
- Don't re-raise a point already resolved, or declined with a rationale.
