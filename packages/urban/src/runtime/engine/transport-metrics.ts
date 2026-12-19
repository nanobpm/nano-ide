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
  /** Cancels the body tees still being counted; called once the metered call settles. */
  cancels: (() => void)[];
  /** The body tee counts still in flight. */
  pending: Promise<unknown>[];
}

const meterStore = new AsyncLocalStorage<Meter>();

/** Run `fn`, attributing every response the measuring fetch observes inside it. `responseBytes` is
 *  `undefined` when no measured response was seen (e.g. an injected client without the wrapper). */
export async function meterResponses<T>(fn: () => Promise<T>): Promise<{ value: T; responseBytes?: number }> {
  const meter: Meter = { bytes: 0, responses: 0, cancels: [], pending: [] };
  try {
    const value = await meterStore.run(meter, fn);
    await settleTees(meter);
    return meter.responses > 0 ? { value, responseBytes: meter.bytes } : { value };
  } finally {
    // Never let a body tee outlive the call: a chunked stream the caller stopped reading (abort,
    // timeout, cancelled body) may never close. Keep the bytes counted so far and cancel the tees.
    for (const cancel of meter.cancels.splice(0)) cancel();
  }
}

/** Let the tees drain what is already buffered, bounded to one macrotask turn — never unboundedly.
 *  A body the caller read to the end has every chunk (and the close) already queued on its tee,
 *  and draining a queue takes only microtasks, so its count is complete; a stalled stream is not
 *  waited on. */
async function settleTees(meter: Meter): Promise<void> {
  if (meter.pending.length === 0) return;
  let timer: NodeJS.Immediate | undefined;
  const turn = new Promise<void>((resolve) => {
    timer = setImmediate(resolve);
  });
  await Promise.race([Promise.all(meter.pending), turn]);
  clearImmediate(timer);
}

function declaredLength(res: Response): number | undefined {
  const raw = res.headers.get("content-length");
  if (raw === null || raw.trim() === "") return undefined;
  const n = Number(raw);
  return Number.isSafeInteger(n) && n >= 0 ? n : undefined;
}

/** Count the body's bytes, reporting each chunk to `onChunk` as it arrives. Resolves with the total
 *  read — also when the stream fails part-way or is cancelled via `register`'s canceller, so bytes
 *  already delivered are never discarded (they crossed the wire). */
async function countBody(
  res: Response,
  onChunk: (n: number) => void,
  register: (cancel: () => void) => void,
): Promise<number> {
  if (res.body === null) return 0;
  let total = 0;
  try {
    const reader = res.body.getReader();
    register(() => {
      reader.cancel().then(undefined, () => {});
    });
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return total;
      total += value.byteLength;
      onChunk(value.byteLength);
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
    const report = (bytes: number): void => {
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
      if (meter !== undefined) {
        meter.bytes += declared;
        meter.responses += 1;
      }
      report(declared);
      return res;
    }
    // No Content-Length (chunked): count a tee of the body as the SDK consumes the original. Bytes
    // land in the meter as they arrive; the tee is cancelled when the metered call settles or the
    // request aborts, so it never outlives (or blocks) the caller.
    if (meter !== undefined) meter.responses += 1;
    const signal = init?.signal ?? (input instanceof Request ? input.signal : undefined);
    let onAbort: (() => void) | undefined;
    const counting = countBody(
      res.clone(),
      (n) => {
        if (meter !== undefined) meter.bytes += n;
      },
      (cancel) => {
        meter?.cancels.push(cancel);
        if (signal) {
          if (signal.aborted) cancel();
          else {
            onAbort = cancel;
            signal.addEventListener("abort", cancel, { once: true });
          }
        }
      },
    ).then((bytes) => {
      // A long-lived signal shared across requests must not accumulate one listener (and a
      // retained reader) per completed response.
      if (signal && onAbort) signal.removeEventListener("abort", onAbort);
      report(bytes);
    });
    meter?.pending.push(counting);
    return res;
  };
}
