import { ERROR_RULES, BACKOFF_CONFIG, TRANSIENT_COOLDOWN_MS } from "../config/errorConfig.js";

/**
 * Calculate exponential backoff cooldown for rate limits (429)
 * Level 1: 1s, Level 2: 2s, Level 3: 4s... → max 4 min
 * @param {number} backoffLevel - Current backoff level
 * @returns {number} Cooldown in milliseconds
 */
export function getQuotaCooldown(backoffLevel = 0) {
  const level = Math.max(0, backoffLevel - 1);
  const cooldown = BACKOFF_CONFIG.base * Math.pow(2, level);
  return Math.min(cooldown, BACKOFF_CONFIG.max);
}

/**
 * Check if error should trigger account fallback (switch to next account)
 * Config-driven: matches ERROR_RULES top-to-bottom (text rules first, then status)
 * @param {number} status - HTTP status code
 * @param {string} errorText - Error message text
 * @param {number} backoffLevel - Current backoff level for exponential backoff
 * @returns {{ shouldFallback: boolean, cooldownMs: number, newBackoffLevel?: number, requestScoped?: boolean }}
 *
 * `shouldFallback` answers "is the CREDENTIAL at fault?" (account rotation).
 * `requestScoped` answers "is the REQUEST itself what this member rejected?"
 * (combo rotation). They are different questions: a context overflow or a
 * validation 400 means the credential is healthy but this member cannot serve
 * this request, so combo rotation must still try the next member.
 */
export function checkFallbackError(status, errorText, backoffLevel = 0, provider = null) {
  const lowerError = errorText
    ? (typeof errorText === "string" ? errorText : JSON.stringify(errorText)).toLowerCase()
    : "";

  // An uncorroborated 401 is checked before the rules: ERROR_RULES carries a bare
  // `{status: 401}` entry, and letting it win is what poisoned production
  // accounts. Upstreams reuse 401 for rejected requests and transient bounces;
  // only a 401 whose body names a credential fault is account-scoped.
  if (isBogus401(status, errorText)) {
    return { shouldFallback: false, cooldownMs: 0, requestScoped: true };
  }

  for (const rule of ERROR_RULES) {
    if (rule.provider && rule.provider !== provider) continue;
    // Text-based rule: match substring in error message
    if (rule.text && lowerError && lowerError.includes(rule.text)) {
      if (rule.backoff) {
        const newLevel = Math.min(backoffLevel + 1, BACKOFF_CONFIG.maxLevel);
        return { shouldFallback: true, cooldownMs: getQuotaCooldown(newLevel), newBackoffLevel: newLevel };
      }
      return {
        shouldFallback: true,
        cooldownMs: rule.cooldownMs,
        modelScoped: Boolean(rule.modelScoped),
      };
    }

    // Status-based rule: match HTTP status code
    if (rule.status && rule.status === status) {
      if (rule.backoff) {
        const newLevel = Math.min(backoffLevel + 1, BACKOFF_CONFIG.maxLevel);
        return { shouldFallback: true, cooldownMs: getQuotaCooldown(newLevel), newBackoffLevel: newLevel };
      }
      return { shouldFallback: true, cooldownMs: rule.cooldownMs };
    }
  }

  // Request-scoped client errors that matched no rule above: a 400 caused by the
  // request itself (context overflow, malformed body, unsupported parameter) says
  // nothing about the credential, so cooling the account down only removes a
  // healthy connection from rotation. With a single connection it is worse: every
  // later request in the window fails with a copy of this very error
  // ("all 1 accounts locked for <model> | lastError=[400]: ..."), which hides the
  // real cause from the caller and makes unrelated sessions look like they hit the
  // same limit. Hand the upstream error back for this request instead.
  // Account-scoped statuses keep their rules above (402/403/404/429), and the
  // text rules still win for rate-limit / quota / capacity wording. The
  // uncorroborated 401 was already handled before the loop.
  if (status >= 400 && status < 500 && status !== 401 && status !== 402 && status !== 403 && status !== 429) {
    return { shouldFallback: false, cooldownMs: 0, requestScoped: true };
  }

  // Default: transient cooldown for any unmatched error
  return { shouldFallback: true, cooldownMs: TRANSIENT_COOLDOWN_MS };
}

/**
 * Check if account is currently unavailable (cooldown not expired)
 */
export function isAccountUnavailable(unavailableUntil) {
  if (!unavailableUntil) return false;
  return new Date(unavailableUntil).getTime() > Date.now();
}

/**
 * Calculate unavailable until timestamp
 */
export function getUnavailableUntil(cooldownMs) {
  return new Date(Date.now() + cooldownMs).toISOString();
}

/**
 * Get the earliest rateLimitedUntil from a list of accounts
 * @param {Array} accounts - Array of account objects with rateLimitedUntil
 * @returns {string|null} Earliest rateLimitedUntil ISO string, or null
 */
export function getEarliestRateLimitedUntil(accounts) {
  let earliest = null;
  const now = Date.now();
  for (const acc of accounts) {
    if (!acc.rateLimitedUntil) continue;
    const until = new Date(acc.rateLimitedUntil).getTime();
    if (until <= now) continue;
    if (!earliest || until < earliest) earliest = until;
  }
  if (!earliest) return null;
  return new Date(earliest).toISOString();
}

/**
 * Format rateLimitedUntil to human-readable "reset after Xm Ys"
 * @param {string} rateLimitedUntil - ISO timestamp
 * @returns {string} e.g. "reset after 2m 30s"
 */
export function formatRetryAfter(rateLimitedUntil) {
  if (!rateLimitedUntil) return "";
  const diffMs = new Date(rateLimitedUntil).getTime() - Date.now();
  if (diffMs <= 0) return "reset after 0s";
  const totalSec = Math.ceil(diffMs / 1000);
  const h = Math.floor(totalSec / 3600);
  const m = Math.floor((totalSec % 3600) / 60);
  const s = totalSec % 60;
  const parts = [];
  if (h > 0) parts.push(`${h}h`);
  if (m > 0) parts.push(`${m}m`);
  if (s > 0 || parts.length === 0) parts.push(`${s}s`);
  return `reset after ${parts.join(" ")}`;
}

/** Prefix for model lock flat fields on connection record */
export const MODEL_LOCK_PREFIX = "modelLock_";

/** Special key used when no model is known (account-level lock) */
export const MODEL_LOCK_ALL = `${MODEL_LOCK_PREFIX}__all`;

/** Build the flat field key for a model lock */
export function getModelLockKey(model) {
  return model ? `${MODEL_LOCK_PREFIX}${model}` : MODEL_LOCK_ALL;
}

/**
 * Check if a model lock on a connection is still active.
 * Reads flat field `modelLock_${model}` (or `modelLock___all` when model=null).
 */
export function isModelLockActive(connection, model) {
  const key = getModelLockKey(model);
  const expiry = connection[key] || connection[MODEL_LOCK_ALL];
  if (!expiry) return false;
  return new Date(expiry).getTime() > Date.now();
}

/**
 * Get earliest active model lock expiry across all modelLock_* fields.
 * Used for UI cooldown display.
 */
export function getEarliestModelLockUntil(connection) {
  if (!connection) return null;
  let earliest = null;
  const now = Date.now();
  for (const [key, val] of Object.entries(connection)) {
    if (!key.startsWith(MODEL_LOCK_PREFIX) || !val) continue;
    const t = new Date(val).getTime();
    if (t <= now) continue;
    if (!earliest || t < earliest) earliest = t;
  }
  return earliest ? new Date(earliest).toISOString() : null;
}

/**
 * Build update object to set a model lock on a connection.
 */
export function buildModelLockUpdate(model, cooldownMs) {
  const key = getModelLockKey(model);
  return { [key]: new Date(Date.now() + cooldownMs).toISOString() };
}

// Which failures may leave a persistent "this credential is broken" marker.
// Only real credential faults (bad/forbidden/expired auth, exhausted billing).
// Everything else — a rejected request, a missing model, a rate limit, an
// upstream 5xx — says nothing about the credential and must never disabled it.
export const CREDENTIAL_ERROR_CODES = new Set([401, 402, 403]);

// Statuses that are never credential evidence. They get a model lock instead,
// and a stale unavailable marker carrying one of these must not keep the account
// out of rotation.
export const NON_CREDENTIAL_ERROR_CODES = new Set([400, 404, 406, 429, 500, 502, 503, 504]);

/**
 * Bodies that name a credential fault explicitly. A 401/403 carrying one of
 * these is evidence the key is bad; a 401 carrying none is not.
 *
 * Upstreams are not disciplined about the 401 status code. Observed in
 * production: one provider answered the same `code:"invalid_request"` envelope
 * as 400, 429 AND 401 depending on mood, and another returned
 * `code:"LX-401" type:"action_unavailable"` ("Please refresh or try again in a
 * moment") — a transient bounce wearing a 401. Treating every 401 as a dead key
 * wrote a permanent `testStatus:"unavailable"` marker nothing could clear,
 * because the model lock expires and getProviderCredentials then skips the
 * account forever.
 */
const AUTH_FAILURE_PATTERNS = [
  "invalid api key", "invalid_api_key", "invalidapikey", "incorrect api key",
  "authentication_error", "authentication failed", "authentication failed:",
  "unauthorized", "permission_error", "api key required", "apikey required",
  "api key not valid", "apikey not valid", "no api key", "missing api key",
  "invalid token", "invalid access token", "invalid bearer", "token expired",
  "expired token", "access token expired", "revoked", "deactivated",
  "credential", "invalid credentials", "not authenticated", "unauthenticated",
  "sign in", "re-authorize", "reauthorize",
  "insufficient credit", "insufficient balance", "insufficient quota",
  "quota exceeded", "billing", "payment required", "credit balance is too low",
];

/** True when the error text actually names an auth/billing fault. */
export function reportsAuthFailure(errorText) {
  if (errorText == null) return false;
  const text = (typeof errorText === "string" ? errorText : JSON.stringify(errorText)).toLowerCase();
  return AUTH_FAILURE_PATTERNS.some((pattern) => text.includes(pattern));
}

/**
 * True when this failure may persist testStatus:"unavailable" on the connection.
 *
 * - 402/403 are account-scoped by nature (billing, permission) and persist.
 * - 401 needs corroboration. Authenticated providers state it plainly
 *   ("Invalid API key", "authentication_error"); an unauthenticated gateway or a
 *   bouncing upstream returns a generic 401 that says nothing about the key, so
 *   it is handled as request-scoped: no marker, no lock, account stays in
 *   rotation.
 *
 * @param {number} status
 * @param {string|object|null} errorText
 */
export function persistsUnavailableMarker(status, errorText = null) {
  const code = Number(status);
  if (code === 402 || code === 403) return true;
  if (code === 401) return reportsAuthFailure(errorText);
  return CREDENTIAL_ERROR_CODES.has(code);
}

/**
 * True when a 401 carries no evidence of a credential fault, i.e. the upstream
 * used the 401 status for something that is not about the key (a rejected
 * request, a transient bounce, an unauthenticated gateway path).
 *
 * Such a failure must not lock the model nor evict the account: the request is
 * what the member refused, which is exactly the request-scoped contract combos
 * already rely on. It also must not be handed to the caller as a 401, because
 * clients react to a 401 by discarding their own credentials.
 */
export function isBogus401(status, errorText) {
  return Number(status) === 401 && !reportsAuthFailure(errorText);
}

/**
 * True when a stale marker with this errorCode should keep the account skipped.
 *
 * Only 402/403 qualify: billing and permission are account-scoped and cannot be
 * disproved by trying. Everything else is released rather than skipped, because
 * a skip is permanent — the marker outlives any model lock, and nothing can
 * succeed to clear it.
 *
 * This is deliberately a failure-OPEN test ("only these two may skip") instead of
 * a list of known-bad codes. The previous failure-CLOSED form skipped any code it
 * did not recognise, so one Cloudflare 530 HTML error page parked an account
 * forever, as did every other status nobody had thought to enumerate. An unknown
 * code now costs at most one upstream round trip before being reclassified.
 */
export function skipsStaleUnavailable(errorCode) {
  const code = Number(errorCode);
  return code === 402 || code === 403;
}

// A model that does not exist for a provider keeps not existing for a while, so
// retrying it every couple of minutes only produces upstream 404s. Hold the miss
// on that model for a long window, per connection: the credential is untouched
// and every other model on the account keeps working.
const MODEL_NOT_FOUND_CODES = new Set([404, 406]);
export const MODEL_NOT_FOUND_LOCK_MS = 6 * 60 * 60 * 1000;

/**
 * Lock duration for a failure that carries no credential evidence. Model
 * not-found/unsupported holds far longer than a transient limit; everything else
 * keeps the cooldown it was given.
 */
export function modelLockMsForStatus(status, cooldownMs) {
  return MODEL_NOT_FOUND_CODES.has(Number(status))
    ? Math.max(cooldownMs || 0, MODEL_NOT_FOUND_LOCK_MS)
    : cooldownMs;
}

/**
 * Build update object to clear all model locks on a connection.
 *
 * Values are `undefined`, not `null`: the connection row is serialized with
 * JSON.stringify, which drops undefined properties, so the lock key disappears
 * instead of lingering as `"modelLock_x": null`. Clearing used to leave null
 * keys behind — 99 of 152 lock keys in production were dead nulls.
 */
export function buildClearModelLocksUpdate(connection) {
  const cleared = {};
  for (const key of Object.keys(connection)) {
    if (key.startsWith(MODEL_LOCK_PREFIX)) cleared[key] = undefined;
  }
  return cleared;
}

/**
 * Filter available accounts (not in cooldown)
 */
export function filterAvailableAccounts(accounts, excludeId = null) {
  const now = Date.now();
  return accounts.filter(acc => {
    if (excludeId && acc.id === excludeId) return false;
    if (acc.rateLimitedUntil) {
      const until = new Date(acc.rateLimitedUntil).getTime();
      if (until > now) return false;
    }
    return true;
  });
}

/**
 * Reset account state when request succeeds
 * Clears cooldown and resets backoff level to 0
 * @param {object} account - Account object
 * @returns {object} Updated account with reset state
 */
export function resetAccountState(account) {
  if (!account) return account;
  return {
    ...account,
    rateLimitedUntil: null,
    backoffLevel: 0,
    lastError: null,
    status: "active"
  };
}

/**
 * Apply error state to account
 * @param {object} account - Account object
 * @param {number} status - HTTP status code
 * @param {string} errorText - Error message
 * @returns {object} Updated account with error state
 */
export function applyErrorState(account, status, errorText) {
  if (!account) return account;

  const backoffLevel = account.backoffLevel || 0;
  const { cooldownMs, newBackoffLevel } = checkFallbackError(status, errorText, backoffLevel);

  return {
    ...account,
    rateLimitedUntil: cooldownMs > 0 ? getUnavailableUntil(cooldownMs) : null,
    backoffLevel: newBackoffLevel ?? backoffLevel,
    lastError: { status, message: errorText, timestamp: new Date().toISOString() },
    status: "error"
  };
}
