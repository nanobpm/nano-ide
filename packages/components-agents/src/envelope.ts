// The agent task-envelope contract these element templates author against.
//
// Source of truth: jwulf/c8ctl-plugin-nano `work/task-envelope.mjs`,
// `work/auto-enrol.mjs`, `work/work-command.mjs` and `lib/hires.mjs`
// (issue jwulf/c8ctl-plugin-nano#8). That repo is a separate, non-npm runtime,
// so this module is the ONE place in nano-ide that mirrors its names; every
// template in `components/` is generated from here (src/generate.ts) and a drift
// test pins the committed JSON to this module. Change a name here, never in a
// template.

/** Reserved input-envelope namespace. Headers are read as flattened dotpaths
 * (`io.nanobpm.agentTask.repository.url`) and coerced from strings. */
export const AGENT_TASK_NS = "io.nanobpm.agentTask";

/** Completion variable carrying the result envelope (schema v1). Its dotted
 * name is a single top-level variable, which FEEL cannot address (a dotted
 * reference is member access), so templates map the flat completion variables
 * listed in {@link RESULT_FIELDS} instead. */
export const AGENT_RESULT_KEY = "io.nanobpm.agentResult";

/** Worker ranks (`RANKS` in lib/hires.mjs). The job-type matrix is
 * `rank`, `rank:cap`, `rank:cap1+cap2`. */
export const RANKS = ["principal", "senior", "junior", "decider"] as const;
export type Rank = (typeof RANKS)[number];

/** Static, model-authored envelope defaults: `zeebe:taskHeader` keys, as
 * dotpaths under {@link AGENT_TASK_NS}. */
export const HEADER = {
  repositoryUrl: `${AGENT_TASK_NS}.repository.url`,
  repositoryRef: `${AGENT_TASK_NS}.repository.ref`,
  repositoryBaseRef: `${AGENT_TASK_NS}.repository.baseRef`,
  branchCreate: `${AGENT_TASK_NS}.branch.create`,
  allowPr: `${AGENT_TASK_NS}.task.allowPr`,
  prBase: `${AGENT_TASK_NS}.task.prBase`,
  /** Toolchain selection (c8ctl-plugin-nano#8 design: the sandbox image is the
   * toolchain, chosen per job by logical name, resolved against the worker's
   * digest-pinned allowlist). */
  toolchain: `${AGENT_TASK_NS}.runtime.toolchain`,
  /** Explicit image ref; the worker ignores it unless started with
   * `--allow-any-image` (deny-by-default trust boundary). */
  image: `${AGENT_TASK_NS}.runtime.image`,
} as const;

/** `zeebe:property` (extension property) names the worker scans in the
 * deployed BPMN XML (work/auto-enrol.mjs). */
export const PROPERTY = {
  /** `decide` marks a decision task served by a `protocol: decide` worker. */
  protocol: `${AGENT_TASK_NS}.protocol`,
} as const;

/** Per-instance FEEL inputs. A `zeebe:input` target containing dots is written
 * as a NESTED variable (Zeebe parity), never as the flattened dotpath the
 * envelope reader expects, so per-instance values use the plain variables the
 * worker reads directly: `prompt` (base prompt when no header/linked-resource
 * prompt is set) and `appendPrompt` (appended verbatim). */
export const INPUT = {
  prompt: "prompt",
  appendPrompt: "appendPrompt",
} as const;

/** Flat completion variables the worker sets alongside the result envelope
 * (work/work-command.mjs): the agent's own result vars (`status`, `summary`,
 * `pr`) plus the git outcome. Unset ones evaluate to null. */
export const RESULT_FIELDS = [
  "status",
  "summary",
  "pr",
  "branch",
  "commits",
  "pushed",
  "pullRequest",
  "agent",
  "exitCode",
] as const;

/** Logical toolchain names offered by the Toolchain dropdown. They MUST match
 * the worker allowlist names (`work --toolchain rust=…@sha256:…`); the template
 * offers the menu, the worker owns the digest pin. */
export const TOOLCHAINS = ["generalist", "rust", "python", "node", "go"] as const;
export type Toolchain = (typeof TOOLCHAINS)[number];
export const DEFAULT_TOOLCHAIN: Toolchain = "generalist";
