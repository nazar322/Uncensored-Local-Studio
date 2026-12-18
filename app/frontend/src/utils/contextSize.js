export const MIN_CONTEXT = 512;
export const MAX_CONTEXT = 1024 * 1024;
export const CONTEXT_PRESETS = [8, 16, 32, 64, 128, 256, 512, 1024].map(k => ({
  tokens: k * 1024,
  label: k === 1024 ? "1M" : `${k}K`,
}));

export const tokenCount = n => n.toLocaleString("en-US");

// A missing model override inherits global settings. Numeric zero selects
// Auto. A string keeps the manual field open even while typing a preset.
export function contextTokens(draft) {
  if (draft === undefined || draft === 0) return draft;
  if (typeof draft === "string" && !/^\d+$/.test(draft)) return null;
  const tokens = typeof draft === "string" ? Number(draft) : draft;
  return Number.isInteger(tokens) && tokens >= MIN_CONTEXT && tokens <= MAX_CONTEXT ? tokens : null;
}

export function contextChoice(draft) {
  if (draft === undefined) return "global";
  if (draft === 0) return "auto";
  return CONTEXT_PRESETS.find(preset => preset.tokens === draft)?.label ?? "custom";
}

export function contextProfile(draft) {
  if (!draft) return null;
  if (draft.mode !== "custom") return { mode: draft.mode };
  const contextSize = contextTokens(draft.overrides?.contextSize);
  if (contextSize === null) return null;
  if (contextSize === undefined) return draft;
  return { ...draft, overrides: { ...draft.overrides, contextSize } };
}
