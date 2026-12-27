import { positiveTokens } from "../../../shared/chat.mjs";

export const RESPONSE_PRESETS = [1, 2, 4, 8, 16, 32, 64, 128, 256].map(k => ({
  tokens: k * 1024, label: `${k}K`,
}));

export const unlimitedResponse = { responseTokenMode: "unlimited", maxTokens: null };

// Legacy Auto and missing modes often carry an unused numeric slider value.
// Only a deliberate limit may turn into max_tokens on the wire.
export function responseLimit(settings) {
  if (!["manual", "preset", "custom"].includes(settings?.responseTokenMode)) return undefined;
  return positiveTokens(settings.maxTokens);
}

export function migrateResponseSettings(settings) {
  const maxTokens = responseLimit(settings);
  if (!maxTokens) return unlimitedResponse;
  const preset = settings.responseTokenMode !== "custom" && RESPONSE_PRESETS.some(p => p.tokens === maxTokens);
  return { responseTokenMode: preset ? "preset" : "custom", maxTokens };
}
