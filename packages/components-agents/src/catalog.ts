// The agent-components catalog: one declaration per palette component, and the
// single builder that turns each into a Camunda element template. The JSON under
// `components/` is GENERATED from this module (`npm run gen`); the drift test in
// catalog.test.ts fails if the committed files disagree with it.
import { DECISION_RESULT, HEADER, INPUT, PROPERTY, RANKS, RESULT_FIELDS, type Rank } from "./envelope.ts";

/** The element-template schema version the console's modeler pins
 * (`@camunda/zeebe-element-templates-json-schema` in the console). */
export const SCHEMA_VERSION = "0.44.0";
export const SCHEMA_URL = `https://unpkg.com/@camunda/zeebe-element-templates-json-schema@${SCHEMA_VERSION}/resources/schema.json`;

/** Palette group every component in this pack is listed under. */
export const CATEGORY = { id: "io.nanobpm.agents", name: "Agents" } as const;

/** How a component sets `zeebe:taskDefinition:type`. */
export type JobTypeSpec =
  /** A named component pinned to one job type. */
  | { kind: "fixed"; type: string }
  /** The generic component: pick a rank. */
  | { kind: "rank" }
  /** The escape hatch: any `rank[:cap[+cap…]]` job type. */
  | { kind: "custom" };

export interface ComponentDef {
  /** File stem under components/ and the template id suffix. */
  slug: string;
  name: string;
  description: string;
  jobType: JobTypeSpec;
  /** Serve as a decision task (`protocol: decide`). */
  decide?: boolean;
  /** Badge colour of the generated icon. */
  color: string;
  /** One/two-letter badge of the generated icon. */
  glyph: string;
}

const RANK_COLORS: Record<Rank, string> = {
  principal: "#7c3aed",
  senior: "#2563eb",
  junior: "#059669",
  decider: "#d97706",
};

/** The curated tray (ADR 0033: concrete, named components) followed by the
 * generic escape hatches. */
export const CATALOG: readonly ComponentDef[] = [
  {
    slug: "senior-code-review",
    name: "Senior · Code Review",
    description: "A senior CLI agent reviews a repository branch and (optionally) opens a PR.",
    jobType: { kind: "fixed", type: "senior:code-review" },
    color: RANK_COLORS.senior,
    glyph: "CR",
  },
  {
    slug: "principal-architect",
    name: "Principal · Architect",
    description: "A principal CLI agent designs or reviews the architecture of a change.",
    jobType: { kind: "fixed", type: "principal:architecture" },
    color: RANK_COLORS.principal,
    glyph: "A",
  },
  {
    slug: "junior-implement",
    name: "Junior · Implement",
    description: "A junior CLI agent implements a scoped task on a branch.",
    jobType: { kind: "fixed", type: "junior:implement" },
    color: RANK_COLORS.junior,
    glyph: "I",
  },
  {
    slug: "decider-approve",
    name: "Decider · Approve",
    description: "A decider agent answers an approval decision (decide protocol: one decision run, no agent loop).",
    jobType: { kind: "fixed", type: "decider:approve" },
    decide: true,
    color: RANK_COLORS.decider,
    glyph: "D",
  },
  {
    slug: "agent-task",
    name: "Agent Task",
    description: "A generic agent task: pick the worker rank that serves it.",
    jobType: { kind: "rank" },
    color: "#475569",
    glyph: "AG",
  },
  {
    slug: "agent-task-custom",
    name: "Agent Task · Custom job type",
    description: "A generic agent task for any job type on the rank×capability matrix (rank, rank:cap, rank:cap1+cap2).",
    jobType: { kind: "custom" },
    color: "#475569",
    glyph: "*",
  },
];

/** `rank`, `rank:cap`, `rank:cap1+cap2` — the worker job-type matrix. */
/** One capability: the worker lowercases capabilities and accepts the
 * JOB_TYPE_TOKEN_RE characters minus its `:`/`+` delimiters (c8ctl-plugin-nano
 * work/agent-command.mjs), so `senior:node.js` and `senior:code_review` are valid. */
const CAPABILITY = "[a-z0-9_][a-z0-9_.-]*";
export const JOB_TYPE_PATTERN = `^(${RANKS.join("|")})(:${CAPABILITY}(\\+${CAPABILITY})*)?$`;

const titleCase = (s: string): string => s.charAt(0).toUpperCase() + s.slice(1);

/** A round badge icon as an SVG data URI (no external assets to ship). */
export function iconFor(def: ComponentDef): string {
  const svg =
    `<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24'>` +
    `<circle cx='12' cy='12' r='11' fill='${def.color}'/>` +
    `<text x='12' y='16' font-family='sans-serif' font-size='${def.glyph.length > 1 ? 9 : 12}' ` +
    `font-weight='700' text-anchor='middle' fill='#ffffff'>${def.glyph}</text></svg>`;
  return `data:image/svg+xml,${encodeURIComponent(svg)}`;
}

type Json = null | boolean | number | string | Json[] | { [k: string]: Json };
type Prop = { [k: string]: Json };

function jobTypeProperty(spec: JobTypeSpec): Prop {
  const binding = { type: "zeebe:taskDefinition:type" };
  switch (spec.kind) {
    case "fixed":
      return { type: "Hidden", value: spec.type, binding };
    case "rank":
      return {
        label: "Worker rank",
        description: "The job type: which worker rank serves this task.",
        group: "agent",
        type: "Dropdown",
        value: "senior",
        choices: RANKS.map((r) => ({ name: titleCase(r), value: r })),
        binding,
      };
    case "custom":
      return {
        label: "Job type",
        description: "rank, rank:capability or rank:cap1+cap2 (e.g. senior:code-review). Must match a job type a worker subscribes to.",
        group: "agent",
        type: "String",
        value: "senior",
        binding,
        constraints: {
          notEmpty: true,
          pattern: { value: JOB_TYPE_PATTERN, message: "Use rank, rank:capability or rank:cap1+cap2 (lowercase)." },
        },
      };
  }
}

const header = (key: string): Json => ({ type: "zeebe:taskHeader", key });

/** Agent-loop inputs: a free-text prompt plus verbatim appended context. */
function agentInputs(): Prop[] {
  return [
    {
      label: "Prompt / task",
      description: "What the agent should do. Supports FEEL (= \"Review \" + prTitle).",
      group: "agent",
      type: "Text",
      feel: "optional",
      binding: { type: "zeebe:input", name: INPUT.prompt },
      constraints: { notEmpty: true },
    },
    {
      label: "Additional context",
      description: "Appended verbatim to the prompt (e.g. reviewer feedback). Leave empty for none.",
      group: "agent",
      type: "Text",
      feel: "optional",
      optional: true,
      binding: { type: "zeebe:input", name: INPUT.appendPrompt },
    },
  ];
}

/** Decide-protocol inputs. The worker parses the prompt as the decision JSON
 * document, so nothing may be appended to it: per-instance context travels as
 * `decisionState` (the decision's `state`), never as `appendPrompt`. */
function decideInputs(): Prop[] {
  return [
    {
      label: "Decision document (JSON)",
      description:
        'The decision as a JSON object, e.g. {"question": "Approve this change?", "options": ["approve", "reject"], "criteria": "..."} or {"questions": {...}}. Must parse as JSON.',
      group: "agent",
      type: "Text",
      feel: "optional",
      binding: { type: "zeebe:input", name: INPUT.prompt },
      constraints: { notEmpty: true },
    },
    {
      label: "Decision state",
      description: "Evidence the decider weighs (FEEL, e.g. = { pr: prUrl, feedback: reviewerFeedback }). Empty = the job's non-plumbing variables.",
      group: "agent",
      type: "Text",
      feel: "required",
      optional: true,
      binding: { type: "zeebe:input", name: INPUT.decisionState },
    },
  ];
}

function repositoryProperties(): Prop[] {
  return [
    {
      label: "Repository",
      description: "Git clone URL the agent works in (e.g. https://github.com/owner/repo.git). Leave empty for a repository-less task.",
      group: "repository",
      type: "String",
      optional: true,
      binding: header(HEADER.repositoryUrl),
    },
    {
      label: "Ref",
      description: "Branch or tag to check out. Empty = the repository's default branch.",
      group: "repository",
      type: "String",
      optional: true,
      binding: header(HEADER.repositoryRef),
    },
    {
      label: "Base ref",
      description: "Also fetch this branch so the agent can diff base...head (e.g. main).",
      group: "repository",
      type: "String",
      optional: true,
      binding: header(HEADER.repositoryBaseRef),
    },
    {
      label: "Branch to create",
      description: "Create and commit to this branch (pushed after the run).",
      group: "repository",
      type: "String",
      optional: true,
      binding: header(HEADER.branchCreate),
    },
    {
      label: "Allow the agent to open a PR",
      group: "repository",
      type: "Dropdown",
      value: "false",
      choices: [
        { name: "No", value: "false" },
        { name: "Yes", value: "true" },
      ],
      binding: header(HEADER.allowPr),
    },
    {
      label: "PR base branch",
      description: "Branch a PR targets. Empty = the repository's default branch.",
      group: "repository",
      type: "String",
      optional: true,
      binding: header(HEADER.prBase),
    },
  ];
}

function agentOutput(): Prop {
  return {
    label: "Result variable",
    description: "Process variable that receives the agent's result: { status, summary, pr, branch, commits, pushed, pullRequest, agent, exitCode }.",
    group: "output",
    type: "String",
    value: "agentResult",
    binding: {
      type: "zeebe:output",
      source: `= { ${RESULT_FIELDS.map((f) => `${f}: ${f}`).join(", ")} }`,
    },
  };
}

/** A decide job completes with `decision: { answers, model, attempts }`,
 * not the agent-loop result fields. */
function decideOutput(): Prop {
  return {
    label: "Result variable",
    description: "Process variable that receives the decision: { answers, model, attempts }.",
    group: "output",
    type: "String",
    value: "agentResult",
    binding: { type: "zeebe:output", source: `= ${DECISION_RESULT}` },
  };
}

/** Build the element template for one catalog entry. */
export function buildTemplate(def: ComponentDef): Prop {
  const properties: Prop[] = [jobTypeProperty(def.jobType)];
  if (def.decide) {
    properties.push({
      type: "Hidden",
      value: "decide",
      binding: { type: "zeebe:property", name: PROPERTY.protocol },
    });
  }
  // The worker's decide branch settles before repository provisioning, so
  // repository controls only apply to agent-loop templates.
  properties.push(...(def.decide ? decideInputs() : [...agentInputs(), ...repositoryProperties()]));
  properties.push(def.decide ? decideOutput() : agentOutput());
  return {
    $schema: SCHEMA_URL,
    id: `io.nanobpm.agents.${def.slug}`,
    name: def.name,
    description: def.description,
    version: 1,
    category: { ...CATEGORY },
    icon: { contents: iconFor(def) },
    appliesTo: ["bpmn:Task"],
    elementType: { value: "bpmn:ServiceTask" },
    groups: [
      { id: "agent", label: "Agent" },
      ...(def.decide ? [] : [{ id: "repository", label: "Repository & PR" }]),
      { id: "output", label: "Output" },
    ],
    properties,
  };
}

/** Pack-relative path of a component's template file. */
export const componentPath = (def: ComponentDef): string => `components/${def.slug}.json`;

/** Canonical on-disk serialisation (what `npm run gen` writes). */
export const serialize = (template: Prop): string => `${JSON.stringify(template, null, 2)}\n`;
