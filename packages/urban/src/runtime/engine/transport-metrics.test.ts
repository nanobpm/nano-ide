import assert from "node:assert/strict";
import { getEventListeners } from "node:events";
import { test } from "node:test";
import { measuringFetch, meterResponses } from "./transport-metrics.ts";
import type { HttpResponseMetrics } from "./transport-metrics.ts";

test("measuringFetch counts a chunked body (no Content-Length) without consuming the caller's response (#749)", async () => {
  const seen: HttpResponseMetrics[] = [];
  const f = measuringFetch(async () => new Response(new Blob(["héllo"]).stream()), (m) => seen.push(m));
  const { value, responseBytes } = await meterResponses(async () => (await f("http://x/a")).text());
  assert.equal(value, "héllo");
  assert.equal(responseBytes, 6);
  assert.deepEqual(seen, [{ method: "GET", url: "http://x/a", status: 200, bytes: 6 }]);
});

test("measuringFetch prefers the Content-Length wire size and never lets the hook fail the call (#749)", async () => {
  const f = measuringFetch(
    async () => new Response("ab", { status: 503, headers: { "content-length": "2" } }),
    () => {
      throw new Error("boom");
    },
  );
  const { value, responseBytes } = await meterResponses(async () => (await f(new URL("http://x/u"))).status);
  assert.equal(value, 503);
  assert.equal(responseBytes, 2);
});

test("meterResponses reports undefined when no measured response was seen (#749)", async () => {
  const out = await meterResponses(async () => 1);
  assert.deepEqual(out, { value: 1 });
});

test("measuringFetch keeps the bytes a chunked body delivered before it failed (#749)", async () => {
  const seen: HttpResponseMetrics[] = [];
  let sent = false;
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (!sent) {
        sent = true;
        controller.enqueue(new Uint8Array([1, 2, 3]));
      } else controller.error(new Error("disconnect"));
    },
  }, { highWaterMark: 0 }); // pull on demand, so the chunk is read before the stream errors
  const f = measuringFetch(async () => new Response(body), (m) => seen.push(m));
  const { value, responseBytes } = await meterResponses(async () => {
    const res = await f("http://x/p");
    return res.arrayBuffer().then(() => "ok", () => "failed");
  });
  assert.equal(value, "failed");
  assert.equal(responseBytes, 3);
  assert.equal(seen[0]?.bytes, 3);
});

test("measuringFetch swallows an async hook's rejection on both the declared and chunked paths (#749)", async () => {
  const unhandled: unknown[] = [];
  const onUnhandled = (e: unknown): void => {
    unhandled.push(e);
  };
  process.on("unhandledRejection", onUnhandled);
  try {
    const hook = async (): Promise<void> => {
      throw new Error("async boom");
    };
    const declared = measuringFetch(async () => new Response("ab", { headers: { "content-length": "2" } }), hook);
    const chunked = measuringFetch(async () => new Response(new Blob(["abc"]).stream()), hook);
    const a = await meterResponses(async () => (await declared("http://x/d")).text());
    const b = await meterResponses(async () => (await chunked("http://x/c")).text());
    assert.deepEqual([a.responseBytes, b.responseBytes], [2, 3]);
    await new Promise((r) => setImmediate(r));
    await new Promise((r) => setImmediate(r));
    assert.deepEqual(unhandled, []);
  } finally {
    process.off("unhandledRejection", onUnhandled);
  }
});

function stalledChunkedFetch(chunk: Uint8Array): (input: RequestInfo | URL, init?: RequestInit) => Promise<Response> {
  // A chunked body that delivers one chunk and then never closes.
  return async () =>
    new Response(
      new ReadableStream<Uint8Array>({
        start(c) {
          c.enqueue(chunk);
        },
      }),
    );
}

function withDeadline<T>(p: Promise<T>, ms = 2000): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error("meterResponses hung on a stalled chunked body")), ms);
  });
  return Promise.race([p, deadline]).finally(() => clearTimeout(timer));
}

test("meterResponses never waits on a stalled chunked body once the caller resolves (#749)", async () => {
  const f = measuringFetch(stalledChunkedFetch(new Uint8Array(5)));
  const ac = new AbortController();
  const out = await withDeadline(
    meterResponses(async () => {
      const res = await f("http://x/s", { signal: ac.signal });
      const reader = res.body?.getReader();
      await reader?.read();
      await new Promise((r) => setTimeout(r, 10));
      await reader?.cancel();
      ac.abort();
      return "done";
    }),
  );
  assert.equal(out.value, "done");
  assert.equal(out.responseBytes, 5);
});

test("meterResponses propagates the caller's rejection promptly on a stalled chunked body (#749)", async () => {
  const f = measuringFetch(stalledChunkedFetch(new Uint8Array(3)));
  await assert.rejects(
    withDeadline(
      meterResponses(async () => {
        await f("http://x/s");
        await new Promise((r) => setTimeout(r, 10));
        throw new Error("sdk timeout");
      }),
    ),
    /sdk timeout/,
  );
});

test("measuringFetch removes its abort listener once a chunked body is counted, so a shared signal does not accumulate listeners (#749)", async () => {
  const f = measuringFetch(async () => new Response(new Blob(["abc"]).stream()));
  const ac = new AbortController();
  for (let i = 0; i < 3; i++) {
    const { responseBytes } = await meterResponses(async () => (await f("http://x/a", { signal: ac.signal })).text());
    assert.equal(responseBytes, 3);
  }
  assert.equal(getEventListeners(ac.signal, "abort").length, 0);
});

test("an awaited cancel of a stalled chunked body settles without an abort signal (no tee deadlock) (#749)", async () => {
  const seen: HttpResponseMetrics[] = [];
  const f = measuringFetch(stalledChunkedFetch(new Uint8Array(4)), (m) => seen.push(m));
  const out = await withDeadline(
    meterResponses(async () => {
      const res = await f("http://x/s");
      const reader = res.body?.getReader();
      await reader?.read();
      await reader?.cancel();
      return "cancelled";
    }),
  );
  assert.equal(out.value, "cancelled");
  assert.equal(out.responseBytes, 4);
  assert.equal(seen[0]?.bytes, 4);
});

test("an awaited res.body.cancel() of an unread stalled chunked body settles (#749)", async () => {
  const f = measuringFetch(stalledChunkedFetch(new Uint8Array(2)));
  const out = await withDeadline(
    meterResponses(async () => {
      const res = await f("http://x/s");
      await res.body?.cancel();
      return "ok";
    }),
  );
  assert.equal(out.value, "ok");
});

test("a cancel racing an in-flight source read reports that chunk to the hook, matching the meter (#749)", async () => {
  let ctl: ReadableStreamDefaultController<Uint8Array> | undefined;
  const source = new ReadableStream<Uint8Array>({ start: (c) => { ctl = c; } });
  const seen: number[] = [];
  const f = measuringFetch(async () => new Response(source), (m) => seen.push(m.bytes));
  const out = await withDeadline(
    meterResponses(async () => {
      const res = await f("http://x/r");
      const reader = res.body?.getReader();
      const pending = reader?.read();
      await new Promise((r) => setTimeout(r, 5));
      ctl?.enqueue(new Uint8Array(3));
      await reader?.cancel();
      await pending?.catch(() => undefined);
      return "ok";
    }),
  );
  assert.equal(out.responseBytes, 3);
  assert.deepEqual(seen, [3]);
});

test("measuringFetch reports 0 bytes for bodyless HEAD/204/304 responses despite a Content-Length (#749)", async () => {
  const cases: Array<{ method: string; status: number }> = [
    { method: "HEAD", status: 200 },
    { method: "GET", status: 304 },
    { method: "GET", status: 204 },
  ];
  for (const c of cases) {
    const seen: HttpResponseMetrics[] = [];
    const f = measuringFetch(
      async () => new Response(null, { status: c.status, headers: { "content-length": "1234" } }),
      (m) => seen.push(m),
    );
    const { responseBytes } = await meterResponses(async () => (await f("http://x/h", { method: c.method })).status);
    assert.equal(responseBytes, 0, `${c.method} ${c.status}`);
    assert.equal(seen[0]?.bytes, 0, `${c.method} ${c.status}`);
  }
});
