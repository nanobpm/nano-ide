# @nanobpm/nano-ide-components-agents

Agent components for the Nano RAD console: a component pack (ADR 0033) of
**element templates** for the agent job workers of
[`c8ctl-plugin-nano`](https://github.com/jwulf/c8ctl-plugin-nano) (`c8ctl nano work`).

Drag a component off the **Agents** palette group and you get a service task
already bound to the agent's job type and wired to the agent **task envelope**
(`io.nanobpm.agentTask`). You do not configure a blank task by hand.

## Install

Install the pack from the console's extension manager (search
`nano-ide-components-agents`), or add it to a pack directory:

```sh
npm install @nanobpm/nano-ide-components-agents
```

`nano-ide.ext.json` declares the templates in `components[]`. The host resolves
them (`extensions::pack_component_templates`) and the console merges them under
the project's own components in the palette and template chooser. The pack is
`kind: "app"` with no project templates, so it only adds components (the host's
`ExtKind` has no dedicated component kind, and `components[]` is read whatever the kind).

## Components

| Component | Job type | Notes |
|---|---|---|
| Senior · Code Review | `senior:code-review` | |
| Principal · Architect | `principal:architecture` | |
| Junior · Implement | `junior:implement` | |
| Decider · Approve | `decider:approve` | Stamps `io.nanobpm.agentTask.protocol = decide`, the worker must still run a `protocol: decide` profile (see below) |
| Agent Task | dropdown: `principal` / `senior` / `junior` / `decider` | Generic, pick a rank |
| Agent Task · Custom job type | any `rank`, `rank:cap`, `rank:cap1+cap2` | Escape hatch for job types the named set does not cover |

`zeebe:taskDefinition:type` is the join to the worker's rank×capability job-type
matrix: a worker hired with that rank and capability serves the task. Start the
worker with the job type explicitly (for example `c8ctl nano work <profile>`). These
templates do not add the `zeebe:agentDefinition` external-agent marker that
`work --auto` discovers, because element templates cannot bind that element.

## What each property binds

| Property | Binding | Envelope field |
|---|---|---|
| Prompt / task | `zeebe:input` `prompt` (FEEL) | base prompt, per instance |
| Additional context | `zeebe:input` `appendPrompt` (FEEL, optional) | appended verbatim |
| Repository | `zeebe:taskHeader` `io.nanobpm.agentTask.repository.url` | static default |
| Ref / Base ref | `…repository.ref` / `…repository.baseRef` | static default |
| Branch to create | `…branch.create` | static default |
| Allow the agent to open a PR | `…task.allowPr` (`"true"`/`"false"`) | static default |
| PR base branch | `…task.prBase` | static default |
| Result variable | `zeebe:output` | `{ status, summary, pr, branch, commits, pushed, pullRequest, agent, exitCode }` |

The repository/branch/PR rows apply to agent-loop templates only: the worker's
decide branch settles before repository provisioning, so **Decider · Approve**
does not offer them.

The worker merges headers (defaults) with variables (overrides). Two limits of
BPMN decide the binding choices:

- **Per-instance values use plain variables.** A `zeebe:input` whose target has
  dots (`io.nanobpm.agentTask.repository.url`) creates a *nested* variable, and the
  envelope reader never sees it. So the FEEL inputs are the plain `prompt` and
  `appendPrompt` variables the worker reads directly, and repository/branch/PR
  settings are static headers.
- **The result envelope is a dotted variable name.** `io.nanobpm.agentResult` is a
  single top-level variable that FEEL reads as member access, so the output
  mapping collects the flat completion variables the worker also sets.

Runtime selection (toolchain / container image) is not offered yet: the
worker's envelope normalizer does not read `runtime.*`, so a template control
for it would be silently ignored. It will be added with worker support.

### Decide tasks (Decider · Approve)

A decide worker runs one decision instead of an agent loop and parses the prompt
as the **decision JSON document** (e.g. `{"question": "Approve?", "options":
["approve", "reject"], "criteria": "…"}`). So this template has no
**Additional context** field (appended text would break the JSON); per-instance
evidence goes in **Decision state** (`decisionState`). The job completes with
`decision: { answers, model, attempts }`, which the output maps into the result
variable (`= decision`).

**Serve `decider:approve` with a `protocol: decide` worker profile.** The worker
picks its protocol from its profile (or the equivalent environment override),
not from the job: the template's `io.nanobpm.agentTask.protocol = decide` header
only steers `c8ctl nano work --auto` enrolment. A profile without a protocol
defaults to `pipe`, so if you start a non-decide profile explicitly
(`c8ctl nano work <profile>`) against `decider:approve`, the worker runs an agent
loop on the decision JSON and never returns a `decision`. The profile also
needs a harness `command` (the worker rejects a profile without one) and the
`approve` capability (the worker derives its job types from `rank` ×
`capabilities`, so `decider` alone does not subscribe to `decider:approve`).
A minimal decider profile looks like:

```yaml
# a decider worker profile
rank: decider
protocol: decide
command: <your decide harness command>
capabilities: [approve]
```

Then start it with `c8ctl nano work <that-profile>`.

## Worked example: a review process

1. Drag **Senior · Code Review** onto a process.
2. Set **Prompt / task** to `= "Review PR #" + string(prNumber) + " for correctness and tests."`.
3. Set **Repository** to `https://github.com/owner/repo.git`, **Base ref** to `main`.
4. Leave **Result variable** as `agentResult`, then branch an exclusive gateway on
   `agentResult.status`.

The stamped task looks like this:

```xml
<bpmn:serviceTask id="review" name="Review PR"
    zeebe:modelerTemplate="io.nanobpm.agents.senior-code-review" zeebe:modelerTemplateVersion="1">
  <bpmn:extensionElements>
    <zeebe:taskDefinition type="senior:code-review" />
    <zeebe:ioMapping>
      <zeebe:input source="= &#34;Review PR #&#34; + string(prNumber) + &#34; for correctness and tests.&#34;" target="prompt" />
      <zeebe:output source="= { status: status, summary: summary, pr: pr, branch: branch, commits: commits, pushed: pushed, pullRequest: pullRequest, agent: agent, exitCode: exitCode }" target="agentResult" />
    </zeebe:ioMapping>
    <zeebe:taskHeaders>
      <zeebe:header key="io.nanobpm.agentTask.repository.url" value="https://github.com/owner/repo.git" />
      <zeebe:header key="io.nanobpm.agentTask.repository.baseRef" value="main" />
      <zeebe:header key="io.nanobpm.agentTask.task.allowPr" value="false" />
    </zeebe:taskHeaders>
  </bpmn:extensionElements>
</bpmn:serviceTask>
```

Then run a worker for the job type, for example a profile hired as
`senior` with capability `code-review`.

## Developing

The templates in `components/` are **generated**. Edit `src/catalog.ts` (the
components) or `src/envelope.ts` (the worker contract names), then:

```sh
npm run gen    # rewrite components/*.json
npm test       # drift, manifest, schema (0.44.0, the console's pin) and envelope checks
```
