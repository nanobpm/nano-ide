// runFromEnv — the one-call entrypoint a scaffolded app's main and the `urban run` CLI both
// use: select the host for the current runtime, build the oca-js engine client from env,
// create the Urban app, start it, and install a graceful-shutdown handler.

import { createUrbanApp, type CreateUrbanAppOptions, type UrbanApp } from "./core/runtime.ts";
import { selectHost } from "./adapters/detect.ts";
import { denoGlobal, processGlobal } from "./adapters/globals.ts";
import { createOcaEngineClient } from "./engine/nanosdk.ts";
import type { EngineClient } from "./core/host.ts";

export interface RunOptions extends Partial<CreateUrbanAppOptions> {
  /** App root. Default ".". */
  root?: string;
  /** Engine REST base. Default $CAMUNDA_REST_ADDRESS or http://localhost:8080/v2. */
  restAddress?: string;
  /**
   * Job-worker transport (oca-js `CAMUNDA_WORKER_TRANSPORT`): "auto" (default) upgrades
   * job serving to the Falcon protocol on a Nano server and falls back to REST elsewhere;
   * "falcon" forces it; "rest" never upgrades. Overridable via $CAMUNDA_TRANSPORT. (An
   * embedded engine is injected via `engine`, not selected here.)
   */
  transport?: string;
  /** Install SIGINT/SIGTERM handlers to stop the app. Default true. */
  handleSignals?: boolean;
}

export async function runFromEnv(opts: RunOptions = {}): Promise<UrbanApp> {
  const host = opts.host ?? selectHost({ cwd: opts.root });
  const restAddress =
    opts.restAddress ?? host.env("CAMUNDA_REST_ADDRESS") ?? "http://localhost:8080/v2";
  const transport = opts.transport ?? host.env("CAMUNDA_TRANSPORT") ?? "auto";

  const engine: EngineClient =
    opts.engine ??
    (await createOcaEngineClient({
      restAddress,
      token: host.env("CAMUNDA_TOKEN"),
      transport,
      config: engineAuthConfig(host.env.bind(host)),
      log: host.log,
    }));

  // Forward every CreateUrbanAppOptions field verbatim (workerSettleTimeoutMs, scheduler,
  // extensions, …): strip only the run-only keys, so a newly added app option can never be
  // silently dropped by a hand-maintained allow-list.
  const { root: _root, restAddress: _rest, transport: _transport, handleSignals: _signals, ...appOpts } = opts;
  const app = await createUrbanApp({
    ...appOpts,
    host,
    engine,
    // The host is anchored at opts.root (cwd), so its APIs are already
    // root-relative; passing opts.root here as well would double-prefix every
    // path (e.g. "<root>/<root>/nano.app.json"). Keep root "." for the app.
    root: ".",
  });
  await app.start();

  if (opts.handleSignals !== false) installSignalHandlers(() => app.stop());
  return app;
}

/** The oca-js auth settings read from the host env, so BASIC/OAUTH credentials reach the
 *  engine client (REST and the Falcon upgrade) on every host, not only where oca-js can
 *  read `process.env` itself. */
export const ENGINE_AUTH_ENV_KEYS = [
  "CAMUNDA_AUTH_STRATEGY",
  "CAMUNDA_BEARER_TOKEN",
  "CAMUNDA_BASIC_AUTH_USERNAME",
  "CAMUNDA_BASIC_AUTH_PASSWORD",
  "CAMUNDA_CLIENT_ID",
  "CAMUNDA_CLIENT_SECRET",
  "CAMUNDA_OAUTH_URL",
  "CAMUNDA_OAUTH_SCOPE",
  "CAMUNDA_TOKEN_AUDIENCE",
] as const;

export function engineAuthConfig(env: (key: string) => string | undefined): Record<string, string> {
  const config: Record<string, string> = {};
  for (const key of ENGINE_AUTH_ENV_KEYS) {
    const value = env(key);
    if (value !== undefined && value !== "") config[key] = value;
  }
  return config;
}

/** The SIGINT/SIGTERM callback: ignores signals while a stop is in flight, and re-arms when
 *  stop() rejects (e.g. a retryable `WorkerSettlementError`) so a later signal retries teardown. */
export function createShutdownSignalHandler(stop: () => Promise<void>): () => Promise<void> {
  let stopping = false;
  return () => {
    if (stopping) return Promise.resolve();
    stopping = true;
    // Neither Deno.addSignalListener nor process.on awaits the callback, so a
    // rejection from stop() would surface as an unhandled rejection during
    // shutdown. Swallow/log any rejection, and re-arm so the next signal retries.
    return Promise.resolve()
      .then(stop)
      .catch((err) => {
        stopping = false;
        try {
          console.error("error during shutdown:", err);
        } catch {
          /* ignore logging failures during teardown */
        }
      });
  };
}

export function installSignalHandlers(stop: () => Promise<void>): void {
  const handle = createShutdownSignalHandler(stop);
  const onSignal = () => {
    void handle();
  };
  const deno = denoGlobal();
  const proc = processGlobal();
  if (deno?.addSignalListener) {
    try {
      deno.addSignalListener("SIGINT", onSignal);
      deno.addSignalListener("SIGTERM", onSignal);
    } catch {
      /* signal listeners may be unavailable (e.g. Windows) */
    }
  } else if (proc?.on) {
    proc.on("SIGINT", onSignal);
    proc.on("SIGTERM", onSignal);
  }
}
