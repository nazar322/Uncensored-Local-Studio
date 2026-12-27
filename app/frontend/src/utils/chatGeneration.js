// Rendering threshold only. The complete text stays in the snapshot.
export const LONG_MESSAGE_CHARS = 16_000;

// Only the open chat subscribes to token updates. Keep the latest reply even
// without a subscriber so reopening the chat immediately shows its progress.
export function createChatGeneration(conversationId, promptTokens, initialReply) {
  const controller = new AbortController();
  const listeners = new Set();
  let reply = initialReply;
  let frame = null;
  let timer = null;
  function scheduleFrame() {
    timer = null;
    frame = requestAnimationFrame(() => {
      frame = null;
      listeners.forEach(listener => listener());
    });
  }

  return {
    conversationId,
    promptTokens,
    signal: controller.signal,
    stop: () => controller.abort("stop"),
    discard: () => controller.abort(),
    // An explicit Stop keeps the latest tokens, even before the next frame.
    // Clearing or deleting the conversation must never write it back.
    getStoppedReply() {
      if (controller.signal.reason !== "stop" || (!reply.content && !reply.reasoning)) return null;
      return {
        ...reply,
        generationStats: { ...reply.generationStats, status: "complete" },
      };
    },
    getSnapshot: () => reply,
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    update(nextReply) {
      reply = nextReply;
      if (frame !== null || timer !== null || !listeners.size) return;
      // Keep every delta for Stop, but limit layout of very long messages.
      if ((reply.content?.length || 0) + (reply.reasoning?.length || 0) > LONG_MESSAGE_CHARS) {
        timer = setTimeout(scheduleFrame, 100);
      } else scheduleFrame();
    },
    dispose() {
      if (frame !== null) cancelAnimationFrame(frame);
      clearTimeout(timer);
      listeners.clear();
    },
  };
}

// llama.cpp reports both kinds of exhaustion as "length". Its usage includes
// template tokens, cached prompt tokens and any hidden reasoning.
export function completionStats(response, { promptTokens, streamedTokens, contextSize, maxTokens }) {
  const tokens = response.usage?.completion_tokens ?? response.timings?.predicted_n ?? streamedTokens;
  const contextTokens = response.usage?.total_tokens ?? (response.usage?.prompt_tokens ?? promptTokens) + tokens;
  const finishReason = response.finishReason || null;
  const truncated = finishReason === "length";
  const contextFull = truncated && (maxTokens == null || tokens < maxTokens ||
    (contextSize > 0 && response.usage?.total_tokens >= contextSize));
  return { tokens, contextTokens, finishReason, truncated, contextFull };
}

const idle = {
  getSnapshot: () => null,
  subscribe: () => () => {},
};

export function generationForChat(generation, conversationId) {
  return generation && generation.conversationId === conversationId ? generation : idle;
}
