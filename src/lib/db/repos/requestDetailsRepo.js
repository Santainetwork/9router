import { getAdapter, isSqliteMulticoreWorker } from "../driver.js";
import { redactReasoning } from "../../../../open-sse/utils/requestLogger.js";
import { parseJson, stringifyJson } from "../helpers/jsonCol.js";
import { formatModelWithProviderPrefix, normalizeModelDisplay } from "./usageRepo.js";

const DEFAULT_MAX_RECORDS = 200;
const DEFAULT_BATCH_SIZE = 20;
const DEFAULT_FLUSH_INTERVAL_MS = 5000;
const DEFAULT_MAX_JSON_SIZE = 5 * 1024;
const CONFIG_CACHE_TTL_MS = 5000;
let requestDetailCounter = 0;

let cachedConfig = null;
let cachedConfigTs = 0;

async function getObservabilityConfig() {
  if (cachedConfig && (Date.now() - cachedConfigTs) < CONFIG_CACHE_TTL_MS) return cachedConfig;
  try {
    const { getSettings } = await import("./settingsRepo.js");
    const settings = await getSettings();
    const envRequestLogs = process.env.ENABLE_REQUEST_LOGS;
    if (envRequestLogs !== undefined) {
      const enabled = envRequestLogs.toLowerCase() === "true";
      cachedConfig = {
        enabled,
        maxRecords: settings.observabilityMaxRecords || parseInt(process.env.OBSERVABILITY_MAX_RECORDS || String(DEFAULT_MAX_RECORDS), 10),
        batchSize: settings.observabilityBatchSize || parseInt(process.env.OBSERVABILITY_BATCH_SIZE || String(DEFAULT_BATCH_SIZE), 10),
        flushIntervalMs: settings.observabilityFlushIntervalMs || parseInt(process.env.OBSERVABILITY_FLUSH_INTERVAL_MS || String(DEFAULT_FLUSH_INTERVAL_MS), 10),
        maxJsonSize: (settings.observabilityMaxJsonSize || parseInt(process.env.OBSERVABILITY_MAX_JSON_SIZE || "5", 10)) * 1024,
      };
      cachedConfigTs = Date.now();
      return cachedConfig;
    }
    const envFallback = process.env.OBSERVABILITY_ENABLED !== "false";
    const uiFlag = typeof settings.enableObservability === "boolean";
    const enabled = uiFlag
      ? settings.enableObservability
      : envFallback;

    cachedConfig = {
      enabled,
      maxRecords: settings.observabilityMaxRecords || parseInt(process.env.OBSERVABILITY_MAX_RECORDS || String(DEFAULT_MAX_RECORDS), 10),
      batchSize: settings.observabilityBatchSize || parseInt(process.env.OBSERVABILITY_BATCH_SIZE || String(DEFAULT_BATCH_SIZE), 10),
      flushIntervalMs: settings.observabilityFlushIntervalMs || parseInt(process.env.OBSERVABILITY_FLUSH_INTERVAL_MS || String(DEFAULT_FLUSH_INTERVAL_MS), 10),
      maxJsonSize: (settings.observabilityMaxJsonSize || parseInt(process.env.OBSERVABILITY_MAX_JSON_SIZE || "5", 10)) * 1024,
    };
  } catch {
    cachedConfig = {
      enabled: false,
      maxRecords: DEFAULT_MAX_RECORDS,
      batchSize: DEFAULT_BATCH_SIZE,
      flushIntervalMs: DEFAULT_FLUSH_INTERVAL_MS,
      maxJsonSize: DEFAULT_MAX_JSON_SIZE,
    };
  }
  cachedConfigTs = Date.now();
  return cachedConfig;
}

let writeBuffer = [];
let flushTimer = null;
let isFlushing = false;

function sanitizeHeaders(headers) {
  if (!headers || typeof headers !== "object") return {};
  const sensitiveKeys = ["authorization", "x-api-key", "cookie", "token", "api-key"];
  const sanitized = { ...headers };
  for (const key of Object.keys(sanitized)) {
    if (sensitiveKeys.some((s) => key.toLowerCase().includes(s))) delete sanitized[key];
  }
  return sanitized;
}

export const __test__ = { sanitizeHeaders };

function generateDetailId(model) {
  requestDetailCounter = (requestDetailCounter + 1) % 0xffffffff;
  const timestamp = Date.now();
  const modelPart = model ? model.replace(/[^a-zA-Z0-9-]/g, "-") : "unknown";
  return `${timestamp}-${requestDetailCounter.toString(36).padStart(8, '0')}-${modelPart}`;
}

function truncateField(obj, maxSize) {
  let redacted = false;
  const str = JSON.stringify(obj || {}, function (key, value) {
    const safe = redactReasoning.call(this, key, value);
    if (safe !== value) redacted = true;
    return safe;
  });
  if (str.length > maxSize) {
    return { _truncated: true, _originalSize: str.length, _preview: str.substring(0, 200) };
  }
  return redacted ? JSON.parse(str) : obj || {};
}

async function flushToDatabase() {
  if (isFlushing) return;
  if (writeBuffer.length === 0) return;
  isFlushing = true;
  try {
    // Drain entire buffer (loop in case more pushed during await)
    while (writeBuffer.length > 0) {
      const items = writeBuffer.splice(0, writeBuffer.length);
      const db = await getAdapter();
      const config = await getObservabilityConfig();

      db.transaction(() => {
        for (const item of items) {
          if (!item.id) item.id = generateDetailId(item.model);
          if (!item.timestamp) item.timestamp = new Date().toISOString();
          if (item.request?.headers) item.request.headers = sanitizeHeaders(item.request.headers);

          const record = {
            id: item.id,
            provider: item.provider || null,
            model: item.model || null,
            connectionId: item.connectionId || null,
            timestamp: item.timestamp,
            status: item.status || null,
            latency: item.latency || {},
            tokens: item.tokens || {},
            request: truncateField(item.request, config.maxJsonSize),
            providerRequest: truncateField(item.providerRequest, config.maxJsonSize),
            providerResponse: truncateField(item.providerResponse, config.maxJsonSize),
            response: truncateField(item.response, config.maxJsonSize),
            pxpipe: item.pxpipe || undefined,
            upstreamModel: item.upstreamModel || undefined,
            requestedModel: item.requestedModel || undefined,
          };

          db.run(
            `INSERT INTO requestDetails(id, timestamp, provider, model, connectionId, status, data) VALUES(?, ?, ?, ?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET timestamp = excluded.timestamp, provider = excluded.provider, model = excluded.model, connectionId = excluded.connectionId, status = excluded.status, data = excluded.data`,
            [record.id, record.timestamp, record.provider, record.model, record.connectionId, record.status, stringifyJson(record)]
          );
        }

        const cnt = db.get(`SELECT COUNT(*) as c FROM requestDetails`);
        if (cnt && cnt.c > config.maxRecords) {
          db.run(
            `DELETE FROM requestDetails WHERE id IN (SELECT id FROM requestDetails ORDER BY timestamp ASC LIMIT ?)`,
            [cnt.c - config.maxRecords]
          );
        }
      });
    }
  } catch (e) {
    console.error("[requestDetailsRepo] Batch write failed:", e);
  } finally {
    isFlushing = false;
  }
}

export async function saveRequestDetail(detail) {
  const config = await getObservabilityConfig();
  if (!config.enabled) {return;}

  // Worker (SQLite Redis multicore) path: enqueue metadata only. Bodies and
  // headers are dropped at the boundary and never leave the worker.
  if (isSqliteMulticoreWorker()) {
    const { getWorkerMutationQueue, buildRequestDetailSavePayload, enqueueTelemetry, resolveApiKeyId } = await import("../workerMutation.js");
    let apiKeyId = detail.apiKeyId ?? null;
    if (!apiKeyId && detail.apiKey) {
      const db = await getAdapter();
      apiKeyId = await resolveApiKeyId(db, detail.apiKey);
    }
    const payload = buildRequestDetailSavePayload({ ...detail, apiKeyId });
    await enqueueTelemetry(getWorkerMutationQueue(), { type: "requestDetail.save", payload });
    return;
  }

  // Truncate fields IMMEDIATELY before pushing to memory buffer to avoid retaining huge objects in heap
  const trimmed = {
    ...detail,
    request: truncateField(detail.request, config.maxJsonSize),
    providerRequest: truncateField(detail.providerRequest, config.maxJsonSize),
    providerResponse: truncateField(detail.providerResponse, config.maxJsonSize),
    response: truncateField(detail.response, config.maxJsonSize),
  };

  writeBuffer.push(trimmed);

  // Trigger immediate flush if batch threshold reached.
  // flushToDatabase() drains entire buffer in a loop, so all pushes during await are persisted.
  if (writeBuffer.length >= config.batchSize) {
    if (flushTimer) { clearTimeout(flushTimer); flushTimer = null; }
    flushToDatabase().catch((e) => console.error("[requestDetailsRepo] flush err:", e));
  } else if (!flushTimer) {
    flushTimer = setTimeout(() => {
      flushTimer = null;
      flushToDatabase().catch(() => {});
    }, config.flushIntervalMs);
  }
}

export async function getRequestDetails(filter = {}) {
  const db = await getAdapter();
  await import('./usageRepo.js').then(m => m.getNodePrefixMapCached()).catch(() => {});
  const conds = [];
  const params = [];

  if (filter.provider) { conds.push("provider = ?"); params.push(filter.provider); }
  if (filter.model) { conds.push("model = ?"); params.push(filter.model); }
  if (filter.connectionId) { conds.push("connectionId = ?"); params.push(filter.connectionId); }
  if (filter.status) { conds.push("status = ?"); params.push(filter.status); }
  if (filter.startDate) { conds.push("timestamp >= ?"); params.push(new Date(filter.startDate).toISOString()); }
  if (filter.endDate) { conds.push("timestamp <= ?"); params.push(new Date(filter.endDate).toISOString()); }

  const where = conds.length ? `WHERE ${conds.join(" AND ")}` : "";
  const cntRow = db.get(`SELECT COUNT(*) as c FROM requestDetails ${where}`, params);
  const totalItems = cntRow ? cntRow.c : 0;

  const page = filter.page || 1;
  const pageSize = filter.pageSize || 50;
  const totalPages = Math.ceil(totalItems / pageSize);
  const offset = (page - 1) * pageSize;

  // Select all columns so we can join with providerConnections for display name
  const rows = db.all(
    `SELECT id, timestamp, provider, model, connectionId, status, data 
     FROM requestDetails ${where} 
     ORDER BY timestamp DESC 
     LIMIT ? OFFSET ?`,
    [...params, pageSize, offset]
  );
  
  // Build details array with provider connection info attached
  const details = rows.map((r) => {
    const detailObj = parseJson(r.data, {});
    
    // Display model: ensure consistent provider prefix format
    detailObj.model = formatModelWithProviderPrefix(r.model, r.provider, {
      requestedModel: detailObj.requestedModel,
      upstreamModel: detailObj.upstreamModel
    });
    if (detailObj.requestedModel) {
      detailObj.requestedModel = normalizeModelDisplay(detailObj.requestedModel, r.provider);
    }
    if (detailObj.upstreamModel) {
      detailObj.upstreamModel = normalizeModelDisplay(detailObj.upstreamModel, r.provider);
    }
    
    // If we have a connectionId, try to fetch connection name for display
    // This allows UI to show "called Anthropic/Claude vs OpenAI/Gemini" rather than just "/api/v1/chat/completions"
    if (r.connectionId && !detailObj.providerConnectionName) {
      try {
        const connRow = db.prepare("SELECT name, provider FROM providerConnections WHERE id = ?").get(r.connectionId);
        if (connRow) {
          detailObj.providerConnectionName = connRow.name;
          detailObj.providerConnectionType = connRow.provider;
        }
      } catch (e) {
        // Connection not found or error - ignore silently
      }
    }
    
    return detailObj;
  });

  return {
    details,
    pagination: { page, pageSize, totalItems, totalPages, hasNext: page < totalPages, hasPrev: page > 1 },
  };
}

export async function getDistinctProviders() {
  const db = await getAdapter();
  const rows = db.all(`SELECT DISTINCT provider FROM requestDetails WHERE provider IS NOT NULL ORDER BY provider ASC`);
  return rows.map((r) => r.provider);
}

export async function getRequestDetailById(id) {
  const db = await getAdapter();
  await import('./usageRepo.js').then(m => m.getNodePrefixMapCached()).catch(() => {});
  const row = db.get(`SELECT data, provider, model FROM requestDetails WHERE id = ?`, [id]);
  if (!row) return null;
  const detailObj = parseJson(row.data, null);
  if (detailObj) {
    const prov = detailObj.provider || row.provider;
    detailObj.model = formatModelWithProviderPrefix(detailObj.model || row.model, prov, {
      requestedModel: detailObj.requestedModel,
      upstreamModel: detailObj.upstreamModel,
    });
    if (detailObj.requestedModel) {
      detailObj.requestedModel = normalizeModelDisplay(detailObj.requestedModel, prov);
    }
    if (detailObj.upstreamModel) {
      detailObj.upstreamModel = normalizeModelDisplay(detailObj.upstreamModel, prov);
    }
  }
  return detailObj;
}

const _shutdownHandler = async () => {
  if (flushTimer) { clearTimeout(flushTimer); flushTimer = null; }
  if (writeBuffer.length > 0) await flushToDatabase();
};

function ensureShutdownHandler() {
  process.off("beforeExit", _shutdownHandler);
  process.off("SIGINT", _shutdownHandler);
  process.off("SIGTERM", _shutdownHandler);
  process.off("exit", _shutdownHandler);

  process.on("beforeExit", _shutdownHandler);
  process.on("SIGINT", _shutdownHandler);
  process.on("SIGTERM", _shutdownHandler);
  process.on("exit", _shutdownHandler);
}

ensureShutdownHandler();
