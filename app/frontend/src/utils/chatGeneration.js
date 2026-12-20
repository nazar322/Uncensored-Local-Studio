// Only the open chat subscribes to token updates. Keep the latest reply even
// without a subscriber so reopening the chat immediately shows its progress.
export function createChatGeneration(conversationId, promptTokens, initialReply) {
  const controller = new AbortController();
  const listeners = new Set();
  let reply = initialReply;
  let frame = null;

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
      if (frame !== null || !listeners.size) return;
      frame = requestAnimationFrame(() => {
        frame = null;
        listeners.forEach(listener => listener());
      });
    },
    dispose() {
      if (frame !== null) cancelAnimationFrame(frame);
      listeners.clear();
    },
  };
}

const idle = {
  getSnapshot: () => null,
  subscribe: () => () => {},
};

export function generationForChat(generation, conversationId) {
  return generation && generation.conversationId === conversationId ? generation : idle;
}
