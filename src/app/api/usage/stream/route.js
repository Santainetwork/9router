import { getUsageStats, statsEmitter, getActiveRequests, getActiveProviders, getSharedActiveRequests } from "@/lib/db/index.js";
import { mergeActiveRequests } from "@/shared/utils/usageActivity.js";

export const dynamic = "force-dynamic";

export async function GET(request) {
  const signal = request?.signal;
  const encoder = new TextEncoder();
  const state = { closed: false, keepalive: null, onAbort: null, activityTimer: null, send: null, sendPending: null, sendUpdate: null, sendActivity: null, cachedStats: null };

  // The browser only merges these four fields (see UsageStats.js onmessage).
  // Sending the full getUsageStats() object instead — 610KB in production on
  // 2026-11-19, dominated by byApiKey/byEndpoint/byModel — meant one dashboard
  // tab allocated roughly 1.2MB per tick (two listeners, full payload twice),
  // every second, forever. The control process grew to 15.5GB RSS + 13.2GB swap
  // and was killed, which is what made the dashboard unreachable.
  const realtimeFields = (source) => ({
    activeRequests: source.activeRequests,
    recentRequests: source.recentRequests,
    errorProvider: source.errorProvider,
    pending: source.pending,
  });
  const cleanup = () => {
    if (state.closed) return;
    state.closed = true;
    signal?.removeEventListener("abort", state.onAbort);
    if (state.sendUpdate) statsEmitter.off("update", state.sendUpdate);
    if (state.sendPending) statsEmitter.off("pending", state.sendPending);
    if (state.sendActivity) statsEmitter.off("activity", state.sendActivity);
    clearInterval(state.activityTimer);
    clearInterval(state.keepalive);
  };

  let sharedActive = [];
  let lastActivity;
  const stream = new ReadableStream({
    async start(controller) {
      // Next.js can signal a disconnect without calling the stream's cancel().
      state.onAbort = () => {
        if (state.closed) return;
        cleanup();
        controller.close();
      };
      if (signal?.aborted) return state.onAbort();
      signal?.addEventListener("abort", state.onAbort, { once: true });

      const fail = (error) => {
        if (state.closed) return;
        cleanup();
        controller.error(error);
      };
      // The small activity frame must not wait for batched usage totals.
      state.sendActivity = () => {
        if (state.closed) return;
        try {
          const providers = [...new Set([...getActiveProviders(), ...sharedActive.map(({ provider }) => provider).filter(Boolean)])].sort();
          const activity = JSON.stringify(providers);
          if (activity === lastActivity) return;
          lastActivity = activity;
          controller.enqueue(encoder.encode(`event: activity\ndata: ${activity}\n\n`));
        } catch (error) {
          fail(error);
        }
      };
      statsEmitter.on("activity", state.sendActivity);
      state.sendActivity();
      const updateSharedActivity = (requests) => {
        sharedActive = requests;
        state.sendActivity();
      };

      // Full stats refresh (heavy) + immediate lightweight push
      state.send = async () => {
        if (state.closed) return;
        try {
          // Push lightweight update immediately so UI reflects changes fast
          if (state.cachedStats) {
            const [{ activeRequests: localActive, recentRequests, errorProvider }, workerActive] = await Promise.all([
              getActiveRequests(),
              getSharedActiveRequests(),
            ]);
            if (state.closed) return;
            updateSharedActivity(workerActive);
            const activeRequests = mergeActiveRequests(localActive, workerActive);
            controller.enqueue(encoder.encode(`data: ${JSON.stringify({ ...realtimeFields({ ...state.cachedStats, activeRequests, recentRequests, errorProvider }) })}\n\n`));
          }
          // Then do full recalc and cache it. Only the realtime fields go on the
          // wire; the aggregate tables are fetched once by REST.
          const [stats, workerActive] = await Promise.all([
            getUsageStats(),
            getSharedActiveRequests(),
          ]);
          if (state.closed) return;
          updateSharedActivity(workerActive);
          stats.activeRequests = mergeActiveRequests(stats.activeRequests, workerActive);
          state.cachedStats = stats;
          controller.enqueue(encoder.encode(`data: ${JSON.stringify(realtimeFields(stats))}\n\n`));
        } catch (error) {
          fail(error);
        }
      };

      // Lightweight push: only refresh activeRequests + recentRequests on pending changes
      state.sendPending = async () => {
        if (state.closed || !state.cachedStats) return;
        try {
          const [{ activeRequests: localActive, recentRequests, errorProvider }, workerActive] = await Promise.all([
            getActiveRequests(),
            getSharedActiveRequests(),
          ]);
          if (state.closed) return;
          updateSharedActivity(workerActive);
          const activeRequests = mergeActiveRequests(localActive, workerActive);
          const stats = { ...state.cachedStats, activeRequests, recentRequests, errorProvider };
          controller.enqueue(encoder.encode(`data: ${JSON.stringify(realtimeFields(stats))}\n\n`));
        } catch (error) {
          fail(error);
        }
      };

      await state.send();
      if (state.closed) return;

      // "update" fires on every recorded request, and each call runs the full
      // getUsageStats() aggregation (610KB / ~1.5s in production). A busy proxy
      // fires it constantly, so the heavy recalc is coalesced: at most one run
      // per STATS_REFRESH_MS no matter how many events arrive.
      const STATS_REFRESH_MS = 15000;
      let lastStatsAt = Date.now();
      const sendCoalesced = () => {
        if (state.closed) return;
        if (Date.now() - lastStatsAt < STATS_REFRESH_MS) { void state.sendPending(); return; }
        lastStatsAt = Date.now();
        void state.send();
      };
      // cancel() must be able to remove this exact reference, otherwise every
      // closed tab leaves a listener behind on the shared emitter.
      state.sendUpdate = sendCoalesced;

      statsEmitter.on("update", sendCoalesced);
      statsEmitter.on("pending", state.sendPending);

      // Requests are served by separate API worker processes in multicore mode.
      // Poll the shared Go limiter instead of relying on control-local events.
      state.activityTimer = setInterval(state.sendPending, 1000);
      state.activityTimer?.unref?.();

      state.keepalive = setInterval(() => {
        if (state.closed) { clearInterval(state.keepalive); return; }
        try {
          controller.enqueue(encoder.encode(": ping\n\n"));
        } catch (error) {
          fail(error);
        }
      }, 25000);
    },

    cancel: cleanup,
  });

  return new Response(stream, {
    headers: {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-store",
      Connection: "keep-alive",
    },
  });
}
