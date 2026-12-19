import assert from "node:assert/strict";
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
