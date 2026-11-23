// Proves the connect deadline only guards the connect phase, not the whole request.
// A slow response BODY (the case that killed real 60s decision-model calls) must not abort.
import { test } from "node:test";
import assert from "node:assert/strict";
import { connectDeadlineSignal, FETCH_CONNECT_TIMEOUT_MS } from "../../open-sse/config/runtimeConfig.js";

test("connectDeadlineSignal clears the timer once headers arrive", async () => {
  const { signal, clear } = connectDeadlineSignal(20);
  const t0 = Date.now();
  // Headers arrive fast, body then outlives the 20ms deadline: must NOT abort.
  setTimeout(clear, 5);
  await new Promise((r) => setTimeout(r, 60));
  assert.equal(signal.aborted, false, "signal must stay un-aborted after clear()");
  assert.ok(Date.now() - t0 >= 60, "waited out the would-be deadline");
});

test("connectDeadlineSignal still aborts a host that never returns headers", async () => {
  const { signal } = connectDeadlineSignal(15);
  await new Promise((r) => setTimeout(r, 40));
  assert.equal(signal.aborted, true, "signal must abort when headers never arrive");
});

test("default deadline is configurable via FETCH_CONNECT_TIMEOUT_MS", () => {
  assert.equal(typeof FETCH_CONNECT_TIMEOUT_MS, "number");
  assert.ok(FETCH_CONNECT_TIMEOUT_MS > 0);
});
