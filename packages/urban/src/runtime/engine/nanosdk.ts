// The Urban runtime's single engine client. Every path to a Nano engine — deploy,
// instance creation, message publication, user tasks, and job workers — routes
// through one oca-js (`@camunda8/orchestration-cluster-api`) client (ADR 0055). oca-js
// ships Falcon natively: with `CAMUNDA_WORKER_TRANSPORT=auto` its job workers upgrade to
// the Falcon WebSocket protocol on a Nano server — authenticating the upgrade with the
// client's own auth headers for every strategy (BEARER, BASIC, OAUTH) — and fall back to
// REST everywhere else. The transport each worker actually selected is logged.
//
// oca-js is a direct dependency, but it is imported lazily (via an
// indirected specifier) so a caller that injects its own client — unit tests, the
// Deno smoke, or an author bringing the embedded transport — never loads it, keeping
// a dependency-free import graph for those paths.

import type {
  EngineClient,
  AgentHistoryFilter,
  AgentHistoryRecord,
  AgentInstanceFilter,
  AgentInstanceMetrics,
  AgentInstanceSearchQuery,
  AgentHistorySearchQuery,
  AgentInstanceSummary,
  SearchPage,
  SearchPageInfo,
  ElementInstanceState,
  ElementInstanceSummary,
  ElementInstanceFilter,
  ElementInstanceSearchQuery,
  ElementInstanceWaitState,
  ElementInstanceWaitStateFilter,
  ElementInstanceWaitStateSearchQuery,
  WaitStateType,
  EngineJob,
  FormSchema,
  IncidentFilter,
  IncidentSearchQuery,
  IncidentState,
  IncidentSummary,
  JobFilter,
  JobSearchQuery,
  JobHandler,
  JobSummary,
  CreatedProcessInstance,
  ProcessInstanceFilter,
  ProcessInstanceSearchQuery,
  ProcessInstanceSnapshot,
  ProcessInstanceState,
  UserTaskFilter,
  UserTaskSearchFilter,
  UserTaskSearchQuery,
  UserTaskSummary,
  VariableFilter,
  VariableSearchQuery,
  VariableSummary,
  RegisterWorkerOptions,
  WorkerSubscription,
} from "../core/host.ts";
import type {
  TranscriptContentBlock,
  TranscriptContentType,
  TranscriptToolCall,
  TranscriptTurnMetrics,
  TranscriptTurnRole,
} from "@nanobpm/agentic/transcript";
import type { AgentInstanceHistoryRoleEnum, JobFilter as GeneratedJobFilter } from "@nanobpm/engine-wasm/readmodel-types";
import { assertDeployedWaitStateType, emptySearchPageInfo, isBpmnError, isProcessInstanceState } from "../core/host.ts";
import {
  pickProcessDefinitionIdentity,
  presentEngineKey,
  presentString,
} from "../core/process-identity.ts";
import {
  buildFormSchema,
  parseFormSchema,
  pickFormLinkage,
  resolveFormIdentifier,
} from "../core/form-contract.ts";
import type { EngineSdkClient } from "./sdk.ts";
import { isRecord } from "../core/guards.ts";
import { processGlobal } from "../adapters/globals.ts";
import { SearchFilterValidationError } from "../core/search-filter-error.ts";
import { DEFAULT_WORKER_SETTLE_TIMEOUT_MS, WorkerSettlementError } from "../core/modules/workers.ts";
import { applyAmbientLineage } from "../core/lineage.ts";
import { isNonRetryableError } from "../core/required-vars.ts";
import { isRetryLaterError, planRetryLater, RETRY_LATER_UNTIL_VARIABLE, retryLaterHandlerVariables } from "../core/retry-later.ts";
import type { RetryLaterLike } from "../core/retry-later.ts";
import { measuringFetch, meterResponses } from "./transport-metrics.ts";
import type { HttpResponseHook } from "./transport-metrics.ts";

/** Coerce an engine response's process-instance key to a non-empty string, or
 * throw — a missing key means a malformed/partial response, not a real instance. */
export function requireProcessInstanceKey(key: string | number | null | undefined): string {
  if (key == null || key === "") {
    throw new Error("engine response missing processInstanceKey/key");
  }
  return String(key);
}

/** Map the engine's process-instance `state` onto the transport-agnostic
 *  {@link ProcessInstanceState} union, or `undefined` for an unrecognized value
 *  (which the caller skips rather than mis-reconciling). Case-insensitive so a
 *  future casing tweak on the engine side doesn't silently drop instances. */
export function normalizeProcessInstanceState(
  raw: unknown,
): ProcessInstanceState | undefined {
  if (typeof raw !== "string") return undefined;
  const upper = raw.toUpperCase();
  return isProcessInstanceState(upper) ? upper : undefined;
}

/** Map the engine's element-instance `state` onto the transport-agnostic
 *  {@link ElementInstanceState} union, or `undefined` for an unrecognized value (which the
 *  caller skips rather than surfacing a malformed row). Case-insensitive so a future casing
 *  tweak on the engine side doesn't silently drop element instances. Kept separate from
 *  {@link normalizeProcessInstanceState} — the two model distinct engine enums (process state
 *  adds the process-only `SUSPENDED`), so element and process state evolve without a hidden coupling. */
export function normalizeElementInstanceState(
  raw: unknown,
): ElementInstanceState | undefined {
  if (typeof raw !== "string") return undefined;
  switch (raw.toUpperCase()) {
    case "ACTIVE":
      return "ACTIVE";
    case "COMPLETED":
      return "COMPLETED";
    case "TERMINATED":
      return "TERMINATED";
    default:
      return undefined;
  }
}

/** Map the engine's wait-state `waitStateType` onto the transport-agnostic
 *  {@link WaitStateType} union, or `undefined` for an unrecognized value. Case-insensitive
 *  so a casing tweak doesn't silently drop parks. */
export function normalizeWaitStateType(raw: unknown): WaitStateType | undefined {
  if (typeof raw !== "string") return undefined;
  switch (raw.toUpperCase()) {
    case "JOB":
      return "JOB";
    case "MESSAGE":
      return "MESSAGE";
    case "USER_TASK":
      return "USER_TASK";
    case "TIMER":
      return "TIMER";
    case "SIGNAL":
      return "SIGNAL";
    case "CONDITION":
      return "CONDITION";
    default:
      return undefined;
  }
}

/** Map the engine's incident `state` onto the transport-agnostic {@link IncidentState} union,
 *  falling back to `"UNKNOWN"` for an unrecognized/absent value (an incident is never dropped
 *  for an odd state — unlike element/process rows, whose state is a hard identity field — so a
 *  caller still sees the fault). Case-insensitive so a casing tweak doesn't mis-map. */
export function normalizeIncidentState(raw: unknown): IncidentState {
  if (typeof raw !== "string") return "UNKNOWN";
  switch (raw.toUpperCase()) {
    case "ACTIVE":
      return "ACTIVE";
    case "MIGRATED":
      return "MIGRATED";
    case "PENDING":
      return "PENDING";
    case "RESOLVED":
      return "RESOLVED";
    default:
      return "UNKNOWN";
  }
}

// Engine-key / process-definition-identity normalization now lives in the shared, adapter-agnostic
// `../core/process-identity.ts` (imported above), so this adapter's `createInstance` and
// `searchProcessInstances` run the *same* mapping — see that module's header for the drift class
// this removes. The WASM test adapter (`@nanobpm/urban-testkit`) imports the same normalizer, so
// both adapters run one implementation.

/** The non-empty, trimmed string form of a *required* engine key, or throws when the value is
 *  absent/blank (including a whitespace-only string). A mutating seam operation addresses a
 *  single entity by key, so a blank key is a caller bug that must fail fast with an actionable
 *  message rather than reach the engine as an empty path segment / invalid changeset and surface
 *  an opaque transport error. Reuses {@link presentEngineKey}'s trim-and-coerce rule so a padded
 *  key like `" 5 "` is normalized identically to how read paths resolve it. */
function requireEngineKey(value: unknown, name: string): string {
  const key = presentEngineKey(value);
  if (key === undefined) {
    throw new Error(`${name} must be a non-empty key`);
  }
  return key;
}

/** A required text field (a wait-state discriminator's `jobType`/`messageName`/`signalName`),
 *  or `undefined` when absent or blank — the caller skips the row rather than emitting a typed
 *  wait state carrying an empty required string. Returns the trimmed value, matching the
 *  presence rule used for keys, so surrounding whitespace can never leak into a result. */
function presentText(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed === "" ? undefined : trimmed;
}

/** The element type carried on an element-instance/wait-state row. The Camunda SDK DTO calls
 *  it `type`; a plain REST/Rust-engine body may call it `elementType`. Accept either. */
function pickElementType(row: Record<string, unknown>): string | undefined {
  return presentText(row.elementType) ?? presentText(row.type);
}

/** Map one engine element-instance row onto an {@link ElementInstanceSummary}, or `undefined`
 *  when the row is malformed (missing key/elementId/process instance, or an unrecognized
 *  state). The single source of truth both `searchElementInstances` and `getElementInstance`
 *  extract through, so the two cannot drift. */
export function mapElementInstanceRow(
  row: Record<string, unknown>,
  log: Log,
): ElementInstanceSummary | undefined {
  const elementInstanceKey = presentEngineKey(row.elementInstanceKey);
  if (elementInstanceKey === undefined) {
    log("warn", "skipping element instance with no key in engine response");
    return undefined;
  }
  const processInstanceKey = presentEngineKey(row.processInstanceKey);
  if (processInstanceKey === undefined) {
    log("warn", "skipping element instance with no processInstanceKey in engine response", {
      elementInstanceKey,
    });
    return undefined;
  }
  const elementId = typeof row.elementId === "string" && row.elementId.trim() !== ""
    ? row.elementId.trim()
    : undefined;
  if (elementId === undefined) {
    log("warn", "skipping element instance with no elementId in engine response", {
      elementInstanceKey,
    });
    return undefined;
  }
  const state = normalizeElementInstanceState(row.state);
  if (state === undefined) {
    log("warn", "skipping element instance with unrecognized state", {
      elementInstanceKey,
      state: String(row.state),
    });
    return undefined;
  }
  const elementType = pickElementType(row);
  const startDate = presentText(row.startDate);
  const endDate = presentText(row.endDate);
  return {
    elementInstanceKey,
    processInstanceKey,
    elementId,
    ...(elementType ? { elementType } : {}),
    state,
    ...(startDate ? { startDate } : {}),
    ...(endDate ? { endDate } : {}),
  };
}

/** Map one engine wait-state row onto an {@link ElementInstanceWaitState}, or `undefined`
 *  when the row is malformed (missing identity, or an unrecognized `waitStateType`). The
 *  Camunda SDK nests the park-specific fields under `details`; a plain REST body may inline
 *  them — read `details` first, then fall back to the row itself, so both wire shapes map. */
export function mapElementInstanceWaitStateRow(
  row: Record<string, unknown>,
  log: Log,
): ElementInstanceWaitState | undefined {
  const elementInstanceKey = presentEngineKey(row.elementInstanceKey);
  const processInstanceKey = presentEngineKey(row.processInstanceKey);
  const elementId = typeof row.elementId === "string" && row.elementId.trim() !== ""
    ? row.elementId.trim()
    : undefined;
  if (elementInstanceKey === undefined || processInstanceKey === undefined || elementId === undefined) {
    log("warn", "skipping element-instance wait state with incomplete identity in engine response");
    return undefined;
  }
  const details = isRecord(row.details) ? row.details : row;
  const waitStateType = normalizeWaitStateType(details.waitStateType ?? row.waitStateType);
  if (waitStateType === undefined) {
    log("warn", "skipping element-instance wait state with unrecognized waitStateType", {
      elementInstanceKey,
      waitStateType: String(details.waitStateType ?? row.waitStateType),
    });
    return undefined;
  }
  const elementType = pickElementType(row);
  const base = {
    elementInstanceKey,
    processInstanceKey,
    elementId,
    ...(elementType ? { elementType } : {}),
  };
  switch (waitStateType) {
    case "JOB": {
      // `jobType` is the required discriminator of a JOB park; without it the row is malformed.
      const jobType = presentText(details.jobType);
      if (jobType === undefined) {
        log("warn", "skipping JOB wait state with no jobType in engine response", {
          elementInstanceKey,
        });
        return undefined;
      }
      const jobKey = presentEngineKey(details.jobKey);
      return { ...base, waitStateType, jobType, ...(jobKey ? { jobKey } : {}) };
    }
    case "MESSAGE": {
      // `messageName` is the required discriminator of a MESSAGE park.
      const messageName = presentText(details.messageName);
      if (messageName === undefined) {
        log("warn", "skipping MESSAGE wait state with no messageName in engine response", {
          elementInstanceKey,
        });
        return undefined;
      }
      const correlationKey = presentText(details.correlationKey);
      return {
        ...base,
        waitStateType,
        messageName,
        ...(correlationKey ? { correlationKey } : {}),
      };
    }
    case "USER_TASK": {
      // `userTaskKey` is the required identity of a USER_TASK park; without it the row is
      // malformed. Skip it (like the missing-identity guards above) rather than emit a typed
      // wait state carrying an empty key that would break a downstream join.
      const userTaskKey = presentEngineKey(details.taskKey ?? details.userTaskKey);
      if (userTaskKey === undefined) {
        log("warn", "skipping USER_TASK wait state with no userTaskKey in engine response", {
          elementInstanceKey,
        });
        return undefined;
      }
      return { ...base, waitStateType, userTaskKey };
    }
    case "SIGNAL": {
      // `signalName` is the required discriminator of a SIGNAL park.
      const signalName = presentText(details.signalName);
      if (signalName === undefined) {
        log("warn", "skipping SIGNAL wait state with no signalName in engine response", {
          elementInstanceKey,
        });
        return undefined;
      }
      return { ...base, waitStateType, signalName };
    }
    case "TIMER":
      return { ...base, waitStateType };
    case "CONDITION":
      return { ...base, waitStateType };
  }
}

/** Map one engine incident row onto an {@link IncidentSummary}, or `undefined` when the row is
 *  malformed (missing the `incidentKey` or the owning `processInstanceKey` — the two identity
 *  fields a caller needs to resolve/act on it). `jobKey`/`elementInstanceKey`/`errorType`/
 *  `errorMessage` are best-effort diagnostics: present when the engine reports them, omitted
 *  otherwise. The single source of truth `searchIncidents` extracts through. */
export function mapIncidentRow(
  row: Record<string, unknown>,
  log: Log,
): IncidentSummary | undefined {
  const incidentKey = presentEngineKey(row.incidentKey);
  if (incidentKey === undefined) {
    log("warn", "skipping incident with no incidentKey in engine response");
    return undefined;
  }
  const processInstanceKey = presentEngineKey(row.processInstanceKey);
  if (processInstanceKey === undefined) {
    log("warn", "skipping incident with no processInstanceKey in engine response", {
      incidentKey,
    });
    return undefined;
  }
  const elementId = presentText(row.elementId);
  const elementInstanceKey = presentEngineKey(row.elementInstanceKey);
  const jobKey = presentEngineKey(row.jobKey);
  const errorType = presentText(row.errorType);
  const errorMessage = presentText(row.errorMessage);
  return {
    incidentKey,
    processInstanceKey,
    ...(elementId ? { elementId } : {}),
    ...(elementInstanceKey ? { elementInstanceKey } : {}),
    ...(jobKey ? { jobKey } : {}),
    ...(errorType ? { errorType } : {}),
    ...(errorMessage ? { errorMessage } : {}),
    state: normalizeIncidentState(row.state),
  };
}

/** Map one engine variable row onto a {@link VariableSummary}, or `undefined` when the row is
 *  malformed (missing the `variableKey`, owning `processInstanceKey`, or `name` — the identity a
 *  caller needs). `value` is the engine's serialized JSON value (a string); a non-string value is
 *  JSON-encoded so the field is always a string a caller can `JSON.parse`. `scopeKey` falls back to
 *  the process-instance key for a process-level variable that omits it. `isTruncated` is the
 *  engine's large-value-clipped flag, defaulting to `false`. The single source of truth
 *  `searchVariables` extracts through. */
export function mapVariableRow(
  row: Record<string, unknown>,
  log: Log,
): VariableSummary | undefined {
  const variableKey = presentEngineKey(row.variableKey);
  if (variableKey === undefined) {
    log("warn", "skipping variable with no variableKey in engine response");
    return undefined;
  }
  const processInstanceKey = presentEngineKey(row.processInstanceKey);
  if (processInstanceKey === undefined) {
    log("warn", "skipping variable with no processInstanceKey in engine response", {
      variableKey,
    });
    return undefined;
  }
  const name = presentText(row.name);
  if (name === undefined) {
    log("warn", "skipping variable with no name in engine response", { variableKey });
    return undefined;
  }
  // A process-level variable is scoped to the process instance itself; the engine may omit
  // `scopeKey` for it, so fall back to the process-instance key rather than dropping the row.
  const scopeKey = presentEngineKey(row.scopeKey) ?? processInstanceKey;
  // The engine serializes `value` as a JSON string. Keep a string as-is; encode any other type
  // (an object/array/number a permissive engine might inline) so the field is always a string the
  // caller can `JSON.parse`.
  const value = typeof row.value === "string" ? row.value : JSON.stringify(row.value ?? null);
  return {
    variableKey,
    name,
    value,
    scopeKey,
    processInstanceKey,
    isTruncated: row.isTruncated === true,
  };
}

/** Map one engine job row onto a {@link JobSummary}, or `undefined` when the row is malformed
 *  (missing the `jobKey`, `type`, or owning `processInstanceKey`). `worker`/`retries`/`elementId`/
 *  `deadline` are best-effort diagnostics: present when the engine reports them, omitted otherwise
 *  — an unset `worker` is the "queued, not leased" signal, so it must be absent rather than `""`.
 *  `state` is passed through as a bare string (the engine's job-state enum is broad). The single
 *  source of truth `searchJobs` extracts through. */
export function mapJobRow(
  row: Record<string, unknown>,
  log: Log,
): JobSummary | undefined {
  const jobKey = presentEngineKey(row.jobKey);
  if (jobKey === undefined) {
    log("warn", "skipping job with no jobKey in engine response");
    return undefined;
  }
  const type = presentText(row.type);
  if (type === undefined) {
    log("warn", "skipping job with no type in engine response", { jobKey });
    return undefined;
  }
  const processInstanceKey = presentEngineKey(row.processInstanceKey);
  if (processInstanceKey === undefined) {
    log("warn", "skipping job with no processInstanceKey in engine response", { jobKey });
    return undefined;
  }
  const state = presentText(row.state);
  if (state === undefined) {
    log("warn", "skipping job with no state in engine response", { jobKey });
    return undefined;
  }
  const worker = presentText(row.worker);
  const retries = typeof row.retries === "number" && Number.isFinite(row.retries)
    ? row.retries
    : undefined;
  const elementId = presentText(row.elementId);
  const deadline = presentText(row.deadline);
  return {
    jobKey,
    type,
    state,
    processInstanceKey,
    ...(worker ? { worker } : {}),
    ...(retries !== undefined ? { retries } : {}),
    ...(elementId ? { elementId } : {}),
    ...(deadline ? { deadline } : {}),
  };
}

/** The agent-instance conversation roles the engine's `AgentInstanceHistoryRoleEnum` reports —
 *  a strict subset of the transcript {@link TranscriptTurnRole} union it maps onto, so the two
 *  cannot drift. A row whose role is anything else is normalized to `"UNSPECIFIED"`. */
const AGENT_HISTORY_ROLES = [
  "USER",
  "ASSISTANT",
  "TOOL_RESULT",
  "CONFIGURATION",
] as const satisfies readonly (AgentInstanceHistoryRoleEnum & TranscriptTurnRole)[];
// Exhaustiveness: every role the engine's generated `AgentInstanceHistoryRoleEnum` defines must be
// listed above, so the engine growing a role fails typecheck here instead of silently mapping it
// to `UNSPECIFIED` / dropping it as a filter (No Drift Surfaces, issue #630).
type MissingAgentHistoryRoles = Exclude<AgentInstanceHistoryRoleEnum, (typeof AGENT_HISTORY_ROLES)[number]>;
const _agentHistoryRolesAreExhaustive: [MissingAgentHistoryRoles] extends [never] ? true : never = true;

function isAgentHistoryRole(value: unknown): value is AgentInstanceHistoryRoleEnum {
  return AGENT_HISTORY_ROLES.some((r) => r === value);
}

/** The pre-#630/#636 bare-string selectors whose historical contract is "trimmed" (they mirrored
 *  `presentEngineKey`); a blank one is REJECTED with a {@link SearchFilterValidationError} rather
 *  than dropped, so it can never widen a search into "no filter" (fail closed, issue #725), scoped PER OPERATION to exactly the selectors that
 *  operation's legacy (pre-generated-filter) method trimmed. Every other generated string filter is
 *  an exact match upstream and is forwarded verbatim, so a bare string and its `{ $eq }` form
 *  always mean the same thing — e.g. a user task's `elementId: ""` or an agent search's
 *  `processDefinitionId: ""` must never widen into "no filter" or match a different row. */
const AGENT_LEGACY_TRIMMED_SELECTORS: ReadonlySet<string> = new Set([
  "processInstanceKey",
  "rootProcessInstanceKey",
  "elementInstanceKey",
  "status",
  "elementId",
  "role",
]);

/** A process-instance search's legacy selectors: its instance linkage keys and definition id. */
const PROCESS_INSTANCE_LEGACY_TRIMMED_SELECTORS: ReadonlySet<string> = new Set([
  "processInstanceKey",
  "parentProcessInstanceKey",
  "rootProcessInstanceKey",
  "processDefinitionId",
]);

/** A user-task search's legacy selectors: only its process-instance linkage keys. */
const USER_TASK_LEGACY_TRIMMED_SELECTORS: ReadonlySet<string> = new Set([
  "processInstanceKey",
  "parentProcessInstanceKey",
  "rootProcessInstanceKey",
]);

/** A variable search's legacy selectors: its instance/scope keys and its `name`. */
const VARIABLE_LEGACY_TRIMMED_SELECTORS: ReadonlySet<string> = new Set([
  "processInstanceKey",
  "scopeKey",
  "name",
]);

/** An element-instance search's legacy selectors: its instance key and element id. */
const ELEMENT_INSTANCE_LEGACY_TRIMMED_SELECTORS: ReadonlySet<string> = new Set([
  "processInstanceKey",
  "elementId",
]);

/** A wait-state search's legacy selectors: the same instance key and element id. */
const WAIT_STATE_LEGACY_TRIMMED_SELECTORS: ReadonlySet<string> = ELEMENT_INSTANCE_LEGACY_TRIMMED_SELECTORS;

/** An incident search's legacy selector: only its process-instance key. */
const INCIDENT_LEGACY_TRIMMED_SELECTORS: ReadonlySet<string> = new Set(["processInstanceKey"]);

/** A job search's legacy selectors: every pre-#636 bare-string selector (they were all trimmed). */
const JOB_LEGACY_TRIMMED_SELECTORS: ReadonlySet<string> = new Set([
  "processInstanceKey",
  "state",
  "type",
  "elementId",
  "worker",
]);

/** Normalize a generated search filter for the wire, generically over EVERY property (so no
 *  per-field pass-through code can fall behind the engine spec — issue #630): an
 *  `undefined` value is dropped, as is a `null` one unless the selector is spec-nullable
 *  (`nullableSelectors`, forwarded as an explicit "absent" match); a legacy selector (in the operation's `trimmedSelectors`) that
 *  is a bare string is trimmed, and a blank one throws {@link SearchFilterValidationError} (a 400 —
 *  fail closed, never widened into "no filter", issue #725); every other value (strings included,
 *  numbers, booleans and advanced-operator objects `{ $gte, $in, … }`) passes through unchanged. */
export function normalizeSearchFilter(
  filter: object | undefined,
  trimmedSelectors: ReadonlySet<string>,
  operation = "search",
  nullableSelectors: ReadonlySet<string> = new Set(),
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  if (!filter) return out;
  for (const [name, value] of Object.entries(filter)) {
    if (value === undefined) continue;
    if (value === null) {
      // A spec-nullable selector's explicit `null` is meaningful ("field is absent", e.g. a job
      // with no `deadline`) and is forwarded; on any other selector `null` means "unset".
      if (nullableSelectors.has(name)) out[name] = null;
      continue;
    }
    if (typeof value === "string" && trimmedSelectors.has(name)) {
      const trimmed = value.trim();
      if (trimmed === "") throw new SearchFilterValidationError(operation, name);
      out[name] = trimmed;
      continue;
    }
    out[name] = value;
  }
  return out;
}

/** Build the wire `{ filter, sort?, page? }` of a generated search query. */
function searchRequest(
  query: { readonly filter?: object; readonly sort?: readonly unknown[]; readonly page?: object } | undefined,
  filter: Record<string, unknown>,
): { filter: Record<string, unknown>; sort?: unknown[]; page?: Record<string, unknown> } {
  return {
    filter,
    ...(query?.sort && query.sort.length > 0 ? { sort: [...query.sort] } : {}),
    ...(query?.page ? { page: { ...query.page } } : {}),
  };
}

/** Read the engine's `page` envelope off a search response, defaulting each field defensively. */
export function mapSearchPageInfo(value: unknown, itemCount: number): SearchPageInfo {
  if (!isRecord(value)) return { ...emptySearchPageInfo(), totalItems: itemCount };
  const cursor = (v: unknown): string | null => (typeof v === "string" && v !== "" ? v : null);
  return {
    totalItems:
      typeof value.totalItems === "number" && Number.isFinite(value.totalItems)
        ? value.totalItems
        : itemCount,
    hasMoreTotalItems: value.hasMoreTotalItems === true,
    startCursor: cursor(value.startCursor),
    endCursor: cursor(value.endCursor),
  };
}

/** Map an engine history-item role onto the transcript {@link TranscriptTurnRole} union, or
 *  `"UNSPECIFIED"` when the engine reports an unknown/absent role — a lossy-but-safe fallback so a
 *  record is surfaced rather than dropped for a role the engine grows later. */
function normalizeAgentHistoryRole(value: unknown): TranscriptTurnRole {
  return isAgentHistoryRole(value) ? value : "UNSPECIFIED";
}

/** The content-block type discriminators the engine's `AgentInstanceMessageContentTypeEnum`
 *  reports, mapped onto the transcript {@link TranscriptContentType} union. */
const AGENT_CONTENT_TYPES: readonly TranscriptContentType[] = ["TEXT", "DOCUMENT", "OBJECT"];

/** Map one engine `AgentInstanceMessageContent` row onto a transcript {@link TranscriptContentBlock},
 *  or `undefined` when malformed. TEXT carries `text`, DOCUMENT carries `documentReference`, OBJECT
 *  carries `object` — exactly the per-`contentType` payload the transcript shape pins, so the
 *  engine-read seam and the transcript store project content identically (No Drift Surfaces). An
 *  unknown/absent discriminator maps to an `UNSPECIFIED` block carrying no payload. */
function mapAgentContentBlock(value: unknown): TranscriptContentBlock | undefined {
  if (!isRecord(value)) return undefined;
  const contentType = AGENT_CONTENT_TYPES.find((t) => t === value.contentType) ?? "UNSPECIFIED";
  if (contentType === "TEXT") {
    return { contentType, text: typeof value.text === "string" ? value.text : "" };
  }
  if (contentType === "DOCUMENT") {
    const documentReference = presentText(value.documentReference);
    return { contentType, documentReference: documentReference ?? "" };
  }
  if (contentType === "OBJECT") {
    return { contentType, object: value.object };
  }
  return { contentType };
}

/** Map one engine `AgentInstanceToolCall` row onto a transcript {@link TranscriptToolCall}, or
 *  `undefined` when it carries no `toolCallId`/`toolName` (the identity a caller correlates on). A
 *  TOOL_RESULT item reports `arguments: null`; normalize that to an empty object so the
 *  transcript shape's non-null `arguments` invariant holds. */
function mapAgentToolCall(value: unknown): TranscriptToolCall | undefined {
  if (!isRecord(value)) return undefined;
  const toolCallId = presentText(value.toolCallId);
  const toolName = presentText(value.toolName);
  if (toolCallId === undefined || toolName === undefined) return undefined;
  const elementId = presentText(value.elementId);
  const args = isRecord(value.arguments) ? value.arguments : {};
  return {
    toolCallId,
    toolName,
    ...(elementId ? { elementId } : {}),
    arguments: args,
  };
}

/** Map one engine `AgentInstanceHistoryItemMetrics` onto per-turn {@link TranscriptTurnMetrics},
 *  or `undefined` when the engine recorded none (a `null` metrics object). Each engine metric is
 *  nullable ("not provided"); the transcript shape is not, so a `null` count maps to `0`. */
function mapAgentHistoryMetrics(value: unknown): TranscriptTurnMetrics | undefined {
  if (!isRecord(value)) return undefined;
  const num = (v: unknown): number => (typeof v === "number" && Number.isFinite(v) ? v : 0);
  return {
    inputTokens: num(value.inputTokens),
    outputTokens: num(value.outputTokens),
    reasoningTokenCount: num(value.reasoningTokenCount),
    cacheCreationTokenCount: num(value.cacheCreationTokenCount),
    cacheReadTokenCount: num(value.cacheReadTokenCount),
    durationMs: num(value.durationMs),
  };
}

/** Map one engine `AgentInstanceMetrics` (the instance-level aggregate) onto
 *  {@link AgentInstanceMetrics}, or `undefined` when the row carries none. */
function mapAgentInstanceMetrics(value: unknown): AgentInstanceMetrics | undefined {
  if (!isRecord(value)) return undefined;
  const num = (v: unknown): number => (typeof v === "number" && Number.isFinite(v) ? v : 0);
  return {
    inputTokens: num(value.inputTokens),
    outputTokens: num(value.outputTokens),
    reasoningTokenCount: num(value.reasoningTokenCount),
    cacheCreationTokenCount: num(value.cacheCreationTokenCount),
    cacheReadTokenCount: num(value.cacheReadTokenCount),
    modelCalls: num(value.modelCalls),
    toolCalls: num(value.toolCalls),
  };
}

/** The wire request (`{ filter, sort?, page? }`) for an agent-instance search — the single
 *  request builder both `EngineClient` adapters use (the SDK adapter sends it over REST, the
 *  testkit's WASM double hands it to the read-model engine), so the two cannot drift (#630). */
export function agentInstanceSearchRequest(
  query: AgentInstanceSearchQuery | undefined,
): { filter: Record<string, unknown>; sort?: unknown[]; page?: Record<string, unknown> } {
  return searchRequest(query, normalizeSearchFilter(query?.filter, AGENT_LEGACY_TRIMMED_SELECTORS, "searchAgentInstances"));
}

/** The wire request for an agent-history search (see {@link agentInstanceSearchRequest}). A bare
 *  string `role` the engine does not define (the transcript-only `UNSPECIFIED`) is dropped rather
 *  than forwarded (the engine would 4xx), gated through the same `AGENT_HISTORY_ROLES` set the
 *  response mapper uses; advanced-operator objects pass through for the engine to validate. */
export function agentHistorySearchRequest(
  query: AgentHistorySearchQuery | undefined,
): { filter: Record<string, unknown>; sort?: unknown[]; page?: Record<string, unknown> } {
  const filter = normalizeSearchFilter(query?.filter, AGENT_LEGACY_TRIMMED_SELECTORS, "searchAgentHistory");
  if (typeof filter.role === "string" && !isAgentHistoryRole(filter.role)) delete filter.role;
  return searchRequest(query, filter);
}

/** Map a search response body onto a {@link SearchPage}, extracting each object row through
 *  `mapRow` and dropping the rows it rejects (malformed) — the single page-mapping rule every
 *  paged search shares, so no per-operation page mapper can drift. */
export function mapSearchPage<T>(
  body: unknown,
  mapRow: (row: Record<string, unknown>) => T | undefined,
): SearchPage<T> {
  const rows = isRecord(body) && Array.isArray(body.items) ? body.items.filter(isRecord) : [];
  const items = rows.flatMap((it) => {
    const mapped = mapRow(it);
    return mapped === undefined ? [] : [mapped];
  });
  return { items, page: mapSearchPageInfo(isRecord(body) ? body.page : undefined, items.length) };
}

/** The wire request for a user-task search — the generated query forwarded through the generic
 *  {@link normalizeSearchFilter} (no per-field mapping to drift behind the spec, issue #636).
 *  Shared by both adapters. */
export function userTaskSearchRequest(
  query: UserTaskSearchQuery | undefined,
): ReturnType<typeof searchRequest> {
  return searchRequest(query, normalizeSearchFilter(query?.filter, USER_TASK_LEGACY_TRIMMED_SELECTORS, "searchUserTasks"));
}

/** The wire request for a variable search (see {@link userTaskSearchRequest}). */
export function variableSearchRequest(
  query: VariableSearchQuery | undefined,
): ReturnType<typeof searchRequest> {
  return searchRequest(query, normalizeSearchFilter(query?.filter, VARIABLE_LEGACY_TRIMMED_SELECTORS, "searchVariables"));
}

/** The wire request for an element-instance search (see {@link userTaskSearchRequest}). */
export function elementInstanceSearchRequest(
  query: ElementInstanceSearchQuery | undefined,
): ReturnType<typeof searchRequest> {
  return searchRequest(
    query,
    normalizeSearchFilter(query?.filter, ELEMENT_INSTANCE_LEGACY_TRIMMED_SELECTORS, "searchElementInstances"),
  );
}

/** The wire request for a wait-state search (see {@link userTaskSearchRequest}). Rejects a
 *  `waitStateType` selector outside the deployed floor first ({@link assertDeployedWaitStateType}),
 *  so both adapters fail identically before any engine call. */
export function elementInstanceWaitStateSearchRequest(
  query: ElementInstanceWaitStateSearchQuery | undefined,
): ReturnType<typeof searchRequest> {
  assertDeployedWaitStateType(query?.filter?.waitStateType);
  return searchRequest(
    query,
    normalizeSearchFilter(query?.filter, WAIT_STATE_LEGACY_TRIMMED_SELECTORS, "searchElementInstanceWaitStates"),
  );
}

/** The wire request for an incident search (see {@link userTaskSearchRequest}). */
export function incidentSearchRequest(
  query: IncidentSearchQuery | undefined,
): ReturnType<typeof searchRequest> {
  return searchRequest(query, normalizeSearchFilter(query?.filter, INCIDENT_LEGACY_TRIMMED_SELECTORS, "searchIncidents"));
}

/** The keys of a generated filter whose type admits an explicit `null` selector. */
type NullableSelectorKeys<F> = { [K in keyof F]-?: null extends F[K] ? K : never }[keyof F];

/** The job filter's spec-nullable selectors, exhaustively pinned against the GENERATED type (a
 *  missing or extra key is a compile error), so the set cannot drift behind the engine spec. */
const JOB_NULLABLE_SELECTOR_RECORD = {
  deadline: true,
  isDenied: true,
} as const satisfies Record<NullableSelectorKeys<GeneratedJobFilter>, true>;
export const JOB_NULLABLE_SELECTORS: ReadonlySet<string> = new Set(Object.keys(JOB_NULLABLE_SELECTOR_RECORD));

/** The wire request for a job search (see {@link userTaskSearchRequest}). */
export function jobSearchRequest(query: JobSearchQuery | undefined): ReturnType<typeof searchRequest> {
  return searchRequest(query, normalizeSearchFilter(query?.filter, JOB_LEGACY_TRIMMED_SELECTORS, "searchJobs", JOB_NULLABLE_SELECTORS));
}

/** A variable search split on the urban-only `userTaskKey` selector (#704). `taskKey` is the
 *  present task key, or `undefined` for a plain (generated-filter) search, which `filter` then
 *  carries verbatim minus `userTaskKey`. With a task, only plain-string `processInstanceKey`/
 *  `scopeKey`/`name` selectors combine (they are applied to the task's RESOLVED effective rows);
 *  any other selector or an advanced operator is rejected rather than silently ignored. Shared by
 *  both adapters so their task-scoped reads cannot drift. */
export function splitUserTaskVariableFilter(filter: VariableFilter | undefined): {
  taskKey: string | undefined;
  filter: VariableSearchQuery["filter"];
  processInstanceKey?: string;
  scopeKey?: string;
  name?: string;
} {
  if (filter === undefined) return { taskKey: undefined, filter: undefined };
  const { userTaskKey, ...rest } = filter;
  if (typeof userTaskKey === "string" && userTaskKey.trim() === "") {
    throw new SearchFilterValidationError("searchVariables", "userTaskKey");
  }
  const taskKey = presentEngineKey(userTaskKey);
  if (taskKey === undefined) return { taskKey, filter: rest };
  const plain = (field: "processInstanceKey" | "scopeKey" | "name"): string | undefined => {
    const v: unknown = rest[field];
    if (v === undefined || v === null) return undefined;
    if (typeof v === "string") {
      const trimmed = v.trim();
      if (trimmed === "") throw new SearchFilterValidationError("searchVariables", field);
      return trimmed;
    }
    throw new TypeError(`searchVariables: \`userTaskKey\` combines only with a plain-string \`${field}\``);
  };
  const processInstanceKey = plain("processInstanceKey");
  const scopeKey = plain("scopeKey");
  const name = plain("name");
  const other = Object.keys(rest).filter(
    (k) => !["processInstanceKey", "scopeKey", "name"].includes(k) && Reflect.get(rest, k) !== undefined,
  );
  if (other.length > 0) {
    throw new TypeError(`searchVariables: \`userTaskKey\` cannot be combined with ${other.join(", ")}`);
  }
  return { taskKey, filter: rest, processInstanceKey, scopeKey, name };
}

/** The wire request for a process-instance search (see {@link userTaskSearchRequest}). The legacy
 *  `processInstanceKeys` list is translated to `processInstanceKey: { $in }` over its present
 *  (trimmed, non-blank) keys — an empty/all-blank list is no filter — and, absent an explicit
 *  `page`, caps the page to the number of keys (each matches at most one instance) so a bounded
 *  reconcile query never silently truncates on the API's default page size. Giving both
 *  `processInstanceKeys` and `processInstanceKey` is ambiguous and rejected. */
export function processInstanceSearchRequest(
  query: ProcessInstanceSearchQuery | undefined,
): ReturnType<typeof searchRequest> {
  const { processInstanceKeys, ...rest }: ProcessInstanceFilter = query?.filter ?? {};
  const filter = normalizeSearchFilter(rest, PROCESS_INSTANCE_LEGACY_TRIMMED_SELECTORS, "searchProcessInstances");
  const keys = (processInstanceKeys ?? []).map((k) => {
    const key = presentEngineKey(k);
    if (key === undefined) throw new SearchFilterValidationError("searchProcessInstances", "processInstanceKeys");
    return key;
  });
  if (keys.length === 0) return searchRequest(query, filter);
  if (filter.processInstanceKey !== undefined) {
    throw new TypeError(
      "searchProcessInstances: pass either `processInstanceKeys` or `processInstanceKey`, not both",
    );
  }
  filter.processInstanceKey = { $in: keys };
  const request = searchRequest(query, filter);
  return request.page ? request : { ...request, page: { limit: keys.length } };
}

/** Map one engine user-task row onto a {@link UserTaskSummary}, or `undefined` for a keyless
 *  row (which cannot be acted on). The single source of truth both adapters' `searchUserTasks`
 *  extract through. The engine resolves a `formId="X"` linkage to the latest deployed form's key
 *  at task creation, so `formKey` (not a form id) is the linkage it reports on the task. */
export function mapUserTaskRow(row: Record<string, unknown>, log: Log): UserTaskSummary | undefined {
  const userTaskKey = presentEngineKey(row.userTaskKey ?? row.key);
  if (userTaskKey === undefined) {
    log("warn", "skipping user task with no key in engine response");
    return undefined;
  }
  const processInstanceKey = presentEngineKey(row.processInstanceKey);
  const parentProcessInstanceKey = presentEngineKey(row.parentProcessInstanceKey);
  const rootProcessInstanceKey = presentEngineKey(row.rootProcessInstanceKey);
  return {
    userTaskKey,
    elementId: typeof row.elementId === "string" ? row.elementId : undefined,
    ...(isRecord(row.variables) ? { variables: row.variables } : {}),
    ...(processInstanceKey ? { processInstanceKey } : {}),
    ...(parentProcessInstanceKey ? { parentProcessInstanceKey } : {}),
    ...(rootProcessInstanceKey ? { rootProcessInstanceKey } : {}),
    ...pickFormLinkage(row),
  };
}

/** Map one engine process-instance row onto a {@link ProcessInstanceSnapshot}, or `undefined`
 *  when it has no key or an unrecognized state (skipped rather than mis-reconciled). The single
 *  source of truth both adapters' `searchProcessInstances` extract through — the surfaced key is
 *  normalized by the same presence rule as the parent/root linkage and the user-task mapping. */
export function mapProcessInstanceRow(
  row: Record<string, unknown>,
  log: Log,
): ProcessInstanceSnapshot | undefined {
  const processInstanceKey = presentEngineKey(row.processInstanceKey);
  if (!processInstanceKey) {
    log("warn", "skipping process instance with no key in engine response");
    return undefined;
  }
  const state = normalizeProcessInstanceState(row.state);
  if (!state) {
    log("warn", "skipping process instance with unrecognized state", {
      processInstanceKey,
      state: String(row.state),
    });
    return undefined;
  }
  const parentProcessInstanceKey = presentEngineKey(row.parentProcessInstanceKey);
  const rootProcessInstanceKey = presentEngineKey(row.rootProcessInstanceKey);
  return {
    processInstanceKey,
    state,
    ...pickProcessDefinitionIdentity(row),
    ...(parentProcessInstanceKey ? { parentProcessInstanceKey } : {}),
    ...(rootProcessInstanceKey ? { rootProcessInstanceKey } : {}),
  };
}

/** Map an engine `AgentInstanceSearchQueryResult` body onto a {@link SearchPage} of
 *  {@link AgentInstanceSummary}s, dropping malformed rows — shared by both adapters. */
export function mapAgentInstancePage(body: unknown, log: Log): SearchPage<AgentInstanceSummary> {
  return mapSearchPage(body, (row) => mapAgentInstanceRow(row, log));
}

/** Map an engine `AgentInstanceHistorySearchQueryResult` body onto a {@link SearchPage} of
 *  {@link AgentHistoryRecord}s, dropping malformed rows — shared by both adapters. */
export function mapAgentHistoryPage(body: unknown, log: Log): SearchPage<AgentHistoryRecord> {
  return mapSearchPage(body, (row) => mapAgentHistoryRow(row, log));
}

/** Map one engine `AgentInstanceResult` row onto an {@link AgentInstanceSummary}, or `undefined`
 *  when the row is malformed (missing the `agentInstanceKey` or owning `processInstanceKey`). The
 *  single source of truth `searchAgentInstances`/`getAgentInstance` extract through, so the two
 *  cannot drift. Optional linkage/metrics/timestamp fields are emitted only when the engine
 *  reports them. */
export function mapAgentInstanceRow(
  row: Record<string, unknown>,
  log: Log,
): AgentInstanceSummary | undefined {
  const agentInstanceKey = presentEngineKey(row.agentInstanceKey);
  if (agentInstanceKey === undefined) {
    log("warn", "skipping agent instance with no agentInstanceKey in engine response");
    return undefined;
  }
  const processInstanceKey = presentEngineKey(row.processInstanceKey);
  if (processInstanceKey === undefined) {
    log("warn", "skipping agent instance with no processInstanceKey in engine response", {
      agentInstanceKey,
    });
    return undefined;
  }
  const status = presentText(row.status) ?? "UNKNOWN";
  const elementId = presentText(row.elementId);
  const rootProcessInstanceKey = presentEngineKey(row.rootProcessInstanceKey);
  const processDefinitionKey = presentEngineKey(row.processDefinitionKey);
  const processDefinitionId = presentText(row.processDefinitionId);
  const elementInstanceKeys = Array.isArray(row.elementInstanceKeys)
    ? row.elementInstanceKeys
        .map((k) => presentEngineKey(k))
        .filter((k): k is string => k !== undefined)
    : undefined;
  const metrics = mapAgentInstanceMetrics(row.metrics);
  const creationDate = presentText(row.creationDate);
  const lastUpdatedDate = presentText(row.lastUpdatedDate);
  const completionDate = presentText(row.completionDate);
  return {
    agentInstanceKey,
    status,
    processInstanceKey,
    ...(elementId ? { elementId } : {}),
    ...(elementInstanceKeys && elementInstanceKeys.length > 0 ? { elementInstanceKeys } : {}),
    ...(rootProcessInstanceKey ? { rootProcessInstanceKey } : {}),
    ...(processDefinitionKey ? { processDefinitionKey } : {}),
    ...(processDefinitionId ? { processDefinitionId } : {}),
    ...(metrics ? { metrics } : {}),
    ...(creationDate ? { creationDate } : {}),
    ...(lastUpdatedDate ? { lastUpdatedDate } : {}),
    ...(completionDate ? { completionDate } : {}),
  };
}

/** Map one engine `AgentInstanceHistoryItemResult` row onto an {@link AgentHistoryRecord}, or
 *  `undefined` when the row is malformed (missing the `historyItemKey` or owning
 *  `agentInstanceKey`). `content`/`toolCalls` drop any individually-malformed block; `loopIteration`
 *  defaults to `0` when unreported; `commitStatus` passes through as a bare string. The single
 *  source of truth `searchAgentInstanceHistory` extracts through. */
export function mapAgentHistoryRow(
  row: Record<string, unknown>,
  log: Log,
): AgentHistoryRecord | undefined {
  const historyItemKey = presentEngineKey(row.historyItemKey);
  if (historyItemKey === undefined) {
    log("warn", "skipping agent history item with no historyItemKey in engine response");
    return undefined;
  }
  const agentInstanceKey = presentEngineKey(row.agentInstanceKey);
  if (agentInstanceKey === undefined) {
    log("warn", "skipping agent history item with no agentInstanceKey in engine response", {
      historyItemKey,
    });
    return undefined;
  }
  const loopIteration =
    typeof row.loopIteration === "number" && Number.isFinite(row.loopIteration)
      ? row.loopIteration
      : 0;
  const content = Array.isArray(row.content)
    ? row.content.flatMap((c) => {
        const block = mapAgentContentBlock(c);
        return block ? [block] : [];
      })
    : [];
  const toolCalls = Array.isArray(row.toolCalls)
    ? row.toolCalls.flatMap((t) => {
        const call = mapAgentToolCall(t);
        return call ? [call] : [];
      })
    : [];
  const metrics = mapAgentHistoryMetrics(row.metrics);
  const commitStatus = presentText(row.commitStatus) ?? "COMMITTED";
  const elementInstanceKey = presentEngineKey(row.elementInstanceKey);
  const jobKey = presentEngineKey(row.jobKey);
  const producedAt = presentText(row.producedAt);
  const jobLeaseToken = presentText(row.jobLeaseToken);
  return {
    historyItemKey,
    agentInstanceKey,
    loopIteration,
    role: normalizeAgentHistoryRole(row.role),
    content,
    toolCalls,
    ...(metrics ? { metrics } : {}),
    commitStatus,
    ...(elementInstanceKey ? { elementInstanceKey } : {}),
    ...(jobKey ? { jobKey } : {}),
    ...(jobLeaseToken ? { jobLeaseToken } : {}),
    ...(producedAt ? { producedAt } : {}),
  };
}

/** A job as delivered to an oca-js job handler: the frame fields plus the
 *  acknowledgement actions the handler must call. */
export interface OcaActivatedJob {
  jobKey: string | number;
  type?: string;
  processInstanceKey?: string | number;
  elementId?: string;
  variables?: Record<string, unknown>;
  complete(variables?: Record<string, unknown>): Promise<unknown>;
  /** Remaining retries (Zeebe `ActivatedJob.retries`); read by retry-later to keep the budget. */
  retries?: number;
  /** The job's element instance (scope of the retry-later deadline variable). */
  elementInstanceKey?: string | number;
  fail(body: { errorMessage: string; retries?: number; retryBackOff?: number }): Promise<unknown>;
  /** Raise a BPMN error (Zeebe `ThrowError`) routed to an error boundary/event.
   *  Present on the oca-js enriched job at runtime; typed here so the adapter
   *  can honour a handler's {@link BpmnError} (ADR 0050). */
  error?(e: { errorCode: string; errorMessage?: string }): Promise<unknown>;
}

/** Config for an oca-js job worker (the subset this adapter sets). */
export interface OcaJobWorkerConfig {
  jobType: string;
  jobHandler: (job: OcaActivatedJob) => Promise<unknown> | unknown;
  workerName?: string;
  maxParallelJobs?: number;
  jobTimeoutMs?: number;
  pollTimeoutMs?: number;
  fetchVariables?: string[];
  /** Start polling immediately (the SDK default). The adapter leaves this unset so the
   * SDK owns the start lifecycle after its async Nano/Falcon transport detection. */
  autoStart?: boolean;
}

/** The handle returned by `createJobWorker`. */
export interface OcaJobWorker {
  start(): void | Promise<void>;
  /** The transport the worker actually uses (oca-js `JobWorker.transport`): `"falcon"`,
   *  `"rest"`, or `"pending"` while `auto|falcon` selection is still in flight. Optional:
   *  an injected client may not report it. */
  readonly transport?: string;
  stop(): void | Promise<void>;
  stopGracefully?(opts?: { waitUpToMs?: number }): Promise<void>;
}

/**
 * The subset of the oca-js (`@camunda8/orchestration-cluster-api`) client the
 * engine adapter uses. `createCamundaClient` returns a superset of this, so a test —
 * or an author bringing their own transport (e.g. the embedded engine) — can inject
 * any object satisfying it.
 */
export interface OcaClient {
  createDeployment(
    input: { resources: File[]; [k: string]: unknown },
    options?: unknown,
  ): Promise<Record<string, unknown>>;
  createProcessInstance(
    input: {
      processDefinitionId: string;
      variables?: Record<string, unknown>;
      awaitCompletion?: boolean;
    },
    options?: unknown,
  ): Promise<Record<string, unknown>>;
  cancelProcessInstance(
    input: { processInstanceKey: string | number },
    options?: unknown,
  ): Promise<unknown>;
  publishMessage(
    input: { name: string; correlationKey?: string; variables?: Record<string, unknown> },
    options?: unknown,
  ): Promise<Record<string, unknown>>;
  searchUserTasks(
    input: { filter?: Record<string, unknown>; sort?: unknown[]; page?: Record<string, unknown> },
    consistency?: unknown,
    options?: unknown,
  ): Promise<Record<string, unknown>>;
  completeUserTask(
    input: { userTaskKey: string; variables?: Record<string, unknown> },
    options?: unknown,
  ): Promise<unknown>;
  getFormByKey(
    input: { formKey: string },
    consistency?: unknown,
    options?: unknown,
  ): Promise<Record<string, unknown>>;
  searchProcessInstances(
    input: { filter?: Record<string, unknown>; sort?: unknown[]; page?: Record<string, unknown> },
    consistency?: unknown,
    options?: unknown,
  ): Promise<Record<string, unknown>>;
  searchElementInstances(
    input: { filter?: Record<string, unknown>; page?: Record<string, unknown> },
    consistency?: unknown,
    options?: unknown,
  ): Promise<Record<string, unknown>>;
  searchElementInstanceWaitStates(
    input: { filter?: Record<string, unknown>; page?: Record<string, unknown> },
    consistency?: unknown,
    options?: unknown,
  ): Promise<Record<string, unknown>>;
  getElementInstance(
    input: { elementInstanceKey: string },
    consistency?: unknown,
    options?: unknown,
  ): Promise<Record<string, unknown>>;
  searchIncidents(
    input: { filter?: Record<string, unknown>; page?: Record<string, unknown> },
    consistency?: unknown,
    options?: unknown,
  ): Promise<Record<string, unknown>>;
  searchVariables(
    input: { filter?: Record<string, unknown>; sort?: unknown[]; page?: Record<string, unknown> },
    consistency?: unknown,
    options?: unknown,
  ): Promise<Record<string, unknown>>;
  /** The variables visible from one user task — its scope chain, nearer scope winning
   *  (`POST /v2/user-tasks/{userTaskKey}/effective-variables/search`). Backs
   *  `VariableFilter.userTaskKey` (#704). */
  searchUserTaskEffectiveVariables(
    input: { userTaskKey: string; filter?: Record<string, unknown>; page?: Record<string, unknown> },
    consistency?: unknown,
    options?: unknown,
  ): Promise<Record<string, unknown>>;
  searchJobs(
    input: { filter?: Record<string, unknown>; page?: Record<string, unknown> },
    consistency?: unknown,
    options?: unknown,
  ): Promise<Record<string, unknown>>;
  getProcessDefinitionXml(
    input: { processDefinitionKey: string },
    consistency?: unknown,
    options?: unknown,
  ): Promise<unknown>;
  searchAgentInstances(
    input: { filter?: Record<string, unknown>; sort?: unknown[]; page?: Record<string, unknown> },
    consistency?: unknown,
    options?: unknown,
  ): Promise<Record<string, unknown>>;
  searchAgentInstanceHistory(
    input: {
      agentInstanceKey: string;
      filter?: Record<string, unknown>;
      sort?: unknown[];
      page?: Record<string, unknown>;
    },
    consistency?: unknown,
    options?: unknown,
  ): Promise<Record<string, unknown>>;
  getAgentInstance(
    input: { agentInstanceKey: string },
    consistency?: unknown,
    options?: unknown,
  ): Promise<Record<string, unknown>>;
  resolveIncident(
    input: { incidentKey: string },
    options?: unknown,
  ): Promise<unknown>;
  updateJob(
    input: { jobKey: string; changeset: Record<string, unknown> },
    options?: unknown,
  ): Promise<unknown>;
  createElementInstanceVariables(
    input: { elementInstanceKey: string; variables: Record<string, unknown>; local?: boolean },
    options?: unknown,
  ): Promise<unknown>;
  createJobWorker(cfg: OcaJobWorkerConfig): OcaJobWorker;
  /** Stop every worker created on this client. Used on teardown to also drain a
   * REST-fallback worker, whose handle the `createJobWorker` proxy starts internally
   * and does not hand back. Optional: not every injected client implements it. */
  stopAllWorkers?(): void | Promise<void>;
  close?(): void | Promise<void>;
}

type Log = (level: "debug" | "info" | "warn" | "error", msg: string, fields?: Record<string, unknown>) => void;

/**
 * An `EngineClient` backed entirely by an oca-js client. Deploy, create,
 * message, and user-task calls map one-to-one onto the SDK's client methods; workers
 * are the SDK's own job worker, which handles activation, completion, failure, and
 * long-poll/backoff reconnect behind the same transport.
 */
export interface SdkEngineClientOptions {
  /** The transport forwards FailJob `retryBackOff` (default `false`). Retry-later preserves the
   *  retry budget only when this holds: on a transport that drops the back-off (e.g. a Falcon transport)
   *  a preserved-retries failure would re-activate the job immediately in a hot loop, so
   *  retry-later fails closed to a normal, retry-consuming failure instead. */
  retryBackOff?: boolean;
  /** Real-time bound on close()'s worker drain (issue #449). Defaults to
   *  {@link DEFAULT_WORKER_SETTLE_TIMEOUT_MS}. A handler that awaits `app.stop()`/`engine.close()`
   *  keeps its own drain (and the SDK's bulk `stopAllWorkers()`) pending, so an unbounded close
   *  would deadlock; on expiry close() rejects with {@link WorkerSettlementError}, leaves the
   *  transport open, and a later close() retries. */
  settleTimeoutMs?: number;
}

/** Page size / page cap for the paged effective-variables read (#704). */
const EFFECTIVE_VARIABLES_PAGE_LIMIT = 100;
const EFFECTIVE_VARIABLES_MAX_PAGES = 100;

/** The HTTP status carried by an SDK/fetch error, if any (`status`, `statusCode`, or
 *  `response.status`). */
function httpStatusOf(err: unknown): number | undefined {
  if (!isRecord(err)) return undefined;
  const e = err;
  for (const v of [e.status, e.statusCode, isRecord(e.response) ? e.response.status : undefined]) {
    if (typeof v === "number" && Number.isInteger(v)) return v;
  }
  return undefined;
}

export class SdkEngineClient implements EngineClient {
  private readonly workers = new Set<OcaJobWorker>();
  private readonly client: OcaClient;
  private readonly log: Log;
  /** Whether the transport forwards FailJob `retryBackOff` (see {@link SdkEngineClientOptions}). */
  private readonly retryBackOff: boolean;

  constructor(client: OcaClient | EngineSdkClient, log: Log = () => {}, options: SdkEngineClientOptions = {}) {
    this.client = toOcaClient(client);
    this.log = log;
    this.retryBackOff = options.retryBackOff === true;
    this.settleTimeoutMs = options.settleTimeoutMs ?? DEFAULT_WORKER_SETTLE_TIMEOUT_MS;
  }

  /** Real-time bound on close()'s drain (see {@link SdkEngineClientOptions.settleTimeoutMs}). */
  private readonly settleTimeoutMs: number;

  /**
   * The underlying oca-js client — the full Camunda orchestration-cluster
   * surface (decisions, cluster variables, incidents, agents, batch operations, …) over
   * the same connection. Surfaced to handlers as `AppApi.sdk`.
   */
  get sdk(): EngineSdkClient {
    // biome-ignore lint/plugin: `this.client` is the same oca-js client at runtime; exposing its full EngineSdkClient surface is the adapter boundary (see EngineSdkClient in ./sdk.ts).
    return this.client as OcaClient & EngineSdkClient;
  }

  async deployResources(
    resources: { name: string; content: string; contentType: string }[],
  ): Promise<{ deployed: number }> {
    const files = resources.map((r) => new File([r.content], r.name, { type: r.contentType }));
    await this.client.createDeployment({ resources: files });
    return { deployed: resources.length };
  }

  async createInstance(input: {
    processDefinitionId: string;
    variables?: Record<string, unknown>;
    awaitCompletion?: boolean;
  }): Promise<CreatedProcessInstance> {
    // Auto-thread the `_urban.lineage` envelope (issue #254): a handler that spawns an
    // instance propagates its `rootRequestKey` and stamps `causedByInstanceKey`; a genuine
    // top-level request mints a fresh root. An explicit caller-supplied envelope wins.
    const body = await this.client.createProcessInstance({
      processDefinitionId: input.processDefinitionId,
      variables: applyAmbientLineage(input.variables),
      awaitCompletion: input.awaitCompletion ?? false,
    });
    const rawKey = body.processInstanceKey ?? body.key;
    const key =
      typeof rawKey === "string" || typeof rawKey === "number" ? rawKey : undefined;
    const variables = isRecord(body.variables) ? body.variables : undefined;
    return {
      processInstanceKey: requireProcessInstanceKey(key),
      ...pickProcessDefinitionIdentity(body),
      variables,
    };
  }

  async cancelInstance(input: { processInstanceKey: string }): Promise<void> {
    await this.client.cancelProcessInstance({ processInstanceKey: input.processInstanceKey });
  }

  async publishMessage(input: {
    name: string;
    correlationKey?: string;
    variables?: Record<string, unknown>;
  }): Promise<void> {
    // Message-started instances inherit lineage too (issue #254): thread the envelope onto the
    // message variables so the instance the message starts carries `_urban.lineage`.
    await this.client.publishMessage({
      name: input.name,
      correlationKey: input.correlationKey ?? "",
      variables: applyAmbientLineage(input.variables),
    });
  }

  async searchUserTasks(filter?: UserTaskSearchFilter): Promise<UserTaskSummary[]> {
    return (await this.searchUserTasksPage(filter ? { filter } : undefined)).items;
  }

  async searchUserTasksPage(query?: UserTaskSearchQuery): Promise<SearchPage<UserTaskSummary>> {
    // The whole generated query (filter with every operator, sort, page) is forwarded through the
    // generic `normalizeSearchFilter`, which trims a padded key selector and rejects a blank one (#725)
    // (No Drift Surfaces with `WasmEngineClient`, which builds the SAME request — issue #636).
    // Zero-wait consistency: a user-task search is an eventually consistent read.
    const body = await this.client.searchUserTasks(userTaskSearchRequest(query), {
      consistency: { waitUpToMs: 0 },
    });
    return mapSearchPage(body, (row) => mapUserTaskRow(row, this.log));
  }

  /** The open (answerable) user tasks — `searchUserTasks` pinned to `state: "CREATED"`.
   *  The single safe accessor for reconcile/affordance paths (see `EngineClient.openUserTasks`);
   *  derives from `searchUserTasks` so the two cannot drift. */
  openUserTasks(filter?: UserTaskFilter): Promise<UserTaskSummary[]> {
    return this.searchUserTasks({ ...filter, state: "CREATED" });
  }

  async getForm(input: { formKey?: string; formId?: string }): Promise<FormSchema | null> {
    // The engine addresses deployed forms by key (`GET /forms/{formKey}`). A user task's
    // `formKey` is the engine's resolution of its `formId` linkage to the latest deployed
    // form, so callers pass that key. `formId` is accepted as a fallback identifier for
    // engines that address a form by its id; either way the engine returns the current
    // form or 404s (→ null) when there is no such form.
    //
    // This is the single gate that resolves which identifier addresses the form: an
    // empty/whitespace identifier is treated as *absent* (via the shared presence rule in
    // `resolveFormIdentifier`) so a blank `formKey` (e.g. a `?formKey=` query param) falls
    // through to a valid `formId` instead of being taken as a present-but-unresolvable key
    // that short-circuits to null. The REST gateway addresses a form by `value` regardless
    // of whether it is a deploy key or an authored id, so `kind` is not consulted here.
    const resolved = resolveFormIdentifier(input);
    if (resolved == null) return null;
    const key = resolved.value;
    let body: Record<string, unknown>;
    try {
      body = await this.client.getFormByKey(
        { formKey: key },
        { consistency: { waitUpToMs: 0 } },
      );
    } catch (err) {
      this.log("warn", "getForm: engine form fetch failed", {
        key,
        formKey: input.formKey,
        formId: input.formId,
        err: err instanceof Error ? err.message : String(err),
      });
      return null;
    }
    if (!isRecord(body)) return null;
    // The engine serializes the form-js schema as a JSON string; parse it to the object
    // the surface renders. Tolerate an already-parsed object (an in-memory/embedded engine).
    const schema = parseFormSchema(body.schema);
    if (!schema) {
      if (typeof body.schema === "string") {
        this.log("warn", "getForm: form schema is not valid JSON", { key, formKey: input.formKey, formId: input.formId });
      }
      return null;
    }
    return buildFormSchema({
      schema,
      formKey: body.formKey,
      formId: body.formId,
      version: body.version,
    });
  }

  async completeUserTask(userTaskKey: string, variables?: Record<string, unknown>): Promise<void> {
    await this.client.completeUserTask({ userTaskKey, variables: variables ?? {} });
  }

  async searchProcessInstances(filter?: ProcessInstanceFilter): Promise<ProcessInstanceSnapshot[]> {
    return (await this.searchProcessInstancesPage(filter ? { filter } : undefined)).items;
  }

  async searchProcessInstancesPage(
    query?: ProcessInstanceSearchQuery,
  ): Promise<SearchPage<ProcessInstanceSnapshot>> {
    // The shared `processInstanceSearchRequest` forwards every generated filter property and
    // translates the legacy `processInstanceKeys` list (issue #636); zero-wait consistency (an
    // eventually consistent read); each row goes through the single `mapProcessInstanceRow` gate.
    const body = await this.client.searchProcessInstances(processInstanceSearchRequest(query), {
      consistency: { waitUpToMs: 0 },
    });
    return mapSearchPage(body, (row) => mapProcessInstanceRow(row, this.log));
  }

  async searchElementInstances(
    filter?: ElementInstanceFilter,
  ): Promise<ElementInstanceSummary[]> {
    return (await this.searchElementInstancesPage(filter ? { filter } : undefined)).items;
  }

  async searchElementInstancesPage(
    query?: ElementInstanceSearchQuery,
  ): Promise<SearchPage<ElementInstanceSummary>> {
    // The generated query forwarded through the shared `elementInstanceSearchRequest` (issue #636),
    // zero-wait consistency (an eventually consistent read), each row through the single
    // `mapElementInstanceRow` gate (shared with `getElementInstance`), malformed rows dropped.
    const body = await this.client.searchElementInstances(elementInstanceSearchRequest(query), {
      consistency: { waitUpToMs: 0 },
    });
    return mapSearchPage(body, (row) => mapElementInstanceRow(row, this.log));
  }

  async searchElementInstanceWaitStates(
    filter?: ElementInstanceWaitStateFilter,
  ): Promise<ElementInstanceWaitState[]> {
    return (await this.searchElementInstanceWaitStatesPage(filter ? { filter } : undefined)).items;
  }

  async searchElementInstanceWaitStatesPage(
    query?: ElementInstanceWaitStateSearchQuery,
  ): Promise<SearchPage<ElementInstanceWaitState>> {
    // The shared `elementInstanceWaitStateSearchRequest` rejects a `waitStateType` outside the
    // deployed floor (`JOB | MESSAGE | USER_TASK`) client-side, identically to the WASM adapter,
    // instead of letting the gateway answer an opaque HTTP 422 (No Drift Surfaces). The SDK nests
    // park-specific fields under `details`, which `mapElementInstanceWaitStateRow` unwraps.
    const request = elementInstanceWaitStateSearchRequest(query);
    const body = await this.client.searchElementInstanceWaitStates(request, {
      consistency: { waitUpToMs: 0 },
    });
    return mapSearchPage(body, (row) => mapElementInstanceWaitStateRow(row, this.log));
  }

  async getElementInstance(
    elementInstanceKey: string,
  ): Promise<ElementInstanceSummary | null> {
    // A blank key can never address an element instance — short-circuit to null rather than
    // issue a `GET /element-instances/` with an empty segment. Normalize the key up front (as
    // `getForm` resolves a normalized identifier before fetching) so a padded-but-valid key
    // like `" 5 "` addresses the same element instance rather than 404ing on the raw segment.
    if (typeof elementInstanceKey !== "string" || elementInstanceKey.trim() === "") {
      return null;
    }
    const key = elementInstanceKey.trim();
    let body: Record<string, unknown>;
    try {
      body = await this.client.getElementInstance(
        { elementInstanceKey: key },
        { consistency: { waitUpToMs: 0 } },
      );
    } catch (err) {
      // A 404 (no such element instance) is an expected "not found", not a fault — mirror
      // `getForm`, which treats a failed fetch as absence (null) rather than propagating.
      this.log("warn", "getElementInstance: engine fetch failed", {
        elementInstanceKey: key,
        err: err instanceof Error ? err.message : String(err),
      });
      return null;
    }
    if (!isRecord(body)) return null;
    return mapElementInstanceRow(body, this.log) ?? null;
  }

  async searchIncidents(filter?: IncidentFilter): Promise<IncidentSummary[]> {
    return (await this.searchIncidentsPage(filter ? { filter } : undefined)).items;
  }

  async searchIncidentsPage(query?: IncidentSearchQuery): Promise<SearchPage<IncidentSummary>> {
    // Same shape as `searchElementInstancesPage`: shared `incidentSearchRequest`, zero-wait read,
    // each row through the single `mapIncidentRow` gate.
    const body = await this.client.searchIncidents(incidentSearchRequest(query), {
      consistency: { waitUpToMs: 0 },
    });
    return mapSearchPage(body, (row) => mapIncidentRow(row, this.log));
  }

  /** Walk every offset page of a user task's effective variables. `undefined` means the server
   *  does not implement the endpoint (HTTP 501, or 404 for an unknown route) so the caller can
   *  fall back; any other failure propagates. Bounded by a page cap so a server that never
   *  returns a short page cannot loop forever. */
  async #readEffectiveVariables(
    userTaskKey: string,
    name: string | undefined,
  ): Promise<Record<string, unknown>[] | undefined> {
    const limit = EFFECTIVE_VARIABLES_PAGE_LIMIT;
    const out: Record<string, unknown>[] = [];
    for (let pageNo = 0; pageNo < EFFECTIVE_VARIABLES_MAX_PAGES; pageNo++) {
      const page = { from: pageNo * limit, limit };
      let body: Record<string, unknown>;
      try {
        body = await this.client.searchUserTaskEffectiveVariables(
          name ? { userTaskKey, filter: { name }, page } : { userTaskKey, page },
          { consistency: { waitUpToMs: 0 } },
        );
      } catch (err) {
        const status = httpStatusOf(err);
        if (pageNo === 0 && (status === 501 || status === 404)) {
          this.log("warn", "searchVariables: effective-variables endpoint unavailable; falling back", {
            userTaskKey,
            status,
          });
          return undefined;
        }
        throw err;
      }
      const raw = Array.isArray(body.items) ? body.items : [];
      out.push(...raw.filter(isRecord));
      const total = isRecord(body.page) && typeof body.page.totalItems === "number" ? body.page.totalItems : undefined;
      if (raw.length < limit || (total !== undefined && page.from + raw.length >= total)) return out;
    }
    this.log("warn", "searchVariables: effective-variables page cap reached; result truncated", { userTaskKey });
    return out;
  }

  async searchVariables(filter?: VariableFilter): Promise<VariableSummary[]> {
    const split = splitUserTaskVariableFilter(filter);
    const { taskKey: userTaskKey, processInstanceKey, scopeKey, name } = split;
    if (userTaskKey) {
      // The task's effective variables (#704): the engine resolves the task's own scope chain
      // (nearer scope wins, siblings excluded). That endpoint filters by `name` only, so the
      // instance/scope selectors are applied to the RESOLVED rows here — same effective result.
      const items = await this.#readEffectiveVariables(userTaskKey, name);
      if (items !== undefined) {
        return items.flatMap((it) => {
          const mapped = mapVariableRow(it, this.log);
          if (!mapped) return [];
          if (processInstanceKey && mapped.processInstanceKey !== processInstanceKey) return [];
          if (scopeKey && mapped.scopeKey !== scopeKey) return [];
          return [mapped];
        });
      }
      // The server has no effective-variables endpoint (501/404): fall back to the flat
      // process-instance search so task forms keep their process-scope prefill. Without a
      // process instance to bound it, a flat search would leak every instance's variables —
      // return nothing instead (fail closed).
      if (!processInstanceKey) return [];
      // Pin the fallback to the process scope unless a scope was asked for: a whole-instance read
      // would also return sibling sub-process rows — the leak the task selector exists to prevent.
      return (
        await this.searchVariablesPage({
          filter: { processInstanceKey, scopeKey: scopeKey ?? processInstanceKey, ...(name ? { name } : {}) },
        })
      ).items;
    }
    return (await this.searchVariablesPage(split.filter ? { filter: split.filter } : undefined)).items;
  }

  async searchVariablesPage(query?: VariableSearchQuery): Promise<SearchPage<VariableSummary>> {
    // Same shape as `searchProcessInstancesPage`: the generated query forwarded through the shared
    // `variableSearchRequest`, zero-wait consistency, each row through the single `mapVariableRow`.
    const body = await this.client.searchVariables(variableSearchRequest(query), {
      consistency: { waitUpToMs: 0 },
    });
    return mapSearchPage(body, (row) => mapVariableRow(row, this.log));
  }

  async searchJobs(filter?: JobFilter): Promise<JobSummary[]> {
    return (await this.searchJobsPage(filter ? { filter } : undefined)).items;
  }

  async searchJobsPage(query?: JobSearchQuery): Promise<SearchPage<JobSummary>> {
    // Same shape as `searchIncidentsPage`: shared `jobSearchRequest`, zero-wait read, each row
    // through the single `mapJobRow` gate.
    const body = await this.client.searchJobs(jobSearchRequest(query), {
      consistency: { waitUpToMs: 0 },
    });
    return mapSearchPage(body, (row) => mapJobRow(row, this.log));
  }

  async getProcessDefinitionXml(
    processDefinitionKey: string,
  ): Promise<string | null> {
    // A blank key can never address a definition — short-circuit to null rather than issue a
    // `GET /v2/process-definitions//xml` with an empty segment. Normalize a padded-but-valid key so
    // `" 5 "` addresses the same definition, mirroring `getElementInstance`.
    const key = presentEngineKey(processDefinitionKey);
    if (key === undefined) return null;
    let xml: unknown;
    try {
      xml = await this.client.getProcessDefinitionXml(
        { processDefinitionKey: key },
        { consistency: { waitUpToMs: 0 } },
      );
    } catch (err) {
      // A 404 (no such definition) is an expected "not found", not a fault — mirror `getForm`/
      // `getElementInstance`, which treat a failed fetch as absence (null) rather than propagating.
      this.log("warn", "getProcessDefinitionXml: engine fetch failed", {
        processDefinitionKey: key,
        err: err instanceof Error ? err.message : String(err),
      });
      return null;
    }
    // The endpoint returns the raw BPMN XML as a string (204 → empty). Treat a blank/absent body
    // as "no XML" (null) so a caller distinguishes "have it" from "don't".
    return typeof xml === "string" && xml.trim() !== "" ? xml : null;
  }

  async searchAgentInstances(filter?: AgentInstanceFilter): Promise<AgentInstanceSummary[]> {
    return (await this.searchAgentInstancesPage(filter ? { filter } : undefined)).items;
  }

  async searchAgentInstancesPage(
    query?: AgentInstanceSearchQuery,
  ): Promise<SearchPage<AgentInstanceSummary>> {
    // The whole generated query (filter with every operator, sort, page) is forwarded through the
    // generic `normalizeSearchFilter` — no per-field mapping to drift behind the spec (#630).
    // Zero-wait consistency (an agent-instance search is eventually consistent); each row goes
    // through the single `mapAgentInstanceRow` gate, dropping malformed rows.
    // Metered: when the client was built over `measuringFetch`, the transport bytes of every HTTP
    // response behind this page (SDK-internal retries included) surface as `responseBytes` (#749).
    const { value: body, responseBytes } = await meterResponses(() =>
      this.client.searchAgentInstances(agentInstanceSearchRequest(query), {
        consistency: { waitUpToMs: 0 },
      }),
    );
    const page = mapAgentInstancePage(body, this.log);
    return responseBytes === undefined ? page : { ...page, responseBytes };
  }

  async searchAgentInstanceHistory(
    agentInstanceKey: string,
    filter?: AgentHistoryFilter,
  ): Promise<AgentHistoryRecord[]> {
    return (await this.searchAgentInstanceHistoryPage(agentInstanceKey, filter ? { filter } : undefined))
      .items;
  }

  async searchAgentInstanceHistoryPage(
    agentInstanceKey: string,
    query?: AgentHistorySearchQuery,
  ): Promise<SearchPage<AgentHistoryRecord>> {
    // A blank key can never address an agent instance — short-circuit to an empty page rather
    // than issue a `POST /agent-instances//history/search` with an empty path segment. Normalize a
    // padded-but-valid key so `" 5 "` addresses the same instance, mirroring `getElementInstance`.
    const key = presentEngineKey(agentInstanceKey);
    if (key === undefined) return { items: [], page: emptySearchPageInfo() };
    const { value: body, responseBytes } = await meterResponses(() =>
      this.client.searchAgentInstanceHistory(
        { agentInstanceKey: key, ...agentHistorySearchRequest(query) },
        { consistency: { waitUpToMs: 0 } },
      ),
    );
    const page = mapAgentHistoryPage(body, this.log);
    return responseBytes === undefined ? page : { ...page, responseBytes };
  }

  async getAgentInstance(agentInstanceKey: string): Promise<AgentInstanceSummary | null> {
    // A blank key can never address an agent instance — short-circuit to null rather than issue a
    // `GET /agent-instances/` with an empty segment. Normalize a padded-but-valid key, mirroring
    // `getElementInstance`/`getProcessDefinitionXml`.
    const key = presentEngineKey(agentInstanceKey);
    if (key === undefined) return null;
    let body: Record<string, unknown>;
    try {
      body = await this.client.getAgentInstance(
        { agentInstanceKey: key },
        { consistency: { waitUpToMs: 0 } },
      );
    } catch (err) {
      // A 404 (no such agent instance) is an expected "not found", not a fault — mirror `getForm`/
      // `getElementInstance`, which treat a failed fetch as absence (null) rather than propagating.
      this.log("warn", "getAgentInstance: engine fetch failed", {
        agentInstanceKey: key,
        err: err instanceof Error ? err.message : String(err),
      });
      return null;
    }
    if (!isRecord(body)) return null;
    return mapAgentInstanceRow(body, this.log) ?? null;
  }

  async resolveIncident(input: { incidentKey: string }): Promise<void> {
    await this.client.resolveIncident({
      incidentKey: requireEngineKey(input.incidentKey, "incidentKey"),
    });
  }

  async updateJobRetries(input: { jobKey: string; retries: number }): Promise<void> {
    // The "retry a failed job" operation: a job's remaining retries are the `retries` field of
    // the `updateJob` changeset. Bumping them back above zero makes a failed job activatable so a
    // paired `resolveIncident` can return it to the pool.
    const jobKey = requireEngineKey(input.jobKey, "jobKey");
    // `retries` serializes straight into the engine changeset, and `number` admits `NaN`,
    // fractional, and negative values — none of which is a valid retry count. Reject them up
    // front so a tool-driven call fails with a clear message instead of an opaque engine error.
    if (!Number.isInteger(input.retries) || input.retries < 0) {
      throw new Error("retries must be a non-negative integer");
    }
    await this.client.updateJob({
      jobKey,
      changeset: { retries: input.retries },
    });
  }

  async setVariables(input: {
    scopeKey: string;
    variables: Record<string, unknown>;
    local?: boolean;
  }): Promise<void> {
    // A scope is addressed by its element-instance key (the process instance's root scope is an
    // element instance too), so `scopeKey` maps straight onto `elementInstanceKey`. `local`
    // defaults to engine behaviour (propagate to the outermost scope) when unset.
    await this.client.createElementInstanceVariables({
      elementInstanceKey: requireEngineKey(input.scopeKey, "scopeKey"),
      variables: input.variables,
      ...(input.local === undefined ? {} : { local: input.local }),
    });
  }

  async registerWorker(
    jobType: string,
    handler: JobHandler,
    options?: RegisterWorkerOptions,
  ): Promise<WorkerSubscription> {
    // Fail closed once shutdown has passed its last drain of the live set: a worker admitted
    // during the final stopAllWorkers()/close() awaits would outlive the transport, and the
    // memoised close() promise would never drain it.
    if (this.sealed) {
      throw new Error(`cannot register worker ${jobType}: engine client is closing or closed`);
    }
    const worker = this.client.createJobWorker({
      jobType,
      workerName: options?.workerName ?? `urban:${jobType}`,
      maxParallelJobs: options?.maxParallelJobs ?? 8,
      // The job lock timeout (issue #596): pass it through only when declared, so an
      // undeclared worker keeps the SDK's default lock rather than an explicit value.
      ...(options?.timeoutMs !== undefined ? { jobTimeoutMs: options.timeoutMs } : {}),
      // Retry-later's bounded-total deadline lives in a job-local variable; fetch it too.
      // An empty list means "all variables" — keep it empty (appending would narrow it).
      fetchVariables: options?.fetchVariables === undefined || options.fetchVariables.length === 0
        ? options?.fetchVariables
        : [...options.fetchVariables, RETRY_LATER_UNTIL_VARIABLE],
      jobHandler: async (job) => {
        const rawKey = job.jobKey;
        if (rawKey == null || rawKey === "") {
          this.log("warn", `activation ${jobType}: skipping job with no jobKey in engine response`);
          return undefined;
        }
        const engineJob: EngineJob = {
          jobKey: String(rawKey),
          jobType,
          processInstanceKey:
            job.processInstanceKey != null ? String(job.processInstanceKey) : undefined,
          elementId: job.elementId,
          variables: retryLaterHandlerVariables(job.variables ?? {}, options?.fetchVariables),
        };
        let out: Record<string, unknown> | void;
        try {
          out = await handler(engineJob);
        } catch (err) {
          // A handler-raised BPMN error is a modelled, non-retryable outcome:
          // report it as a BPMN error (routed to an error boundary/event) rather
          // than a plain failure. If the transport lacks `error` (older SDK) — or
          // the `error` call itself fails — fall through to the `fail` path below
          // so the job is still acknowledged rather than left to lock-timeout.
          if (isBpmnError(err) && typeof job.error === "function") {
            // `message` is typed loosely (the guard survives module duplication),
            // so coerce to a string before slicing to avoid a secondary crash.
            const raw = err.message;
            const message = typeof raw === "string" && raw.length > 0 ? raw : err.errorCode;
            this.log("info", `handler ${jobType} raised BPMN error`, {
              errorCode: err.errorCode,
            });
            try {
              return await job.error({
                errorCode: err.errorCode,
                errorMessage: message.slice(0, 500),
              });
            } catch (errReportErr) {
              this.log("warn", `handler ${jobType}: BPMN error report failed, failing the job`, {
                err: errReportErr instanceof Error ? errReportErr.message : String(errReportErr),
              });
              // fall through to the fail path
            }
          }
          const message = err instanceof Error ? err.message : String(err);
          if (isRetryLaterError(err)) {
            const retried = await this.failRetryLater(job, jobType, err, message);
            if (retried) return undefined;
          }
          this.log("error", `handler ${jobType} threw`, {
            err: message,
            jobKey: engineJob.jobKey,
            processInstanceKey: engineJob.processInstanceKey,
            elementId: engineJob.elementId,
          });
          try {
            // A generic handler failure omits the retry count so the SDK decrements the job's
            // remaining retries (`job.retries - 1`): a transient failure (e.g. a fleeting store
            // error) self-heals on redelivery and only parks as an incident once the budget is
            // exhausted. A `BpmnError` reaching here (no `job.error()` transport, or the error
            // report itself threw) is the exception: it is a modelled, DETERMINISTIC outcome, so
            // retrying would re-throw the same error and burn the budget for nothing — pin
            // `retries: 0` to keep it non-retryable. Await + swallow so a rejected `fail` cannot
            // escape as an unhandled rejection.
            const body: { errorMessage: string; retries?: number } = {
              errorMessage: message.slice(0, 500),
            };
            // Same for a non-retryable error (e.g. a `MissingVariableError`, issue #154): a missing
            // required variable re-fails identically on redelivery, so park it as an incident now.
            if (isBpmnError(err) || isNonRetryableError(err)) body.retries = 0;
            return await job.fail(body);
          } catch {
            return undefined;
          }
        }
        // The handler resolved: its work is done. Reporting that result to the engine
        // (`complete`) is a SEPARATE concern — a failure here is a transport/engine problem
        // (e.g. a transient store error), NOT a handler bug. Failing it (even with a decrementing
        // retry) would burn the job's retry budget for a completion we can't confirm didn't land.
        // Instead, log and leave the job locked so the engine redelivers it on lock timeout;
        // handlers are idempotent (at-least-once), so a redelivery re-completes cleanly.
        try {
          return await job.complete(out ?? {});
        } catch (completeErr) {
          const message = completeErr instanceof Error ? completeErr.message : String(completeErr);
          this.log("error", `complete ${jobType} failed; leaving job for engine redelivery`, {
            err: message,
            jobKey: engineJob.jobKey,
            processInstanceKey: engineJob.processInstanceKey,
            elementId: engineJob.elementId,
          });
          const onCompleteFailure = options?.onCompleteFailure;
          if (onCompleteFailure) {
            try {
              await onCompleteFailure({ job: engineJob, status: httpStatusOf(completeErr), cause: completeErr });
            } catch (hookErr) {
              this.log("warn", `complete ${jobType}: onCompleteFailure hook threw`, {
                err: hookErr instanceof Error ? hookErr.message : String(hookErr),
                jobKey: engineJob.jobKey,
              });
            }
          }
          return undefined;
        }
      },
    });
    // The oca-js job worker owns its own start lifecycle: `createJobWorker` runs
    // async Nano/Falcon selection and, once the transport is bound, starts polling
    // (REST) or subscribing (Falcon) itself — the worker autostarts.
    this.workers.add(worker);
    this.reportTransport(worker, jobType);

    return {
      jobType,
      unsubscribe: async () => {
        // Hand the worker's drain to this caller BEFORE awaiting it (issue #449): a handler that
        // awaits `app.stop()` keeps `stopGracefully` pending until it settles, and the workers
        // module bounds THIS wait by its settlement deadline. Leaving the worker in `workers`
        // would make `close()` await the very same draining handler a second time — unbounded —
        // deadlocking a self-stopping handler's teardown.
        this.workers.delete(worker);
        await this.stopWorker(worker);
      },
    };
  }

  /** Fail a job for a retry-later throw (issue #696): back-off without spending a retry, via the
   *  shared {@link planRetryLater} decision. Returns `false` when the job must instead fail normally
   *  (bounded total elapsed, retries unknown, deadline unstampable, or the back-off report itself failed). */
  private async failRetryLater(
    job: OcaActivatedJob,
    jobType: string,
    err: RetryLaterLike,
    message: string,
  ): Promise<boolean> {
    const plan = planRetryLater(
      err,
      Date.now(),
      job.retries,
      job.variables?.[RETRY_LATER_UNTIL_VARIABLE],
      job.elementInstanceKey != null,
    );
    if (plan.kind === "fail") return false;
    if (!this.retryBackOff) {
      this.log("warn", `handler ${jobType} asked to retry later, but the transport may drop retryBackOff; failing normally`, {
        err: message,
      });
      return false;
    }
    try {
      if (plan.stampUntil !== undefined && job.elementInstanceKey != null) {
        await this.client.createElementInstanceVariables({
          elementInstanceKey: requireEngineKey(String(job.elementInstanceKey), "elementInstanceKey"),
          variables: { [RETRY_LATER_UNTIL_VARIABLE]: plan.stampUntil },
          local: true,
        });
      }
      this.log("warn", `handler ${jobType} asked to retry later`, {
        err: message,
        backoffMs: plan.backoffMs,
        retries: plan.retries,
      });
      await job.fail({ errorMessage: message.slice(0, 500), retries: plan.retries, retryBackOff: plan.backoffMs });
      return true;
    } catch (reportErr) {
      this.log("warn", `handler ${jobType}: retry-later report failed, failing the job`, {
        err: reportErr instanceof Error ? reportErr.message : String(reportErr),
      });
      return false;
    }
  }

  /** Log the transport a worker actually selected (`falcon` or `rest`) once oca-js has
   *  resolved it, so a silent REST fallback (no Falcon advertised, a failed upgrade) is
   *  visible in the runtime log. Polls the worker's `transport` getter while it reads
   *  `"pending"`; stops once the worker is torn down. A worker that does not report a
   *  transport (an injected client) logs nothing. */
  private reportTransport(worker: OcaJobWorker, jobType: string): void {
    const check = (): void => {
      if (!this.workers.has(worker)) return;
      const transport = worker.transport;
      if (typeof transport !== "string") return;
      if (transport === "pending") {
        const t: unknown = setTimeout(check, TRANSPORT_POLL_MS);
        unrefTimer(t);
        return;
      }
      this.log(transport === "rest" ? "warn" : "info", `worker ${jobType} transport: ${transport}`, {
        jobType,
        transport,
      });
    };
    check();
  }

  /** Stop one worker, tolerating a Falcon worker whose transport never bound
   *  (detection still pending) — its `stop` throws, which must not fail teardown. */
  private async stopWorker(worker: OcaJobWorker): Promise<void> {
    try {
      await (worker.stopGracefully ? worker.stopGracefully() : worker.stop());
    } catch {
      /* worker never fully started (transport unbound); nothing to drain */
    }
  }

  /** The single in-flight shutdown run, shared by every external close() caller so a concurrent
   *  close() never closes the transport while an earlier call's close-owned drain is pending. */
  private closing: Promise<void> | undefined;

  /** The single drain of the live worker set, kept across a timed-out close() so a retry awaits
   *  the SAME outstanding drain (its workers already left `workers`) instead of starting a fresh,
   *  empty one that would close the transport under a still-running handler (issue #449). */
  private draining: Promise<void> | undefined;

  /** Set once close() has drained the live worker set; registerWorker() rejects from then on. */
  private sealed = false;

  close(): Promise<void> {
    // Publish the shared promise BEFORE any drain runs: deferring runClose() to a microtask means a
    // worker whose stopGracefully() synchronously re-enters close() gets this same promise.
    this.closing ??= Promise.resolve().then(() => this.runClose());
    return this.closing;
  }

  /** Drain every live worker, seal admission, then the SDK's own (REST-fallback) workers. */
  private async drainWorkers(): Promise<void> {
    // Only workers nobody is already draining: an unsubscribed worker's (bounded) drain is owned by
    // its unsubscribe caller, see `registerWorker`. Read the live set each step (no snapshot): a
    // worker unsubscribed while an earlier one drained has left it (its unsubscribe owns the drain),
    // and one registered meanwhile is in it and is drained before the transport closes.
    for (let next = this.workers.values().next(); !next.done; next = this.workers.values().next()) {
      const w = next.value;
      this.workers.delete(w);
      await this.stopWorker(w);
    }
    // Seal admission synchronously after the last drain (no await in between), so no worker can
    // slip in while the final SDK shutdown awaits are pending.
    this.sealed = true;
    try {
      // Also drain any REST-fallback worker the SDK started internally (its handle is
      // not the one we hold), which `stopWorker` above cannot reach.
      await this.client.stopAllWorkers?.();
    } catch {
      /* no workers running / already stopped */
    }
  }

  private async runClose(): Promise<void> {
    // Every drain await below — per-worker stopGracefully() AND the SDK's bulk stopAllWorkers() —
    // can wait on a handler that is itself awaiting this close (directly, or via app.stop()), so the
    // whole drain is bounded fail-closed (issue #449): on expiry reject with a settlement error,
    // keep the transport open (handlers are still alive), and drop the memoised promise so a later
    // close() retries the remaining drain and the transport close.
    this.draining ??= this.drainWorkers();
    const drain = this.draining;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const deadline = new Promise<"timeout">((resolve) => {
      timer = setTimeout(() => resolve("timeout"), this.settleTimeoutMs);
    });
    try {
      const outcome = await Promise.race([drain.then(() => "drained" as const), deadline]);
      if (outcome === "timeout") {
        this.closing = undefined;
        throw new WorkerSettlementError(this.settleTimeoutMs, 1, {
          message: `engine close() timed out after ${this.settleTimeoutMs}ms draining job workers ` +
            "(a handler awaiting its own shutdown?); the transport was NOT closed",
        });
      }
    } finally {
      clearTimeout(timer);
    }
    try {
      await this.client.close?.();
    } catch {
      /* transport already closed / never opened */
    }
  }
}

/**
 * View a real oca-js client as the {@link OcaClient} subset the adapter drives. oca-js types its
 * inputs with branded keys and its results as interfaces (no index signature), so its client is
 * not structurally assignable to the loose, fake-friendly `OcaClient` — but it implements every
 * method with the same runtime contract (the parity is pinned by oca.test.ts against a real
 * oca-js client). This is the single typed boundary between the two shapes.
 */
function toOcaClient(client: OcaClient | EngineSdkClient): OcaClient {
  // biome-ignore lint/plugin: oca-js's branded/interface-typed client implements the OcaClient subset at runtime (pinned by oca.test.ts); this is the one adapter boundary.
  return client as OcaClient;
}

/** How often a pending worker transport selection is re-checked for the log. */
const TRANSPORT_POLL_MS = 50;

/** Let a timer not hold the process open (Node/Deno timers expose `unref`). */
function unrefTimer(t: unknown): void {
  if (isRecord(t) && typeof t.unref === "function") t.unref();
}

/** The one canonical spelling of a `CAMUNDA_TRANSPORT` value (trimmed, lower-cased; unset = auto). */
function normalizeTransport(transport: string | undefined): string {
  return (transport ?? "auto").trim().toLowerCase();
}

/** Map Urban's `CAMUNDA_TRANSPORT` value onto oca-js's `CAMUNDA_WORKER_TRANSPORT`. */
export function workerTransportFor(transport: string | undefined): "auto" | "falcon" | "rest" {
  const mode = normalizeTransport(transport);
  if (mode === "" || mode === "auto") return "auto";
  if (mode === "falcon" || mode === "rest") return mode;
  if (mode === "embedded") {
    throw new Error(
      'CAMUNDA_TRANSPORT "embedded" is not built from env: inject an embedded engine client via the `engine` (or `client`) option',
    );
  }
  throw new Error(`unknown CAMUNDA_TRANSPORT "${transport}" (expected auto, falcon, or rest)`);
}

export interface OcaEngineOptions {
  /** REST base, e.g. http://localhost:8080/v2. */
  restAddress: string;
  token?: string;
  /** CAMUNDA_TRANSPORT: "auto" | "falcon" | "rest". Mapped onto oca-js `CAMUNDA_WORKER_TRANSPORT`. */
  transport?: string;
  log?: Log;
  /** Inject a ready-made client: a real oca-js `createCamundaClient(...)` client (no glue
   *  needed), or a compatible fake / custom transport satisfying {@link OcaClient}. */
  client?: OcaClient | EngineSdkClient;
  /** Override whether the transport forwards FailJob `retryBackOff`. Default: only `transport: "rest"`
   *  (a Falcon transport, selected by `auto` on Nano, is not relied on to forward it). */
  retryBackOff?: boolean;
  /** Extra oca-js configuration (e.g. `CAMUNDA_AUTH_STRATEGY`, `CAMUNDA_BASIC_AUTH_USERNAME`,
   *  OAuth settings), merged under the address/token/transport keys this function derives.
   *  oca-js also reads `CAMUNDA_*` from the process environment itself; a value passed here wins
   *  over the environment, including over a variable that is set but empty. */
  config?: Record<string, string | undefined>;
  /** Real-time bound on close()'s worker drain (see {@link SdkEngineClientOptions.settleTimeoutMs}). */
  settleTimeoutMs?: number;
  /** Per-request transport metrics hook: called once per HTTP response of the client this function
   *  builds (not of an injected `client`) with its method, URL, status and body size. The same
   *  measurement also fills `SearchPage.responseBytes` on paged agent-instance searches (#749). */
  onHttpResponse?: HttpResponseHook;
  /** Test seam: provide the SDK client factory instead of importing oca-js. `fetch` is the measuring
   *  fetch the built client should use for `SearchPage.responseBytes`/`onHttpResponse`. */
  createClient?: (opts: {
    restAddress: string;
    token?: string;
    transport?: string;
    fetch?: (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;
  }) => OcaClient | EngineSdkClient;
}

async function importOca(): Promise<
  (opts: Record<string, unknown>) => OcaClient
> {
  // Indirect the specifier so the (lazily loaded) module is not resolved at
  // typecheck time and stays out of the import graph for injected-client paths.
  const spec = "@camunda8/orchestration-cluster-api";
  const mod: unknown = await import(spec);
  if (!isOcaModule(mod)) {
    throw new Error("@camunda8/orchestration-cluster-api does not export createCamundaClient");
  }
  return mod.createCamundaClient;
}

function isOcaModule(value: unknown): value is {
  createCamundaClient: (opts: Record<string, unknown>) => OcaClient;
} {
  return isRecord(value) && typeof value.createCamundaClient === "function";
}

/** The oca-js `createCamundaClient` config the default engine client is built with. A
 *  static `token` (Urban's `CAMUNDA_TOKEN`) becomes oca-js `CAMUNDA_BEARER_TOKEN` and selects
 *  BEARER unless a strategy was configured explicitly; oca-js reuses the client's auth headers
 *  on the Falcon upgrade for every strategy (BEARER, BASIC, OAUTH). */
export function ocaClientConfig(opts: OcaEngineOptions): Record<string, string> {
  const config: Record<string, string> = {};
  for (const [k, v] of Object.entries(opts.config ?? {})) if (v !== undefined) config[k] = v;
  config.CAMUNDA_REST_ADDRESS = opts.restAddress;
  if (opts.token) {
    config.CAMUNDA_BEARER_TOKEN = opts.token;
    config.CAMUNDA_AUTH_STRATEGY ??= "BEARER";
  }
  config.CAMUNDA_WORKER_TRANSPORT = workerTransportFor(opts.transport);
  return config;
}

/**
 * The environment oca-js must hydrate from so that explicit `config` wins over **empty**
 * variables (#807). oca-js resolves values as config-then-environment, but checks a strategy's
 * required keys as environment-then-config, so `CAMUNDA_BASIC_AUTH_PASSWORD=""` makes it report
 * an explicitly configured password as missing. Returns a copy of the environment without the
 * blank variables that `config` sets, or `undefined` (oca-js reads the process environment
 * itself) when there is nothing to shield. Non-empty variables are never touched.
 */
function shieldedEnv(config: Record<string, string>): Record<string, string | undefined> | undefined {
  const env = processGlobal()?.env;
  if (!env) return undefined;
  const blank = Object.keys(config).filter((key) => env[key]?.trim() === "");
  if (blank.length === 0) return undefined;
  const shielded = { ...env };
  for (const key of blank) delete shielded[key];
  return shielded;
}

/**
 * Build the Urban runtime's `EngineClient`, backed by a single oca-js
 * client. Provide a `client`/`createClient` seam to inject a fake (tests, embedded
 * transport); otherwise a client is constructed from `restAddress`/`token`/`transport`.
 */
export async function createOcaEngineClient(
  opts: OcaEngineOptions,
): Promise<EngineClient> {
  const log = opts.log ?? (() => {});
  let client: OcaClient | EngineSdkClient;
  if (opts.client) {
    client = opts.client;
  } else if (opts.createClient) {
    client = opts.createClient({
      restAddress: opts.restAddress,
      token: opts.token,
      transport: opts.transport,
      fetch: measuringFetch((input, init) => fetch(input, init), opts.onHttpResponse),
    });
  } else {
    const config = ocaClientConfig(opts);
    const env = shieldedEnv(config);
    const createCamundaClient = await importOca();
    client = createCamundaClient({
      config,
      ...(env ? { env } : {}),
      fetch: measuringFetch((input, init) => fetch(input, init), opts.onHttpResponse),
    });
  }
  return new SdkEngineClient(client, log, {
    retryBackOff: opts.retryBackOff ?? normalizeTransport(opts.transport) === "rest",
    ...(opts.settleTimeoutMs !== undefined ? { settleTimeoutMs: opts.settleTimeoutMs } : {}),
  });
}

// ── Deprecated nano-sdk names (kept for one minor release so injecting apps don't break) ──

/** @deprecated Use {@link OcaActivatedJob}. */
export type NanoSdkActivatedJob = OcaActivatedJob;
/** @deprecated Use {@link OcaJobWorkerConfig}. */
export type NanoSdkJobWorkerConfig = OcaJobWorkerConfig;
/** @deprecated Use {@link OcaJobWorker}. */
export type NanoSdkJobWorker = OcaJobWorker;
/** @deprecated Use {@link OcaClient}. */
export type NanoSdkClient = OcaClient;
/** @deprecated Use {@link OcaEngineOptions}. */
export type NanoSdkEngineOptions = OcaEngineOptions;
/** @deprecated Use {@link createOcaEngineClient}. */
export const createNanoSdkEngineClient: typeof createOcaEngineClient = createOcaEngineClient;
