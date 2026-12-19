// Transport-level response metrics for the oca-js engine client (#749).
//
// The SDK maps the raw HTTP body away, so a caller that wants to bound or account for gateway
// traffic cannot see it from the mapped result. `measuringFetch` wraps the `fetch` the oca-js
// client is built with: every response is reported to an optional per-request hook, and also
// added to the ambient meter opened by `meterResponses`, so an adapter method can attribute the
// exact bytes of every HTTP response (including SDK-internal retries) to the call that caused
// them — e.g. `SearchPage.responseBytes`.

import { AsyncLocalStorage } from "node:async_hooks";

/** One HTTP response observed by the engine client's transport. */
export interface HttpResponseMetrics {
  /** Request method, upper-cased (`GET`, `POST`, …). */
  readonly method: string;
  /** Request URL. */
  readonly url: string;
  /** HTTP status code. */
  readonly status: number;
  /** Size of the response body: the wire size from `Content-Length` when the server sent one
   *  (the compressed size when the response is encoded), otherwise the number of body bytes read. */
  readonly bytes: number;
}

/** Per-request transport metrics hook. Called once per HTTP response and never awaited. A synchronous
 *  throw and an async rejection are both swallowed, so metrics can never fail an engine call nor
 *  surface as an unhandled rejection (an `async` hook is assignable to this `void` type). */
export type HttpResponseHook = (metrics: HttpResponseMetrics) => void;

type FetchFn = (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;

interface Meter {
  bytes: number;
  responses: number;
  pending: Promise<void>[];
}

const meterStore = new AsyncLocalStorage<Meter>();

/** Run `fn`, attributing every response the measuring fetch observes inside it. `responseBytes` is
 *  `undefined` when no measured response was seen (e.g. an injected client without the wrapper). */
export async function meterResponses<T>(fn: () => Promise<T>): Promise<{ value: T; responseBytes?: number }> {
  const meter: Meter = { bytes: 0, responses: 0, pending: [] };
  const value = await meterStore.run(meter, fn);
  await Promise.all(meter.pending);
  return meter.responses > 0 ? { value, responseBytes: meter.bytes } : { value };
}

function declaredLength(res: Response): number | undefined {
  const raw = res.headers.get("content-length");
  if (raw === null || raw.trim() === "") return undefined;
  const n = Number(raw);
  return Number.isSafeInteger(n) && n >= 0 ? n : undefined;
}

/** Count the body's bytes. Resolves with the total read — also when the stream fails part-way, so
 *  bytes already delivered before a disconnect are never discarded (they crossed the wire). */
async function countBody(res: Response): Promise<number> {
  if (res.body === null) return 0;
  let total = 0;
  try {
    const reader = res.body.getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return total;
      total += value.byteLength;
    }
  } catch {
    return total;
  }
}

function isThenable(v: unknown): v is PromiseLike<unknown> {
  return (typeof v === "object" || typeof v === "function") && v !== null && "then" in v && typeof v.then === "function";
}

function methodOf(input: RequestInfo | URL, init?: RequestInit): string {
  const m = init?.method ?? (input instanceof Request ? input.method : "GET");
  return m.toUpperCase();
}

function urlOf(input: RequestInfo | URL): string {
  if (typeof input === "string") return input;
  if (input instanceof URL) return input.href;
  return input.url;
}

/** Wrap `base` so every response is measured: reported to `onResponse` (when given) and added to the
 *  ambient {@link meterResponses} meter (when one is open). The response handed back is untouched. */
export function measuringFetch(base: FetchFn, onResponse?: HttpResponseHook): FetchFn {
  return async (input, init) => {
    const res = await base(input, init);
    const meter = meterStore.getStore();
    if (meter === undefined && onResponse === undefined) return res;
    const method = methodOf(input, init);
    const url = urlOf(input);
    const record = (bytes: number): void => {
      if (meter !== undefined) {
        meter.bytes += bytes;
        meter.responses += 1;
      }
      if (onResponse !== undefined) {
        try {
          const out: unknown = onResponse({ method, url, status: res.status, bytes });
          // An async hook's rejection would otherwise escape as an unhandled rejection.
          if (isThenable(out)) out.then(undefined, () => {});
        } catch {
          // A metrics hook must never fail an engine call.
        }
      }
    };
    const declared = declaredLength(res);
    if (declared !== undefined) {
      record(declared);
      return res;
    }
    // No Content-Length (chunked): count a tee of the body as the SDK consumes the original.
    const counting = countBody(res.clone()).then(record);
    meter?.pending.push(counting);
    return res;
  };
}
