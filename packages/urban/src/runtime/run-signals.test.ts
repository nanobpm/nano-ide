import { test } from "node:test";
import assert from "node:assert/strict";
import { createShutdownSignalHandler } from "./run.ts";

test("a signal after a failed stop() retries teardown instead of being ignored (issue #449)", async () => {
  let calls = 0;
  const origError = console.error;
  console.error = () => {};
  try {
    const onSignal = createShutdownSignalHandler(async () => {
      calls++;
      if (calls === 1) throw new Error("settlement timed out");
    });
    await onSignal();
    assert.equal(calls, 1);
    await onSignal();
    assert.equal(calls, 2, "the second signal re-attempts the stop");
  } finally {
    console.error = origError;
  }
});

test("a signal while a stop is in flight is ignored, and a successful stop stays latched", async () => {
  let calls = 0;
  let release: () => void = () => {};
  const gate = new Promise<void>((r) => {
    release = r;
  });
  const onSignal = createShutdownSignalHandler(async () => {
    calls++;
    await gate;
  });
  const first = onSignal();
  await onSignal();
  assert.equal(calls, 1);
  release();
  await first;
  await onSignal();
  assert.equal(calls, 1);
});
