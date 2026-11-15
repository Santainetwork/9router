// A connection marked testStatus:"unavailable" keeps that marker after its
// cooldown expires, and auth.js only filters on model locks. Left unfiltered,
// every request walks all of them: observed 48 qoder accounts in that state
// adding 28-45s per request. Billing/permission markers (402/403) must therefore
// hold the account out of rotation while they are stale (no active lock), and a
// live lock must never be double-skipped.
//
// Everything else is released on expiry. The guard asks "is this one of the two
// account-scoped statuses?" rather than "is this a status I know to be
// non-credential?": the second form parked any unrecognised code forever, so a
// Cloudflare 530 HTML error page, a 401 bounced by an upstream and a marker with
// no errorCode at all all became permanently dead accounts.
import { test } from "node:test";
import assert from "node:assert/strict";
import { getEarliestModelLockUntil, skipsStaleUnavailable } from "../../open-sse/services/accountFallback.js";

const futureIso = () => new Date(Date.now() + 60_000).toISOString();
const pastIso = () => new Date(Date.now() - 60_000).toISOString();

// Mirrors the guard in auth.js availability filtering.
const isSkippable = (c) =>
  c.testStatus === "unavailable" &&
  skipsStaleUnavailable(c.errorCode) &&
  !getEarliestModelLockUntil(c);

test("stale marker with no errorCode is released, not skipped", () => {
  // No code means no evidence: a row written before errorCode was recorded could
  // just as easily be a Cloudflare 530 as a dead key. It rejoins rotation and the
  // next response reclassifies it.
  assert.equal(isSkippable({ testStatus: "unavailable", lastErrorAt: pastIso() }), false);
});

test("stale 429 rate limit is NOT permanently skipped once lock expires", () => {
  assert.equal(isSkippable({ testStatus: "unavailable", errorCode: 429, lastErrorAt: pastIso() }), false);
});

test("stale 404 model-missing marker does NOT disable the credential", () => {
  assert.equal(isSkippable({ testStatus: "unavailable", errorCode: 404, lastErrorAt: pastIso() }), false);
});

test("stale transient 5xx marker does NOT disable the credential", () => {
  for (const code of [500, 502, 503, 504]) {
    assert.equal(isSkippable({ testStatus: "unavailable", errorCode: code, lastErrorAt: pastIso() }), false);
  }
});

test("stale 400 request-rejected marker does NOT disable the credential", () => {
  assert.equal(isSkippable({ testStatus: "unavailable", errorCode: 400, lastErrorAt: pastIso() }), false);
  assert.equal(isSkippable({ testStatus: "unavailable", errorCode: 406, lastErrorAt: pastIso() }), false);
});

test("stale 402/403 marker holds the account out of rotation", () => {
  // Billing and permission cannot be disproved by trying, and the 48-qoder-account
  // walk this guard exists for was a 403 case.
  assert.equal(isSkippable({ testStatus: "unavailable", errorCode: 403, lastErrorAt: pastIso() }), true);
  assert.equal(isSkippable({ testStatus: "unavailable", errorCode: 402, lastErrorAt: pastIso() }), true);
});

test("unavailable account with an expired lock and a 403 marker is still skipped", () => {
  assert.equal(isSkippable({ testStatus: "unavailable", errorCode: 403, modelLock_gpt: pastIso() }), true);
});

test("unavailable account with an expired lock but no account-scoped marker is released", () => {
  assert.equal(isSkippable({ testStatus: "unavailable", modelLock_gpt: pastIso() }), false);
});

test("unavailable account with a live lock is handled by the lock filter, not skipped twice", () => {
  // getEarliestModelLockUntil returns a value, so the new guard does not fire;
  // isModelLockActive() upstream (tested elsewhere) is what excludes it.
  assert.equal(isSkippable({ testStatus: "unavailable", modelLock_gpt: futureIso() }), false);
});

test("healthy account is never skipped", () => {
  assert.equal(isSkippable({ testStatus: "active" }), false);
  assert.equal(isSkippable({}), false);
});

test("getEarliestModelLockUntil ignores non-lock keys and empty values", () => {
  assert.equal(getEarliestModelLockUntil({ testStatus: "unavailable", name: "x", modelLock_a: null }), null);
  assert.equal(getEarliestModelLockUntil(null), null);
});
