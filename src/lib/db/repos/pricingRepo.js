import { getAdapter } from "../driver.js";
import { parseJson, stringifyJson } from "../helpers/jsonCol.js";
import { makeKv } from "../helpers/kvStore.js";
import { createVersionedCache } from "../../redis/cacheVersion.js";
import { bumpDbVersion } from "../dbVersion.js";

const pricingKv = makeKv("pricing");
const CACHE_TTL_MS = 5000;

const cache = createVersionedCache({ load: loadMergedPricing, ttlMs: CACHE_TTL_MS });

async function getUserPricing() {
  return await pricingKv.getAll();
}

async function loadMergedPricing() {
  const userPricing = await getUserPricing();
  const { PROVIDER_PRICING } = await import("open-sse/providers/pricing.js");
  const merged = {};

  for (const [provider, models] of Object.entries(PROVIDER_PRICING)) {
    merged[provider] = { ...models };
    if (userPricing[provider]) {
      for (const [model, pricing] of Object.entries(userPricing[provider])) {
        merged[provider][model] = merged[provider][model]
          ? { ...merged[provider][model], ...pricing }
          : pricing;
      }
    }
  }

  for (const [provider, models] of Object.entries(userPricing)) {
    if (!merged[provider]) {
      merged[provider] = { ...models };
    } else {
      for (const [model, pricing] of Object.entries(models)) {
        if (!merged[provider][model]) merged[provider][model] = pricing;
      }
    }
  }

  return merged;
}

export async function getPricing() {
  const db = await getAdapter();
  return await cache.get(db);
}

export async function getPricingForModel(provider, model) {
  if (!model) return null;
  const userPricing = await getUserPricing();
  if (provider && userPricing[provider]?.[model]) return userPricing[provider][model];
  const { getPricingForModel: resolveConst, PROVIDER_PRICING, isFreeModel } = await import("open-sse/providers/pricing.js");
  // A hand-written gateway price and a free namespace stay authoritative; next
  // comes the list price synced daily from models.dev, so a price change upstream
  // needs no code change; the static tables remain the fallback.
  if (provider && PROVIDER_PRICING[provider]?.[model]) return PROVIDER_PRICING[provider][model];
  if (!isFreeModel(model)) {
    const { getCatalogPricing } = await import("open-sse/providers/catalogOverride.js");
    const synced = getCatalogPricing(provider, model);
    if (synced) return synced;
  }
  return resolveConst(provider, model);
}

// Atomic merge inside transaction (per-provider read-modify-write)
export async function updatePricing(pricingData) {
  const db = await getAdapter();
  db.transaction(() => {
    for (const [provider, models] of Object.entries(pricingData)) {
      const row = db.get(`SELECT value FROM kv WHERE scope = 'pricing' AND key = ?`, [provider]);
      const current = row ? (parseJson(row.value, {}) || {}) : {};
      const merged = { ...current };
      for (const [model, pricing] of Object.entries(models)) {
        merged[model] = pricing;
      }
      db.run(
        `INSERT INTO kv(scope, key, value) VALUES('pricing', ?, ?) ON CONFLICT(scope, key) DO UPDATE SET value = excluded.value`,
        [provider, stringifyJson(merged)]
      );
    }
    bumpDbVersion(db);
  });
  cache.invalidate();
  return await getUserPricing();
}

export async function resetPricing(provider, model) {
  if (!provider) return await getUserPricing();
  const db = await getAdapter();
  db.transaction(() => {
    if (!model) {
      db.run(`DELETE FROM kv WHERE scope = 'pricing' AND key = ?`, [provider]);
      bumpDbVersion(db);
      return;
    }
    const row = db.get(`SELECT value FROM kv WHERE scope = 'pricing' AND key = ?`, [provider]);
    const current = row ? (parseJson(row.value, {}) || {}) : {};
    delete current[model];
    if (Object.keys(current).length === 0) {
      db.run(`DELETE FROM kv WHERE scope = 'pricing' AND key = ?`, [provider]);
    } else {
      db.run(
        `INSERT INTO kv(scope, key, value) VALUES('pricing', ?, ?) ON CONFLICT(scope, key) DO UPDATE SET value = excluded.value`,
        [provider, stringifyJson(current)]
      );
    }
    bumpDbVersion(db);
  });
  cache.invalidate();
  return await getUserPricing();
}

export async function resetAllPricing() {
  const db = await getAdapter();
  db.transaction(() => {
    db.run(`DELETE FROM kv WHERE scope = 'pricing'`);
    bumpDbVersion(db);
  });
  cache.invalidate();
  return {};
}
