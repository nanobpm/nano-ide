// The full oca-js engine client, surfaced to code-first Urban authors.
//
// `AppApi.engine` is the transport-agnostic seam (deploy, create, message, user
// tasks, workers). When the app runs on the default engine client, `AppApi.sdk` also
// carries the underlying `@camunda8/orchestration-cluster-api` (oca-js) client, giving
// handlers the whole Camunda orchestration-cluster surface — decisions, cluster
// variables, incidents, agents, batch operations, and more — over the same connection,
// without a separate oca-js dependency.
//
// This module is type-only: the `import(...)` type query resolves oca-js's types at
// typecheck and is fully erased at runtime, so re-exporting it from the runtime barrel
// adds no load-time dependency on oca-js.

/** The full oca-js (Camunda orchestration-cluster) engine client type — the value
 *  returned by `createCamundaClient` from `@camunda8/orchestration-cluster-api`. */
export type EngineSdkClient = ReturnType<
  typeof import("@camunda8/orchestration-cluster-api").createCamundaClient
>;
