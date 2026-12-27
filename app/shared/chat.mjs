// Use the same strict conversion for draft inputs, saved settings and HTTP
// requests. Absence (Unlimited) is handled separately from an invalid value.
export function positiveTokens(value) {
  if (typeof value === "string" && /^\d+$/.test(value)) value = Number(value);
  return Number.isSafeInteger(value) && value > 0 ? value : null;
}

export function requestLimit({ max_tokens, maxTokens }) {
  const value = max_tokens === undefined ? maxTokens : max_tokens;
  return value === undefined ? undefined : positiveTokens(value);
}

export function chatError(error) {
  if (error?.type === "exceed_context_size_error") {
    const counts = error.n_prompt_tokens && error.n_ctx
      ? ` (${error.n_prompt_tokens.toLocaleString("en-US")} input tokens, ${error.n_ctx.toLocaleString("en-US")} total)` : "";
    return Object.assign(new Error(`The prompt fills or exceeds the context window${counts}. Shorten the input, start a new chat or increase Context size.`),
      { contextTokens: error.n_prompt_tokens });
  }
  return new Error(typeof error === "string" ? error : error?.message || "The text model returned a streaming error.");
}

// Both the browser and the studio's non-streaming endpoint consume the same
// llama.cpp SSE protocol. Usage can arrive AFTER the finish_reason event.
export async function readChatStream(stream, { onToken, onProgress, metadata } = {}) {
  const decoder = new TextDecoder();
  let buffer = "";
  let content = "";
  let reasoningContent = "";
  let usage = null;
  let timings = null;
  let finishReason = null;
  let webSources = [];

  const normalizeTextDelta = (value) => {
    if (typeof value === "string") return value;
    if (Array.isArray(value)) {
      return value.map((item) => {
        if (typeof item === "string") return item;
        if (typeof item?.text === "string") return item.text;
        if (typeof item?.content === "string") return item.content;
        return "";
      }).join("");
    }
    if (value && typeof value === "object") {
      if (typeof value.text === "string") return value.text;
      if (typeof value.content === "string") return value.content;
    }
    return "";
  };

  const consumeEvent = (eventText) => {
    const data = eventText
      .split(/\r?\n/)
      .filter((line) => line.startsWith("data:"))
      .map((line) => line.slice(5).trimStart())
      .join("\n")
      .trim();
    if (!data || data === "[DONE]") return data === "[DONE]";

    const eventName = eventText
      .split(/\r?\n/)
      .find((line) => line.startsWith("event:"))
      ?.slice(6)
      .trim();
    let parsed;
    try {
      parsed = JSON.parse(data);
    } catch (err) {
      throw new Error("The text model returned invalid stream data.", { cause: err });
    }
    if (parsed.error) throw chatError(parsed.error);
    if (parsed.prompt_progress) onProgress?.(parsed.prompt_progress);
    if (metadata && !metadata.id && parsed.id) {
      for (const key of ["id", "created", "model", "system_fingerprint"]) metadata[key] = parsed[key];
    }
    if (eventName === "web_sources") {
      webSources = parsed.sources || [];
      return false;
    }
    const choice = parsed.choices?.[0];
    const token = normalizeTextDelta(
      choice?.delta?.content ??
      choice?.message?.content ??
      choice?.text ??
      parsed.content ??
      parsed.response
    );
    const reasoningToken = normalizeTextDelta(
      choice?.delta?.reasoning_content ??
      choice?.delta?.reasoning ??
      choice?.delta?.thinking ??
      choice?.message?.reasoning_content ??
      parsed.reasoning_content
    );
    if (choice?.finish_reason) finishReason = choice.finish_reason;

    if (token || reasoningToken) {
      content += token;
      reasoningContent += reasoningToken;
      onToken?.(token, content, reasoningToken, reasoningContent);
    }
    if (parsed.usage) usage = parsed.usage;
    if (parsed.timings) timings = parsed.timings;
    return false;
  };

  let finished = false;
  for await (const chunk of stream) {
    const events = (buffer + decoder.decode(chunk, { stream: true })).split(/\r?\n\r?\n/);
    buffer = events.pop();
    if (events.some(consumeEvent)) {
      finished = true;
      break;
    }
  }
  if (!finished) {
    buffer += decoder.decode();
    if (buffer.trim()) finished = consumeEvent(buffer);
  }
  if (!finished && !finishReason) throw new Error("The text model disconnected before finishing the response.");
  if (!content && !reasoningContent && !finishReason) throw new Error("The text model returned an empty streamed response.");
  return { content, reasoningContent, usage, timings, finishReason, webSources };
}
