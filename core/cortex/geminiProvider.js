/**
 * Server-proxied Gemini Cortex Provider.
 * Calls POST /api/cortex with strict timeout; propagates HTTP status/errors cleanly
 * so Cortex handles instant rule-based fallback without throwing unhandled exceptions.
 */

export function createGeminiProvider({
  endpoint = '/api/cortex',
  timeoutMs = 12000,
  fetchImpl = null,
} = {}) {
  async function requestDecision(report, meta = {}) {
    const f = fetchImpl || globalThis.fetch;
    if (typeof f !== 'function') {
      const err = new Error('fetch unavailable');
      err.status = 503;
      throw err;
    }

    const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
    const timer = controller ? setTimeout(() => controller.abort(), timeoutMs) : null;
    const started = Date.now();

    try {
      const resp = await f(endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          report,
          trigger: meta.trigger || 'heartbeat',
          pendingUtterance: meta.pendingUtterance || null,
        }),
        signal: controller ? controller.signal : undefined,
      });

      const latencyMs = Math.max(1, Date.now() - started);
      let payload = null;
      try {
        payload = await resp.json();
      } catch {
        payload = null;
      }

      if (!resp.ok) {
        const err = new Error(payload?.error || `HTTP ${resp.status}`);
        err.status = resp.status;
        err.latencyMs = latencyMs;
        throw err;
      }

      return {
        rawText: payload.rawText ?? JSON.stringify(payload.decision ?? {}),
        rawObject: payload.decision ?? payload,
        usage: payload.usage || null,
        latencyMs,
        provider: 'gemini',
        model: payload.model || 'gemini-4-hydrogen',
      };
    } catch (err) {
      if (err?.name === 'AbortError') {
        const toErr = new Error(`cortex timeout after ${timeoutMs}ms`);
        toErr.status = 408;
        toErr.isTimeout = true;
        toErr.latencyMs = Date.now() - started;
        throw toErr;
      }
      throw err;
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  return {
    name: 'gemini',
    requestDecision,
  };
}
