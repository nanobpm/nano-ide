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
}

const meterStore = new AsyncLocalStorage<Meter>();

/** Run `fn`, attributing every response the measuring fetch observes inside it. `responseBytes` is
 *  `undefined` when no measured response was seen (e.g. an injected client without the wrapper).
 *  Never waits on a response body: chunked bytes are counted as the caller reads them. */
export async function meterResponses<T>(fn: () => Promise<T>): Promise<{ value: T; responseBytes?: number }> {
  const meter: Meter = { bytes: 0, responses: 0 };
  const value = await meterStore.run(meter, fn);
  return meter.responses > 0 ? { value, responseBytes: meter.bytes } : { value };
}

/** Statuses that never carry a response body (RFC 9110 §6.4.1). */
const NULL_BODY_STATUSES: ReadonlySet<number> = new Set([101, 103, 204, 205, 304]);

function declaredLength(res: Response): number | undefined {
  const raw = res.headers.get("content-length");
  if (raw === null || raw.trim() === "") return undefined;
  const n = Number(raw);
  return Number.isSafeInteger(n) && n >= 0 ? n : undefined;
}

/** Wrap `body` in a pass-through stream that counts each chunk as the caller reads it. There is no
 *  second (tee) branch: the caller's cancel goes straight to the source and settles as the source's
 *  does, and no counting reader outlives the caller. `onEnd` fires once with the bytes read, on
 *  close, error or cancel — bytes already delivered are never discarded (they crossed the wire). */
function countingBody(
  body: ReadableStream<Uint8Array>,
  onChunk: (n: number) => void,
  onEnd: (total: number) => void,
): ReadableStream<Uint8Array> {
  const reader = body.getReader();
  let total = 0;
  let ended = false;
  // The source read currently in flight (read + count), so a cancel that races it can wait for that
  // chunk to be counted before reporting — the hook then never under-reports what the meter saw.
  let inflight: Promise<ReadableStreamReadResult<Uint8Array>> | undefined;
  const end = (): void => {
    if (ended) return;
    ended = true;
    onEnd(total);
  };
  return new ReadableStream<Uint8Array>(
    {
      async pull(controller) {
        let chunk: ReadableStreamReadResult<Uint8Array>;
        const read = reader.read().then((r) => {
          if (!r.done) {
            total += r.value.byteLength;
            onChunk(r.value.byteLength);
          }
          return r;
        });
        inflight = read;
        try {
          chunk = await read;
        } catch (err) {
          end();
          controller.error(err);
          return;
        }
        if (chunk.done) {
          end();
          controller.close();
          return;
        }
        controller.enqueue(chunk.value);
      },
      async cancel(reason) {
        try {
          await reader.cancel(reason);
        } finally {
          // Count a chunk whose read fulfilled concurrently with this cancel before reporting.
          await inflight?.catch(() => undefined);
          end();
        }
      },
    },
    { highWaterMark: 0 },
  );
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
 *  ambient {@link meterResponses} meter (when one is open). A chunked response is handed back with a
 *  counting pass-through body; otherwise the response is untouched. */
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
    // A bodyless response (HEAD, 204/205/304) transfers nothing, even when its Content-Length
    // describes the representation that would have been sent — check it before the header.
    if (res.body === null || method === "HEAD" || NULL_BODY_STATUSES.has(res.status)) {
      if (meter !== undefined) meter.responses += 1;
      report(0);
      return res;
    }
    const declared = declaredLength(res);
    if (declared !== undefined) {
      if (meter !== undefined) {
        meter.bytes += declared;
        meter.responses += 1;
      }
      report(declared);
      return res;
    }
    // No Content-Length (chunked): hand back a counting pass-through of the body. Bytes land in the
    // meter as the SDK reads them; cancellation and aborts propagate straight to the source.
    if (meter !== undefined) meter.responses += 1;
    const counted = countingBody(
      res.body,
      (n) => {
        if (meter !== undefined) meter.bytes += n;
      },
      report,
    );
    const wrapped = new Response(counted, { status: res.status, statusText: res.statusText, headers: res.headers });
    // `url`/`redirected`/`type` are not constructor options; mirror them so the response is otherwise untouched.
    Object.defineProperties(wrapped, {
      url: { value: res.url },
      redirected: { value: res.redirected },
      type: { value: res.type },
    });
    return wrapped;
  };
}
