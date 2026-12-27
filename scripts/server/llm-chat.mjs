import http from "node:http";
import { once } from "node:events";
import { chatError, requestLimit, readChatStream } from "../../app/shared/chat.mjs";
import { reasoningFields } from "./llm-reasoning.cjs";

const agent = new http.Agent({ keepAlive: true, maxSockets: 1, keepAliveMsecs: 30000 });
const failure = (statusCode, message) => Object.assign(new Error(message), { statusCode });

export function chatPayload(body, settings) {
  const limit = requestLimit(body);
  if (limit === null) throw failure(400, "Enter a positive whole number of response tokens or omit the limit for Unlimited.");
  const number = (value, fallback) => Number.isFinite(Number(value)) ? Number(value) : fallback;
  return {
    model: settings.model || "local-model",
    messages: Array.isArray(body.messages) ? body.messages : [],
    ...reasoningFields(settings, body.reasoning_effort),
    // b13415 accepts a signed int32. The actual per-slot context is a tighter
    // bound. llama.cpp itself counts the fully templated, multimodal prompt
    // once and stops when the slot is full, even if no limit was requested.
    ...(limit === undefined ? {} : { max_tokens: Math.min(limit, settings.contextPlan?.actualTokens || 0x7fffffff) }),
    // Observe prefill and generation even for callers expecting one JSON
    // response. Disable empty pings so a hung decoder cannot reset the timer.
    stream: true,
    stream_options: { include_usage: true },
    return_progress: true,
    sse_ping_interval: -1,
    temperature: number(body.temperature, 0.7),
    top_p: number(body.top_p, 0.95),
    top_k: number(body.top_k, 40),
    min_p: number(body.min_p, 0.05),
    repeat_penalty: number(body.repeat_penalty, 1.1),
    frequency_penalty: number(body.frequency_penalty, 0),
    presence_penalty: number(body.presence_penalty, 0),
    seed: Number.isInteger(Number(body.seed)) ? Number(body.seed) : undefined,
    stop: Array.isArray(body.stop) ? body.stop : (body.stop ? [body.stop] : undefined),
  };
}

// Inactivity timeout, never a total time limit on processing a large prompt
// or generating a long reply. A closed browser request cancels the same slot.
export async function relayChat(res, { payload, port, stream, webSources = [], signal, idleMs = 15 * 60_000 }) {
  const data = JSON.stringify(payload);
  let timeoutError;
  let heartbeat;
  try {
    const upstream = await new Promise((resolve, reject) => {
      const req = http.request({
        hostname: "127.0.0.1", port, path: "/v1/chat/completions", method: "POST",
        headers: { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(data) },
        agent, signal,
      }, resolve);
      req.setTimeout(idleMs, () => {
        timeoutError = failure(504, "The text model stopped responding. Try again or reload the model.");
        req.destroy(timeoutError);
      });
      req.on("error", reject);
      req.end(data);
    });
    if (upstream.statusCode < 200 || upstream.statusCode >= 300) {
      upstream.setEncoding("utf8");
      let text = "";
      for await (const chunk of upstream) text += chunk;
      let error;
      try { error = JSON.parse(text).error; } catch {}
      if (error) throw Object.assign(chatError(error), { statusCode: upstream.statusCode });
      throw failure(upstream.statusCode, `Text backend returned HTTP ${upstream.statusCode}`);
    }

    res.setHeader("Cache-Control", "no-cache, no-transform");
    res.setHeader("X-Accel-Buffering", "no");
    if (stream) {
      res.writeHead(200, { "Content-Type": "text/event-stream; charset=utf-8", "X-Content-Type-Options": "nosniff" });
      res.socket?.setNoDelay(true);
      res.flushHeaders();
      if (webSources.length) res.write(`event: web_sources\ndata: ${JSON.stringify({ sources: webSources })}\n\n`);
      for await (const chunk of upstream) {
        if (!res.write(chunk)) await once(res, "drain", { signal });
      }
      res.end();
      return;
    }

    // Leading JSON whitespace keeps long-running single-response clients
    // connected without buffering the response in an intermediary.
    res.setHeader("Content-Type", "application/json");
    res.setHeader("Access-Control-Allow-Origin", "*");
    heartbeat = setInterval(() => res.write(" "), 30_000);
    const metadata = {};
    const { content, reasoningContent, usage, timings, finishReason } = await readChatStream(upstream, { metadata });
    const message = { role: "assistant", content };
    if (reasoningContent) message.reasoning_content = reasoningContent;
    res.end(JSON.stringify({
      ...metadata, object: "chat.completion",
      choices: [{ index: 0, message, finish_reason: finishReason }], usage, timings,
      ...(webSources.length && { web_sources: webSources }),
    }));
  } catch (err) {
    throw timeoutError || err;
  } finally {
    clearInterval(heartbeat);
  }
}
