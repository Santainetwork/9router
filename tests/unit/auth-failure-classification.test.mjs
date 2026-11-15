// Which upstream failures may mark a credential "unavailable".
//
// A persisted "unavailable" marker survives the model lock that produced it, and
// getProviderCredentials then skips the account forever — nothing can succeed to
// clear it. So only real credential faults may persist it; a missing model, a
// rejected request, a rate limit or an upstream 5xx must only lock that model.
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  checkFallbackError,
  persistsUnavailableMarker,
  skipsStaleUnavailable,
  isBogus401,
  modelLockMsForStatus,
  buildClearModelLocksUpdate,
  MODEL_NOT_FOUND_LOCK_MS,
} from "../../open-sse/services/accountFallback.js";

test("a 401 persists a marker only when the body names a credential fault", () => {
  assert.equal(persistsUnavailableMarker(401, '{"error":{"message":"Invalid API key."}}'), true);
  assert.equal(persistsUnavailableMarker(401, '{"error":"API key required for remote API access"}'), true);
  assert.equal(persistsUnavailableMarker(401, '{"error":{"code":"InvalidApiKey"}}'), true);
  // The upstream is authenticated and unauthenticated paths differ: a bare 401
  // with no auth wording must not be read as "the key is dead".
  assert.equal(persistsUnavailableMarker(401), false);
  assert.equal(persistsUnavailableMarker(401, '{"error":{"message":"nope"}}'), false);
});

test("a 401 from a bouncing upstream does not persist a marker", () => {
  // Real production bodies. oao answered the same envelope as 400/429/401; lucif
  // wore a 401 on a transient "try again in a moment" bounce.
  const oao = '{"error":{"message":"The request could not be processed. Please check the parameters and retry.","type":"server_error","code":"invalid_request","request_id":"x"}}';
  const lucif = '{"error":{"message":"Unable to complete the requested action right now. Please refresh or try again in a moment.","type":"action_unavailable","code":"LX-401"}}';
  assert.equal(persistsUnavailableMarker(401, oao), false);
  assert.equal(isBogus401(401, oao), true);
  assert.equal(persistsUnavailableMarker(401, lucif), false);
  assert.equal(isBogus401(401, lucif), true);
});

test("402/403 stay account-scoped without needing body corroboration", () => {
  for (const status of [402, 403]) {
    assert.equal(persistsUnavailableMarker(status), true, `status ${status}`);
    assert.equal(isBogus401(status, "anything"), false, `status ${status}`);
  }
});

test("model/request/upstream failures never persist an unavailable marker", () => {
  for (const status of [400, 404, 406, 429, 500, 502, 503, 504]) {
    assert.equal(persistsUnavailableMarker(status), false, `status ${status}`);
  }
});

test("stale markers from non-credential statuses do not keep an account skipped", () => {
  for (const code of [400, 404, 406, 429, 500, 502, 503, 504]) {
    assert.equal(skipsStaleUnavailable(code), false, `errorCode ${code}`);
  }
});

test("an unrecognised status cannot park an account forever", () => {
  // This guard used to skip any code it did not recognise, so a Cloudflare 530
  // HTML error page (found in production) locked an account permanently. The
  // skip is failure-open now: only billing/permission may hold it.
  for (const code of [530, 520, 522, 1020, 599, 418]) {
    assert.equal(skipsStaleUnavailable(code), false, `errorCode ${code}`);
  }
});

test("stale 401 markers are released, 402/403 markers keep the account skipped", () => {
  // A 401 marker cannot prove the key was at fault, so a row poisoned by an
  // older build (three were found in production) rejoins rotation and is
  // cleared by the next success. 402/403 are unambiguous billing/permission
  // faults and keep their marker.
  assert.equal(skipsStaleUnavailable(401), false);
  for (const code of [402, 403]) {
    assert.equal(skipsStaleUnavailable(code), true, `errorCode ${code}`);
  }
});

test("a marker with no errorCode does not keep the account skipped", () => {
  // Legacy rows written before errorCode was recorded carry no evidence at all.
  // Skipping them is what made the guard a trap: without a code there is no way
  // to tell a dead key from a Cloudflare 530, so the account rejoins rotation and
  // the next response reclassifies it. The 28-45s walk over dead connections is
  // still avoided by the model lock, which is checked before this guard.
  assert.equal(skipsStaleUnavailable(null), false);
  assert.equal(skipsStaleUnavailable(undefined), false);
});

test("404/406 lock the model for the long window, others keep their cooldown", () => {
  assert.equal(modelLockMsForStatus(404, 120000), MODEL_NOT_FOUND_LOCK_MS);
  assert.equal(modelLockMsForStatus(406, 5000), MODEL_NOT_FOUND_LOCK_MS);
  assert.equal(modelLockMsForStatus(429, 30000), 30000);
  assert.equal(modelLockMsForStatus(502, 30000), 30000);
});

test("clearing locks removes the keys instead of leaving nulls behind", () => {
  // The connection row is JSON.stringify'd on save, which drops undefined, so
  // this is what actually deletes a lock key. Leaving null kept 99 dead
  // "modelLock_*": null entries in production.
  const conn = {
    id: "x",
    testStatus: "unavailable",
    modelLock_a: new Date().toISOString(),
    modelLock_b: null,
  };
  const update = buildClearModelLocksUpdate(conn);
  assert.deepEqual(Object.keys(update).sort(), ["modelLock_a", "modelLock_b"]);
  assert.ok(Object.values(update).every((v) => v === undefined));
  const serialized = JSON.parse(JSON.stringify({ ...conn, ...update }));
  assert.equal("modelLock_a" in serialized, false);
  assert.equal("modelLock_b" in serialized, false);
  assert.equal(serialized.testStatus, "unavailable");
});

test("an uncorroborated 401 is request-scoped, not an account fault", () => {
  // The exact production regression: oao answered one envelope as 400/429/401.
  // On the 401 form the account was cooled, the model locked and — worse —
  // testStatus:"unavailable" persisted, which getProviderCredentials then skips
  // forever because a 401 marker outlives the lock.
  const body = '{"error":{"message":"The request could not be processed. Please check the parameters and retry.","type":"server_error","code":"invalid_request"}}';
  assert.deepEqual(checkFallbackError(401, body), {
    shouldFallback: false, cooldownMs: 0, requestScoped: true,
  });
  assert.equal(persistsUnavailableMarker(401, body), false);
  assert.equal(skipsStaleUnavailable(401), false);
});

test("a corroborated 401 still rotates away from the dead key", () => {
  const result = checkFallbackError(401, '{"type":"error","error":{"type":"authentication_error","message":"Invalid API key."}}');
  assert.equal(result.shouldFallback, true);
  assert.ok(result.cooldownMs > 0);
  assert.equal(persistsUnavailableMarker(401, '{"error":{"message":"Invalid API key."}}'), true);
});
