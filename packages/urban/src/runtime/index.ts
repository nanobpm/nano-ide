// Public API for the Urban runtime (@nanobpm/urban, subpath ./runtime).

// Core runtime
export { createUrbanApp } from "./core/runtime.ts";
export type {
  CreateUrbanAppOptions,
  MountFlags,
  UrbanApp,
} from "./core/runtime.ts";

// Extension-event taxonomy + microkernel (issue #262)
export { EventBus } from "./core/events.ts";
export type {
  DispatchMode,
  Disposer,
  EmitChannel,
  ErrorSink,
  EventBusOptions,
  Listener,
  Middleware,
  ParallelChannel,
  SerialChannel,
  WaterfallChannel,
} from "./core/events.ts";
export { URBAN_EVENT_MODES, createUrbanEvents, mountExtensions, urbanEventMode } from "./core/extensions.ts";
export type {
  DispatchRequest,
  DispatchResponse,
  ExtensionHost,
  ExtensionRegistered,
  ExtensionSetupContext,
  GateDecision,
  GateRequest,
  LifecycleEvent,
  MountExtensionsOptions,
  ReconcileEvent,
  UrbanEventName,
  UrbanEvents,
  UrbanExtension,
} from "./core/extensions.ts";

// Manifest
export {
  bindModeToHost,
  expandEnv,
  expandEnvString,
  isAgenticMode,
  isBindMode,
  loadManifest,
  parseManifest,
  resolveBindHost,
  resolveBindMode,
  workerJobType,
  workerTimeoutMs,
  AGENTIC_MODES,
  ALL_INTERFACES_HOST,
  BIND_ENV_VAR,
  LOOPBACK_HOST,
} from "./core/manifest.ts";
export type {
  ActionDecl,
  AgenticConfig,
  AgenticMode,
  AppManifest,
  BindMode,
  ChatSurface,
  DataSource,
  DomainField,
  DomainType,
  InstanceTracking,
  LlmBinding,
  NetworkConfig,
  PagesSurface,
  Surfaces,
  TaskInboxSurface,
  Trigger,
  Worker,
  WorkerDecl,
} from "./core/manifest.ts";

// Validation
export {
  collectManifestIssues,
  ManifestValidationError,
  validateManifest,
} from "./core/validate.ts";
export type { ValidationIssue } from "./core/validate.ts";

// Host + engine contracts (for custom hosts / tests)
export type {
  EngineClient,
  AgentHistoryFilter,
  AgentHistoryRecord,
  AgentInstanceFilter,
  AgentInstanceSearchQuery,
  AgentHistorySearchQuery,
  SearchPage,
  SearchPageInfo,
  SearchPageRequest,
  AgentInstanceMetrics,
  AgentInstanceSummary,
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
  HostContext,
  HttpHandler,
  HttpRequest,
  HttpResponse,
  HttpServer,
  IncidentState,
  EngineIncidentState,
  IncidentFilter,
  IncidentSearchQuery,
  IncidentSummary,
  JobFilter,
  JobSearchQuery,
  JobHandler,
  JobSummary,
  CreatedProcessInstance,
  ProcessDefinitionIdentity,
  ProcessInstanceFilter,
  ProcessInstanceSearchQuery,
  ProcessInstanceSnapshot,
  ProcessInstanceState,
  RegisterWorkerOptions,
  CompleteFailure,
  SqliteDb,
  UserTaskState,
  UserTaskSummary,
  UserTaskFilter,
  UserTaskSearchFilter,
  UserTaskSearchQuery,
  VariableFilter,
  VariableSearchQuery,
  VariableSummary,
  WatchHandle,
  WorkerSubscription,
} from "./core/host.ts";
// The Camunda `AgentHistoryRecordValue`-parity conversation grammar an {@link AgentHistoryRecord}
// reuses, re-exported from `@nanobpm/agentic/transcript` so a consumer naming an
// `AgentHistoryRecord`'s `role`/`content`/`toolCalls`/`metrics` reaches the SAME types the
// transcript store models rather than a forked projection (No Drift Surfaces).
export type {
  TranscriptContentBlock,
  TranscriptContentType,
  TranscriptToolCall,
  TranscriptTurnMetrics,
  TranscriptTurnRole,
} from "@nanobpm/agentic/transcript";
// Shared form/user-task contract normalization (issue #252): the single source of truth
// both engine adapters (SDK/REST + WASM test double) call, so their form-identifier,
// form-schema, and user-task form-linkage handling cannot drift.
export {
  buildFormSchema,
  parseFormSchema,
  pickFormLinkage,
  presentFormIdentifier,
  resolveFormIdentifier,
} from "./core/form-contract.ts";
// The adapter-agnostic process-definition-identity normalizer (the single mapping both
// `createInstance` and `searchProcessInstances` use), run by both the live SDK adapter and the WASM
// test adapter (`@nanobpm/urban-testkit`). `ProcessDefinitionIdentity` itself is re-exported from `./core/host.ts`.
export {
  pickProcessDefinitionIdentity,
  presentEngineKey,
  presentString,
} from "./core/process-identity.ts";
export type { AppApi, Mounted, RuntimeContext } from "./core/context.ts";
// Structured logging surface (see core/logger.ts): the shape of `AppApi.log`, plus `createLogger`
// so consumers can build a Logger for a custom sink or a no-op test double (`createLogger(() => {})`).
export { createLogger } from "./core/logger.ts";
export type { Logger, LogLevel, LogFields, LogSink } from "./core/logger.ts";

// BPMN error contract: a handler throws `BpmnError(code)` to raise a modelled
// error routed to an error boundary (ADR 0050), instead of a retryable failure.
export { BpmnError, isBpmnError } from "./core/host.ts";
// Blank legacy search selectors are rejected, never widened (issue #725).
export { SearchFilterValidationError, isSearchFilterValidationError } from "./core/search-filter-error.ts";
// Retry-later contract (issue #696): a handler throws `RetryLaterError` (or any error carrying
// `retryAt: Date` / `backoffMs`) to fail the job with back-off without spending a retry.
export {
  RetryLaterError,
  isRetryLaterError,
  planRetryLater,
  retryLaterHandlerVariables,
  RETRY_LATER_UNTIL_VARIABLE,
  RETRY_LATER_MAX_BACKOFF_MS,
  RETRY_LATER_DEFAULT_MAX_TOTAL_MS,
} from "./core/retry-later.ts";
export type { RetryLaterOptions, RetryLaterLike, RetryLaterPlan } from "./core/retry-later.ts";
// Required-variable contract (issue #154): `requireVar(job.variables, "planKey")` throws a typed,
// non-retryable `MissingVariableError` ("required variable `planKey` is not set") → clean incident.
export { MissingVariableError, isNonRetryableError, requireVar } from "./core/required-vars.ts";
// The runtime source of truth for the `EngineClient` method surface (issue #341): a test
// double / adapter iterates it to prove at runtime that it implements the full interface,
// catching the "fake lags the SDK" seam-lag class categorically.
export { ENGINE_CLIENT_METHODS, emptySearchPageInfo, isProcessInstanceState, paginate, PROCESS_INSTANCE_STATES } from "./core/host.ts";
// Deployed wait-state floor (issue nanobpm/nano-ide#497): the `waitStateType` values the
// deployed gateway actually serves, plus the shared guard both EngineClient adapters use so
// a filter outside the floor fails identically in emulation and against a live engine.
export {
  assertDeployedWaitStateType,
  DEPLOYED_WAIT_STATE_TYPES,
  UnsupportedWaitStateTypeError,
} from "./core/host.ts";

// Connector packs (ADR 0050, in-process port)
export {
  adaptConnectorHandler,
  mountConnectors,
  resolveInstalledConnectors,
} from "./core/modules/connectors.ts";
export type { ConnectorsHandle } from "./core/modules/connectors.ts";

// Data layer
export { applyMigrations, DataLayer, openSqliteSource, resolveAppPath, resolveSqlitePath, TypeRepo } from "./core/modules/datasource.ts";
export type { ProvisionedSource } from "./core/modules/datasource.ts";
export { runDataOp } from "./core/modules/dataops.ts";
export type { DataOp, DataRequest, ResolvedSource } from "./core/modules/dataops.ts";
export { makeGateway, Table } from "./core/modules/gateway.ts";
export type {
  ColumnMeta,
  DataSource as GatewayDataSource,
  ExecResult,
  ForeignKeyMeta,
  Row,
  TableMeta,
} from "./core/modules/gateway.ts";
export { createPagesRoutes, mountPages } from "./core/modules/pages.ts";
export type { PagesDataSource, PagesDeps, PagesHandle, PagesOptions } from "./core/modules/pages.ts";
export { cancelInstanceReconciling } from "./core/modules/cancel.ts";
export type { CancelInstanceResult, CancelInstanceState } from "./core/modules/cancel.ts";
export { mountActions, resolveActionHandler } from "./core/modules/actions.ts";
export type { ActionHandler, ActionRequest, ActionResult, ActionsHandle } from "./core/modules/actions.ts";
export { VIEWER_TIMEZONE_HEADER, canonicalTimeZone, hostTimeZone, isIanaTimeZone, localDay, viewerTimeZone } from "./core/timezone.ts";
export { defineOperation, mountApi, readApiBinding, resolveOperationHandler, NotImplemented } from "./core/modules/api.ts";
export type {
  ApiBinding,
  ApiHandle,
  DefaultContract,
  OperationContract,
  OperationHandler,
  OperationInput,
  OperationResult,
} from "./core/modules/api.ts";
export {
  ANONYMOUS_CALLER,
  AUTH_ENV,
  bearerPolicy,
  callerHasRole,
  createAuth,
  readOidcConfig,
} from "./core/modules/auth.ts";
export type { AuthService, BearerPolicy, Caller, OidcConfig } from "./core/modules/auth.ts";
export type { AppJobHandler } from "./core/modules/workers.ts";
export {
  DEFAULT_WORKER_SETTLE_TIMEOUT_MS,
  resolveHandler,
  sdkDecisionEvaluator,
  WorkerSettlementError,
} from "./core/modules/workers.ts";
export {
  buildMessages,
  callLlm,
  resolveProvider,
  runLlmJob,
} from "./core/modules/llm.ts";
export type {
  ChatMessage,
  DecisionEvaluator,
  EnvLookup,
  LlmRuntime,
  LlmVars,
  ProviderConfig,
} from "./core/modules/llm.ts";
export { evalCorrelation } from "./core/modules/triggers.ts";

// Lineage — the framework-level lineage primitive (issue #254): the `_urban.lineage`
// envelope + auto-threading, and the generic read projection that stitches user intent →
// progress (a root request → the instances/PRs/tasks it causes).
export {
  applyAmbientLineage,
  buildLineageTree,
  deriveLineage,
  LINEAGE_KEY,
  LINEAGE_NAMESPACE,
  mintRootRequestKey,
  readLineage,
  writeLineage,
} from "./core/lineage.ts";
export type {
  ApplyLineageOptions,
  LineageAttachment,
  LineageEdge,
  LineageEdgeType,
  LineageEnvelope,
  LineageNode,
  LineageTree,
} from "./core/lineage.ts";
export {
  LINEAGE_ATTACHMENTS_TABLE,
  LINEAGE_EDGES_TABLE,
  LINEAGE_SCHEMA_SQL,
  LineageStore,
  systemClock as lineageSystemClock,
} from "./core/modules/lineage-store.ts";
export type {
  Clock as LineageClock,
  LineageJobLike,
  LineageStoreOptions,
} from "./core/modules/lineage-store.ts";

// ─────────────────────────────────────────── Read models ────────────────────────────────────────
// The declare-once, compile-to-both derived read-model primitive (ADR 0065): a closed expression DSL
// (`col`/`lit`/comparisons/`and`/`or`/`not`/`caseWhen`/`exists`) declared ONCE via `defineReadModel`,
// compiled to BOTH a SQLite VIEW select-list (`compileToSqlSelect`) and an in-process TS function
// (`compileToFn`) from the SAME AST, plus the framework-derived managed VIEW DDL and the parity guard
// that replaces per-projection hand-written parity tests.
//
// SIBLING REGISTRATION POINTS (ADR 0065 rollout — see core/read-model.ts for the full seam docs):
//   • `readModelRegistry`  — register a `defineReadModel(...)` result; the boot path (core/modules/
//     workers.ts) applies its managed VIEW. The `writer-source-inversion` task registers here.
//   • `projectionRegistry` — register a canonical engine-truth projection NAME usable in `exists(...)`.
//     The `canonical-projections` task registers `urban_open_user_tasks` / `urban_instance_state`.
// The GROUP-BY sibling `defineRollup` (ADR 0065, #468): a declare-once aggregate rollup compiled to
// BOTH a managed `*_counts` VIEW and a TS group-reduce (closed aggregate op set: `count`/`countWhere`/
// `max`/`minWhere`/`coalesce`/`add`), registered as a canonical projection via `rollupRegistry` and
// parity-guarded by `assertRollupParity`. `defineReadModel` gains a key-correlated rollup lookup
// (`ReadModelDecl.lookups` + `rcol`) so per-row derivations read a rollup's columns for the base row.
export {
  add,
  and,
  assertReadModelParity,
  assertRollupParity,
  assertSqlIdentifier,
  caseWhen,
  coalesce,
  col,
  compileToFn,
  compileToSqlSelect,
  count,
  countWhere,
  defineReadModel,
  defineRollup,
  deriveReadModelViewDdl,
  eq,
  exists,
  fromProjection,
  fromRollup,
  fromTable,
  gt,
  gte,
  isNotNull,
  isNull,
  joinSource,
  lit,
  lt,
  lte,
  max,
  minWhere,
  neq,
  not,
  or,
  pcol,
  ProjectionRegistry,
  projectionRegistry,
  rcol,
  ReadModelRegistry,
  readModelRegistry,
  RollupRegistry,
  rollupRegistry,
  when,
} from "./core/read-model.ts";
export type {
  AddAgg,
  AggExpr,
  AndExpr,
  BaseRow,
  CaseExpr,
  ColExpr,
  CoalesceAgg,
  CompareExpr,
  CompareOp,
  CountAgg,
  CountWhereAgg,
  DerivationFn,
  ExistsExpr,
  Expr,
  IsNullExpr,
  Literal,
  LitExpr,
  LookupRows,
  MaxAgg,
  MinWhereAgg,
  NotExpr,
  OrExpr,
  ParityDb,
  ParityOptions,
  ParitySample,
  ProjColExpr,
  ProjectionRows,
  ProjectionSource,
  ReadModel,
  ReadModelDecl,
  RollupColExpr,
  Rollup,
  RollupDecl,
  RollupInputs,
  RollupJoinSource,
  RollupLookupDecl,
  RollupParityOptions,
  RollupProjectionSource,
  RollupRelation,
  RollupRollupSource,
  RollupSource,
  RollupTableSource,
  SqlCompileOptions,
  WhenClause,
} from "./core/read-model.ts";

// Canonical engine-truth projection sidecars (ADR 0065, proposal point #1): two framework-owned,
// per-source projections the DSL `exists(...)` derives over — `urban_open_user_tasks` (which instances
// are parked on a human) and `urban_instance_state` (per-instance engine lifecycle state). Provisioned
// next to the lineage sidecar in core/modules/workers.ts; registered into `projectionRegistry` under
// their stable DSL names via `registerCanonicalProjections()`.
export {
  CANONICAL_PROJECTIONS,
  registerCanonicalProjections,
} from "./core/modules/canonical-projections.ts";
export {
  OPEN_USER_TASKS_PROJECTION,
  OPEN_USER_TASKS_SCHEMA_SQL,
  OPEN_USER_TASKS_TABLE,
  OpenUserTasksStore,
} from "./core/modules/open-user-tasks-store.ts";
export type {
  OpenUserTaskRow,
  OpenUserTasksStoreOptions,
} from "./core/modules/open-user-tasks-store.ts";
export {
  INSTANCE_STATE_PROJECTION,
  INSTANCE_STATE_SCHEMA_SQL,
  INSTANCE_STATE_TABLE,
  InstanceStateStore,
} from "./core/modules/instance-state-store.ts";
export type {
  InstanceStateRow,
  InstanceStateStoreOptions,
} from "./core/modules/instance-state-store.ts";
// The DERIVED half of the instanceTracking writer→source inversion (ADR 0065, #439-L1 / #318): the
// builder that declares a binding's effective-status read model — the terminal + wait-on-human edges —
// as ONE `defineReadModel` derivation over the canonical projections, compiled to both the managed
// SQLite VIEW and the TS function. The reconciler feeds the projections; this derives the status edge.
export {
  DEFAULT_DERIVED_STATUS_COLUMN,
  defaultInstanceTrackingViewName,
  defineInstanceTrackingReadModel,
  deriveInstanceStatusExpr,
  instanceTrackingReadModelTarget,
  TERMINATED_STATE,
  terminatedEdgeExpr,
  waitingHumanEdgeExpr,
} from "./core/modules/instance-status-read-model.ts";
// instance in?" from the BPMN scope hierarchy + write-provenance (Tier 0, zero declaration), an
// optional `nano:phase` override (Tier 1), and a lineage rollup for the epic frontier (Tier 2).
export {
  buildScopeIndex,
  derivePhase,
  deriveInstancePhases,
  furthestReached,
  rollupLineagePhase,
  SCOPE_CONTAINERS,
} from "./core/phase.ts";
export type {
  CrumbKind,
  CrumbSource,
  DerivePhaseOptions,
  FurthestReached,
  InstancePhase,
  LineagePhaseRollup,
  Phase,
  PhaseCrumb,
  PhaseGranularity,
  ProvenanceProgressRow,
  ScopeElement,
  ScopeIndex,
} from "./core/phase.ts";

// Model deploy (deploy-by-convention under `resources/`, ADR 0062)
export { deployModels, RESOURCES_DIR } from "./core/modules/deploy.ts";
export { defaultScheduler, MAX_TIMER_DELAY_MS } from "./core/modules/scheduler.ts";
export type { SchedulerDeps } from "./core/modules/scheduler.ts";

// Adapters + engine + run entrypoint
export { createNodeHost } from "./adapters/node.ts";
export { createDenoHost } from "./adapters/deno.ts";
export { isDeno, selectHost } from "./adapters/detect.ts";
export {
  agentHistorySearchRequest,
  agentInstanceSearchRequest,
  createNanoSdkEngineClient,
  createOcaEngineClient,
  elementInstanceSearchRequest,
  elementInstanceWaitStateSearchRequest,
  incidentSearchRequest,
  jobSearchRequest,
  mapAgentHistoryPage,
  mapAgentInstancePage,
  mapProcessInstanceRow,
  mapSearchPage,
  mapUserTaskRow,
  mapVariableRow,
  ocaClientConfig,
  processInstanceSearchRequest,
  SdkEngineClient,
  splitUserTaskVariableFilter,
  userTaskSearchRequest,
  variableSearchRequest,
  workerTransportFor,
} from "./engine/nanosdk.ts";
export type {
  NanoSdkActivatedJob,
  NanoSdkClient,
  NanoSdkEngineOptions,
  NanoSdkJobWorker,
  NanoSdkJobWorkerConfig,
  OcaActivatedJob,
  OcaClient,
  OcaEngineOptions,
  OcaJobWorker,
  OcaJobWorkerConfig,
} from "./engine/nanosdk.ts";
export type { EngineSdkClient } from "./engine/sdk.ts";
export type { HttpResponseHook, HttpResponseMetrics } from "./engine/transport-metrics.ts";
export { engineAuthConfig, installSignalHandlers, runFromEnv } from "./run.ts";
export type { RunOptions } from "./run.ts";
export { runDev, shouldReload } from "./devserver.ts";
export type { DevDeps, DevOptions, DevServer } from "./devserver.ts";
