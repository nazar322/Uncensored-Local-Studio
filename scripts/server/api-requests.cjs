const { StringDecoder } = require("node:string_decoder");

// Never record raw URLs, headers, prompts, completions or arbitrary server
// messages (template and parser errors can include parts of the input).
function routeLabel(url) {
  const route = url.split("?", 1)[0];
  return /^\/(?:v1\/)?(?:models|chat\/completions|completions|responses|messages|embeddings|health)\/?$/.test(route)
    ? route : "/[unknown]";
}

const count = n => Number.isSafeInteger(n) && n >= 0 ? n : null;
const rate = n => Number.isFinite(n) && n >= 0 ? Math.round(n * 100) / 100 : null;

function backendError(error) {
  const message = typeof error === "string" ? error : typeof error?.message === "string" ? error.message : "";
  if (error?.type === "exceed_context_size_error" || /context (size|length|window|exceeded)|too many tokens/i.test(message)) {
    const input = count(error?.n_prompt_tokens), limit = count(error?.n_ctx);
    return "Context exceeded" + (input && limit ? ` (${input} input, ${limit} context)` : "");
  }
  if (/out of memory|failed to allocate|allocation failed/i.test(message)) return "Out of memory";
  if (/template|jinja|role|alternat/i.test(message)) return "Chat template or message roles rejected";
  if (/grammar|json schema/i.test(message)) return "Invalid grammar or JSON schema";
  if (/model.*(not found|unknown)|unknown model/i.test(message)) return "Unknown model";
  if (/loading/i.test(message)) return "Model loading";
  if (/timeout|timed out/i.test(message)) return "Backend timeout";
  if (/slot.*(available|busy)/i.test(message)) return "No free slot";
  if (/invalid json|parse error/i.test(message)) return "Invalid JSON";
  if (/max_tokens|max_completion_tokens/i.test(message)) return "Invalid token limit";
  return ["invalid_request_error", "server_error", "not_supported_error", "unavailable_error"].includes(error?.type)
    ? error.type : "Backend error";
}

function observeResponse(response, row, onToken, onError) {
  const streaming = /^text\/event-stream\b/i.test(response.headers["content-type"] || "");
  row.stream = streaming;
  const decoder = new StringDecoder("utf8");
  let buffer = "", skip = false, done = false;
  function inspect(data) {
    if (!data) return;
    if (data === "[DONE]") { done = true; return; }
    if (row.firstTokenMs != null && !/"(?:error|usage|timings|finish_reason)"/.test(data)) return;
    let event;
    try { event = JSON.parse(data); } catch { return; }
    if (event?.error) return onError("llama.cpp / " + backendError(event.error));
    const choice = event?.choices?.[0];
    const delta = choice?.delta;
    if (choice?.finish_reason) done = true;
    if (streaming && row.firstTokenMs == null &&
        (delta?.content || delta?.reasoning_content || delta?.reasoning || delta?.tool_calls?.length || choice?.text)) {
      onToken();
    }
    const t = event?.timings;
    if (t || event?.usage) {
      row.inputTokens = count(event.usage?.prompt_tokens ?? t?.prompt_n) ?? row.inputTokens;
      row.outputTokens = count(event.usage?.completion_tokens ?? t?.predicted_n) ?? row.outputTokens;
      row.promptMs = rate(t?.prompt_ms) ?? row.promptMs;
      row.generationMs = rate(t?.predicted_ms) ?? row.generationMs;
      row.tokensPerSecond = rate(t?.predicted_per_second) ?? row.tokensPerSecond;
    }
  }

  // Observe a bounded copy without changing the bytes or backpressure of pipe().
  // llama.cpp emits a single data line per SSE event. A role, progress event
  // or keepalive does not constitute a generated token.
  const line = value => {
    if (value.startsWith("data:")) inspect(value.slice(5).trim());
  };
  response.on("data", chunk => {
    if (!streaming) {
      if (skip) return;
      buffer += decoder.write(chunk);
      if (buffer.length > 256 * 1024) { skip = true; buffer = ""; }
      return;
    }
    const parts = decoder.write(chunk).split("\n");
    for (let i = 0; i < parts.length; i++) {
      if (!skip) buffer += parts[i];
      if (buffer.length > 64 * 1024) { skip = true; buffer = ""; }
      if (i === parts.length - 1) break;
      if (!skip) line(buffer);
      buffer = "";
      skip = false;
    }
  });
  response.once("end", () => {
    if (!skip) (streaming ? line : inspect)(buffer + decoder.end());
    if (row.status >= 400 && !row.error) onError("llama.cpp returned HTTP " + row.status);
    if (streaming && !done && !row.error) onError("Stream ended without a finish event");
  });
}

function createRequestTracker(log, readMonitor, getResources) {
  const active = new Map(), recent = [], samples = [];
  let serial = 0, timer;

  function schedule(delay) {
    if (timer || !active.size) return;
    const current = setTimeout(async () => {
      const queue = await readMonitor();
      if (timer !== current) return;
      timer = null;
      if (!active.size) return;
      recordSample(queue);
      const now = Date.now();
      const slow = [...active.values()].filter(row => now - row.startedAt >= 2500);
      if (slow.length) {
        const slots = queue?.slots?.filter(s => s.busy).map(s =>
          `slot${s.id}(task=${s.task ?? "-"},prompt=${s.processed ?? "-"},generated=${s.decoded ?? "-"})`).join(" ");
        const { ram_used_gb, ram_total_gb, cpu_usage, vram_used_gb, vram_total_gb, gpus } = getResources?.() || {};
        // About half an hour of continuous work. Keep only counters, even
        // when a caller cancels before the first byte or no dashboard is open.
        samples.push({
          at: now, queue, inFlight: active.size,
          waiting: slow.slice(0, 40).map(({ id, phase, startedAt }) => ({ id, phase, elapsedMs: now - startedAt })),
          ram_used_gb, ram_total_gb, cpu_usage, vram_used_gb, vram_total_gb,
          gpus: gpus?.map(({ utilization_gpu, vram_used_gb, vram_total_gb }) =>
            ({ utilization_gpu, vram_used_gb, vram_total_gb })),
        });
        if (samples.length > 120) samples.shift();
        const memory = ram_total_gb ? ` CPU%=${cpu_usage ?? "-"} RAM=${ram_used_gb}/${ram_total_gb}GiB` : "";
        const gpu = vram_total_gb ? ` VRAM=${vram_used_gb}/${vram_total_gb}GiB GPU%=${gpus?.map(g => g.utilization_gpu ?? "-").join(",")}` : "";
        const waits = slow.slice(0, 16).map(r => `#${r.id} ${r.phase} ${now - r.startedAt}ms`);
        log(`in-flight=${active.size} processing=${queue?.processing ?? "-"} queued=${queue?.queued ?? "-"} ${slots || ""}${memory}${gpu} | ${waits.join(", ")}`);
      }
      schedule(15000);
    }, delay);
    timer = current;
    timer.unref();
  }

  function recordSample(queue) {
    if (queue?.queued == null) return;
    for (const row of active.values()) {
      if (queue.sampledAt < row.startedAt) continue;
      row.peakQueue = Math.max(row.peakQueue ?? 0, queue.queued);
      if (row.phase === "Awaiting headers") {
        row.peakQueueBeforeHeaders = Math.max(row.peakQueueBeforeHeaders ?? 0, queue.queued);
      }
    }
  }

  function begin(req, res) {
    const row = {
      id: ++serial, method: req.method, path: routeLabel(req.url), startedAt: Date.now(),
      phase: "Receiving", status: null, headersMs: null, firstTokenMs: null,
    };
    const prefix = `#${row.id} ${row.method} ${row.path}`;
    const elapsed = () => Date.now() - row.startedAt;
    active.set(row.id, row);
    log(`${prefix} start in-flight=${active.size}`);
    schedule(3000);
    function fail(reason) {
      row.error ??= reason;
    }
    function finish() {
      if (!active.delete(row.id)) return;
      if (!active.size) { clearTimeout(timer); timer = null; }
      if (!res.writableFinished && !row.error) {
        const stage = { Receiving: "during upload", "Awaiting headers": "before headers",
          "Awaiting body": "before output", Streaming: "during streaming" };
        fail("Client disconnected " + stage[row.phase]);
      }
      if (res.headersSent) row.status = res.statusCode;
      row.durationMs = elapsed();
      row.phase = row.error ? "Failed" : "Complete";
      recent.unshift(row);
      if (recent.length > 40) recent.pop();
      const fields = ["uploadMs", "headersMs", "firstTokenMs", "durationMs", "inputTokens", "outputTokens",
        "promptMs", "generationMs", "tokensPerSecond", "peakQueueBeforeHeaders", "peakQueue"];
      const timings = fields.filter(k => row[k] != null).map(k => k + "=" + row[k]).join(" ");
      log(`${prefix} ${row.status ?? "closed"} ${timings} in-flight=${active.size}${row.error ? " | " + row.error : ""}`, Boolean(row.error));
    }
    res.once("finish", finish);
    res.once("close", finish);
    return {
      fail,
      sent() {
        row.uploadMs = elapsed();
        row.phase = "Awaiting headers";
      },
      headers(response) {
        row.status = response.statusCode;
        row.headersMs = elapsed();
        row.phase = "Awaiting body";
        log(`${prefix} backend HTTP ${row.status} headersMs=${row.headersMs}`);
        if (row.path === "/v1/models" && row.status === 200) return;
        observeResponse(response, row, () => {
          row.firstTokenMs = elapsed();
          row.phase = "Streaming";
          log(`${prefix} firstTokenMs=${row.firstTokenMs}`);
        }, fail);
      },
    };
  }

  return {
    begin,
    stop() {
      for (const row of active.values()) row.error ??= "API server stopped";
    },
    snapshot(queue, report = false) {
      recordSample(queue);
      return { now: Date.now(), queue, inFlight: active.size, active: [...active.values()].slice(0, 40), recent,
        ...(report ? { samples } : {}) };
    },
  };
}

module.exports = { createRequestTracker };
