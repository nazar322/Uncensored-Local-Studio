// Read only the local backend selected by the process manager. Never forward
// slot params, prompts, or the raw Prometheus response to the dashboard.
const number = n => Number.isFinite(n) && n >= 0 ? n : null;

function parseMetrics(text) {
  const values = {};
  for (const line of text.split("\n")) {
    const match = /^llamacpp[:_](requests_processing|requests_deferred|prompt_tokens_seconds|predicted_tokens_seconds)\s+(\S+)/.exec(line);
    if (match) values[match[1]] = number(Number(match[2]));
  }
  return {
    processing: values.requests_processing ?? null,
    queued: values.requests_deferred ?? null,
    promptRate: values.prompt_tokens_seconds ?? null,
    outputRate: values.predicted_tokens_seconds ?? null,
  };
}

function parseSlots(list) {
  if (!Array.isArray(list) || list.length === 0) return null;
  return list.map(slot => {
    const next = Array.isArray(slot.next_token) ? slot.next_token[0] : slot.next_token;
    const busy = slot.is_processing === true;
    return {
      id: number(slot.id), busy, context: number(slot.n_ctx),
      task: busy ? number(slot.id_task) : null,
      processed: busy ? number(slot.n_prompt_tokens_processed) : null,
      cached: busy ? number(slot.n_prompt_tokens_cache) : null,
      decoded: busy ? number(next?.n_decoded ?? slot.n_decoded) : null,
    };
  });
}

async function sample(port, route, parse) {
  try {
    const response = await fetch(`http://127.0.0.1:${port}/${route}`, {
      signal: AbortSignal.timeout(1500), redirect: "error",
    });
    if (!response.ok) {
      await response.body?.cancel();
      return null;
    }
    const chunks = [];
    let size = 0;
    for await (const chunk of response.body) {
      size += chunk.length;
      if (size > 1024 * 1024) return null;
      chunks.push(chunk);
    }
    return parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    return null;
  }
}

// Cache across viewers and long-request diagnostics. Missing counters remain
// unknown, since treating a stalled backend as an empty queue hides timeouts.
function createMonitor(getBackend) {
  let cached;
  return async function read() {
    const { model, port, processId } = getBackend();
    if (!model) {
      cached = null;
      return null;
    }
    const key = JSON.stringify([processId, port, model]);
    if (cached?.key !== key || Date.now() - cached.sampledAt >= 1200) {
      const entry = { key, sampledAt: Infinity };
      cached = entry;
      entry.result = Promise.all([
        sample(port, "metrics", parseMetrics),
        sample(port, "slots", text => parseSlots(JSON.parse(text))),
      ]).then(([metrics, slots]) => {
        entry.sampledAt = Date.now();
        if (entry !== cached) return null;
        const current = getBackend();
        if (current.processId !== processId || current.port !== port || current.model !== model) return null;
        return {
          sampledAt: entry.sampledAt, ...metrics, slots,
          processing: metrics?.processing ?? slots?.filter(s => s.busy).length ?? null,
          queued: metrics?.queued ?? null,
        };
      });
    }
    return cached.result;
  };
}

module.exports = { createMonitor, parseMetrics, parseSlots };
