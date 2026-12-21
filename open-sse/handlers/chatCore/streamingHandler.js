import { FORMATS } from "../../translator/formats.js";
import { needsTranslation } from "../../translator/index.js";
import { createSSETransformStreamWithLogger, createPassthroughStreamWithLogger } from "../../utils/stream.js";
import { pipeWithDisconnect } from "../../utils/streamHandler.js";
import { PROVIDERS } from "../../config/providers.js";
import { HTTP_STATUS, STREAM_STALL_TIMEOUT_MS } from "../../config/runtimeConfig.js";
import { buildAbortedResponsesTerminalBytes } from "../../utils/responsesStreamHelpers.js";
import { buildStreamErrorBytes } from "../../utils/streamHelpers.js";
import { extractEmbeddedBodyError } from "../../utils/error.js";
import { buildRequestDetail, extractRequestConfig, boundedProviderRequest, saveUsageStats, formatDoneLine } from "./requestDetail.js";
import { saveRequestDetail } from "@/lib/usageDb.js";
import { SSE_HEADERS_CORS as SSE_HEADERS } from "../../utils/sseConstants.js";
import { wrapOpenAIStreamWithFooter, rewriteStreamModel, logProviderFooter } from "./responseFooter.js";
import { estimateInputTokens } from "../../utils/usageTracking.js";
import { upstreamResponseHeaders } from "../../utils/upstreamHeaders.js";

// Codex returns Responses API SSE → which client format to translate INTO, by request sourceFormat.
// Gemini-family all map to ANTIGRAVITY decoder; unknown sources fall back to OPENAI.
const CODEX_SOURCE_TO_TARGET = {
  [FORMATS.OPENAI_RESPONSES]: FORMATS.OPENAI_RESPONSES,
  [FORMATS.CLAUDE]: FORMATS.CLAUDE,
  [FORMATS.ANTIGRAVITY]: FORMATS.ANTIGRAVITY,
  [FORMATS.GEMINI]: FORMATS.ANTIGRAVITY,
  [FORMATS.GEMINI_CLI]: FORMATS.ANTIGRAVITY,
};

/**
 * Determine which SSE transform stream to use based on provider/format.
 */
function buildTransformStream({ provider, sourceFormat, targetFormat, userAgent, reqLogger, toolNameMap, customToolNames, model, connectionId, estimatedInputTokens, onStreamComplete, onTerminal, apiKey, credentials }) {
  const isDroidCLI = userAgent?.toLowerCase().includes("droid") || userAgent?.toLowerCase().includes("codex-cli");
  // Responses-API providers (e.g. codex) emit Responses SSE → translate into client format
  const isResponsesProvider = PROVIDERS[provider]?.format === FORMATS.OPENAI_RESPONSES;
  const needsCodexTranslation = isResponsesProvider && targetFormat === FORMATS.OPENAI_RESPONSES && !isDroidCLI;

  if (needsCodexTranslation) {
    const codexTarget = CODEX_SOURCE_TO_TARGET[sourceFormat] || FORMATS.OPENAI;
    return createSSETransformStreamWithLogger(FORMATS.OPENAI_RESPONSES, codexTarget, provider, reqLogger, toolNameMap, model, connectionId, estimatedInputTokens, onStreamComplete, apiKey, customToolNames, credentials, onTerminal);
  }

  if (needsTranslation(targetFormat, sourceFormat)) {
    return createSSETransformStreamWithLogger(targetFormat, sourceFormat, provider, reqLogger, toolNameMap, model, connectionId, estimatedInputTokens, onStreamComplete, apiKey, customToolNames, credentials, onTerminal);
  }

  // The passthrough path has no format translation, so the fingerprint's tool
  // rename map (read -> read_client) has to be handed over explicitly —
  // otherwise the client receives a call to a tool it never declared (#4986).
  // The request payload is NOT retained here: the caller already measured it
  // into estimatedInputTokens, which keeps a large request out of stream state.
  return createPassthroughStreamWithLogger(provider, reqLogger, model, connectionId, estimatedInputTokens, onStreamComplete, apiKey, toolNameMap, onTerminal);
}

/**
 * Handle streaming response — pipe provider SSE through transform stream to client.
 */
export async function handleStreamingResponse({ providerResponse, provider, model, sourceFormat, targetFormat, userAgent, body, stream, translatedBody, finalBody, requestStartTime, connectionId, apiKey, clientRawRequest, onRequestSuccess, reqLogger, toolNameMap, customToolNames, streamController, onStreamComplete, onTerminal, streamDetailId, pxpipe, reqTag, log, responseFooterEnabled, responseFooterText, requestedModel, upstreamModel, credentials }) {
  if (onRequestSuccess) {
    Promise.resolve()
      .then(onRequestSuccess)
      .catch(err => {
        console.error("[ChatCore] onRequestSuccess failed:", err?.message || err);
      });
  }

  // When upstream returns HTML/text instead of SSE (e.g. Cloudflare 5xx error
  // page), piping it through the SSE transform stream causes Next.js
  // "failed to pipe response" and crashes the chat router. Read the body,
  // pull a short human-readable message from the <title>, sanitize it, and
  // return a clean JSON error instead. The message is stripped of HTML tags
  // and clamped so untrusted upstream text never reaches the client verbatim
  // (the UI may render error.message as HTML).
  const upstreamContentType = (providerResponse.headers.get('content-type') || '').toLowerCase();
  // Ollama's native streaming protocol is NDJSON, not SSE (verified live:
  // ollama.com/api/chat HTTP 200 application/x-ndjson with healthy token
  // chunks). Only exempt ollama-family providers — other upstreams returning
  // ndjson are still an anomaly and stay blocked like HTML error pages.
  const isOllamaNdjson = upstreamContentType.includes('application/x-ndjson')
    && PROVIDERS[provider]?.format === FORMATS.OLLAMA;
  if (upstreamContentType && !isOllamaNdjson && !upstreamContentType.includes('text/event-stream') && !upstreamContentType.includes('application/json')) {
    const bodyText = await providerResponse.text().catch(() => '');
    const titleMatch = bodyText.match(/<title>([^<]+)<\/title>/i);
    const sanitizedTitle = (titleMatch?.[1] || '').replace(/<[^>]*>/g, '').replace(/[\r\n]+/g, ' ').trim().slice(0, 160);
    const shortMsg = sanitizedTitle
      || (bodyText.length < 200 ? bodyText.replace(/<[^>]*>/g, '').trim().slice(0, 160) : `Upstream returned non-SSE response (${upstreamContentType})`);
    const status = providerResponse.status || 502;
    if (log?.errorLine) log.errorLine(reqTag, "✗", `BLOCKED ${status} · ${provider}/${model} · non-SSE (${upstreamContentType})\n    ${shortMsg}`);
    else console.warn(`[STREAM] ${provider} | ${model} | blocked pipe: ${shortMsg} [${status}]`);
    streamController?.handleError?.(new Error(`upstream non-SSE: ${status}`));
    return {
      success: false,
      response: new Response(JSON.stringify({ error: { message: `[${status}]: ${shortMsg}` } }), {
        status,
        headers: { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' },
      }),
    };
  }

  // Upstream may answer a streaming request with application/json instead of an
  // SSE stream — including a 200 that carries an error envelope (e.g. Lucif.ai on
  // connection failure). Piping that through the SSE transform would emit a
  // malformed stream; return a clean 502 instead so combo falls back.
  if (upstreamContentType.includes('application/json')) {
    const jsonBody = await providerResponse.json().catch(() => null);
    const embeddedErr = extractEmbeddedBodyError(jsonBody);
    if (embeddedErr) {
      const status = providerResponse.status && providerResponse.status >= 400 ? providerResponse.status : HTTP_STATUS.BAD_GATEWAY;
      if (log?.errorLine) log.errorLine(reqTag, "✗", `ERROR ${status} · ${provider}/${model} · embedded error in json body: ${embeddedErr}`);
      streamController?.handleError?.(new Error(`upstream error envelope: ${embeddedErr}`));
      return {
        success: false,
        response: new Response(JSON.stringify({ error: { message: embeddedErr } }), {
          status,
          headers: { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' },
        }),
      };
    }
    // A non-error JSON body on a streaming request is unexpected; let the existing
    // JSON-to-SSE path below handle it.
  }

  const estimatedInputTokens = estimateInputTokens(body);
  const transformStream = buildTransformStream({ provider, sourceFormat, targetFormat, userAgent, reqLogger, toolNameMap, customToolNames, model, connectionId, estimatedInputTokens, onStreamComplete, onTerminal, apiKey, credentials });

  // Terminal bytes when the stream aborts after HTTP 200 was already sent, so the
  // client sees a real error instead of a silently truncated stream.
  // Responses passthrough keeps its own response.failed shape; every other client
  // format gets the OpenAI error frame + [DONE], or `event: error` for Claude.
  const isResponsesPassthrough = sourceFormat === FORMATS.OPENAI_RESPONSES && targetFormat === FORMATS.OPENAI_RESPONSES;
  const onAbortTerminal = isResponsesPassthrough
    ? buildAbortedResponsesTerminalBytes
    : (message) => buildStreamErrorBytes(HTTP_STATUS.GATEWAY_TIMEOUT, message, sourceFormat);
  const stallTimeoutMs = PROVIDERS[provider]?.stallTimeoutMs || STREAM_STALL_TIMEOUT_MS;
  let transformedBody = pipeWithDisconnect(providerResponse, transformStream, streamController, onAbortTerminal, stallTimeoutMs);

  // Report the model as the client addressed it (requested id / combo member),
  // not the upstream provider-side id. OpenAI-format client streams only.
  if (requestedModel && sourceFormat === FORMATS.OPENAI) {
    try { transformedBody = rewriteStreamModel(transformedBody, requestedModel); }
    catch (e) { log?.line?.(reqTag, "⚠️", `[model-rewrite] stream skipped: ${e.message}`); }
  }

  // Server-side response footer for streaming clients. Only OpenAI Chat SSE is
  // supported (the format the wrapper emits); other client formats fall through
  // unchanged. Off by default; suppressed automatically for tool-call turns.
  if (responseFooterEnabled && responseFooterText && sourceFormat === FORMATS.OPENAI) {
    try {
      transformedBody = wrapOpenAIStreamWithFooter(transformedBody, responseFooterText, {
        provider, model, requestedModel, durationMs: Date.now() - requestStartTime,
      });
    } catch (e) {
      log?.line?.(reqTag, "⚠️", `[footer] stream skipped: ${e.message}`);
    }
  }

  saveRequestDetail(buildRequestDetail({
    provider, model, connectionId,
    latency: { ttft: 0, total: Date.now() - requestStartTime },
    tokens: { prompt_tokens: 0, completion_tokens: 0 },
    request: extractRequestConfig(body, stream, { includeContent: false }),
    providerRequest: boundedProviderRequest(finalBody || translatedBody),
    providerResponse: "[Streaming - raw response not captured]",
    response: { content: "[Streaming in progress...]", thinking: null, type: "streaming" },
    pxpipe,
    apiVersion: clientRawRequest?.apiVersion || "unknown",
    endpoint: clientRawRequest?.endpoint || null,
    status: "success",
    upstreamModel,
    requestedModel
  }, { id: streamDetailId })).catch(err => {
    console.error("[RequestDetail] Failed to save streaming request:", err.message);
  });

  return {
    success: true,
    response: new Response(transformedBody, { headers: { ...SSE_HEADERS, ...upstreamResponseHeaders(providerResponse.headers) } })
  };
}

/**
 * Global counter for unique request detail IDs (prevents collisions).
 * Mirrors counter in src/lib/db/repos/requestDetailsRepo.js for consistency.
 */
let __streamDetailCounter = 0;

/**
 * Build onStreamComplete callback for streaming usage tracking.
 */
export function buildOnStreamComplete({ provider, model, requestedModel, connectionId, apiKey, requestStartTime, body, stream, finalBody, translatedBody, clientRawRequest, pxpipe, reqTag, log, upstreamModel }) {
  // Use counter-based ID to guarantee uniqueness across rapid-fire streaming requests
  __streamDetailCounter = (__streamDetailCounter + 1) % 0xffffffff;
  const streamDetailId = `${Date.now()}-${__streamDetailCounter.toString(36).padStart(8, '0')}-${provider || 'unknown'}`;

  // Snapshot request config immediately so the giant body/translatedBody/finalBody object trees can be freed by GC
  const requestConfigSnapshot = extractRequestConfig(body, stream, { includeContent: false });
  const providerRequestSnapshot = boundedProviderRequest(finalBody || translatedBody);
  const apiVersion = clientRawRequest?.apiVersion || "unknown";
  const endpoint = clientRawRequest?.endpoint || null;

  // Sever references so V8 garbage collector can immediately free the large message trees during streaming
  body = null;
  translatedBody = null;
  finalBody = null;
  clientRawRequest = null;

  const onStreamComplete = (contentObj, usage, ttftAt) => {
    const latency = {
      ttft: ttftAt ? ttftAt - requestStartTime : Date.now() - requestStartTime,
      total: Date.now() - requestStartTime
    };
    const safeContent = contentObj?.content || contentObj?.providerContent || "[Empty streaming response]";
    const safeThinking = contentObj?.thinking || null;

    // Streaming content is the authoritative complete reply. Scan it too so
    // provider self-branding is logged consistently with non-streaming calls.
    logProviderFooter({
      text: safeContent,
      provider,
      model,
      reqTag,
      emit: log?.line,
    });

    saveRequestDetail(buildRequestDetail({
      provider, model, connectionId,
      latency,
      tokens: usage || { prompt_tokens: 0, completion_tokens: 0 },
      request: requestConfigSnapshot,
      providerRequest: providerRequestSnapshot,
      providerResponse: safeContent,
      response: { content: safeContent, thinking: safeThinking, type: "streaming" },
      pxpipe,
      apiVersion,
      endpoint,
      status: "success",
      upstreamModel,
      requestedModel
    }, { id: streamDetailId })).catch(err => {
      console.error("[RequestDetail] Failed to update streaming content:", err.message);
    });

    // Persist stream usage to DB (no console line; the "📊 done" line below is authoritative)
    saveUsageStats({ provider, model, requestedModel, tokens: usage, connectionId, apiKey, endpoint, label: "STREAM USAGE", silent: true, upstreamModel });
    if (log?.line) log.line(reqTag, "📊", formatDoneLine({ usage, latency }));
  };

  return { onStreamComplete, streamDetailId };
}
