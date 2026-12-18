const { invalid } = require("./llm-launch.cjs");

function reasoningBudget(value = -1) {
  if (!Number.isInteger(value) || (value !== -1 && value < 1) || value > 2147483647) {
    throw invalid("Choose Unlimited or enter a positive whole number of reasoning tokens.");
  }
  return value;
}

// /props describes the template actually used by llama.cpp, including any
// template overrides. A filename is not a reliable indicator of these levels.
function reasoningCapabilities(props, enabled = false) {
  const caps = props?.chat_template_caps || {};
  const levels = Array.isArray(caps.reasoning_effort_levels) ? caps.reasoning_effort_levels : [];
  const rejected = new Set(Array.isArray(caps.reasoning_effort_rejected) ? caps.reasoning_effort_rejected : []);
  const supported = [...new Set(levels.filter(level => typeof level === "string" &&
    /^[a-z][a-z0-9_-]{0,31}$/.test(level) && !rejected.has(level)))];
  const toggle = caps.supports_enable_thinking === true || /\benable_thinking\b/.test(props?.chat_template || "");
  const off = supported.includes("off") ? "off" : "none";
  const choices = supported.filter(level => level !== "none" && level !== "off");
  if (toggle && !choices.length) choices.push("on");
  if (choices.length && (toggle || supported.includes(off))) choices.unshift("off");
  const defaultEffort = enabled && choices.includes("off")
    ? (choices.includes("high") ? "high" : choices[1]) : choices[0];
  return {
    supportsThinking: choices.length > 0,
    reasoningLevels: choices,
    reasoningOffValue: off,
    defaultReasoningEffort: defaultEffort || null,
  };
}

function reasoningFields(settings, requested) {
  const effort = requested === "none" ? "off" : requested ?? settings.defaultReasoningEffort;
  if (effort == null) return {};
  if (!settings.reasoningLevels?.includes(effort)) {
    throw invalid("This model does not support that reasoning level. Choose a level from the Think menu.");
  }
  if (effort === "off") return { reasoning_effort: settings.reasoningOffValue || "none" };
  const fields = effort === "on"
    ? { chat_template_kwargs: { enable_thinking: true } }
    : { reasoning_effort: effort };
  if (settings.supportsReasoningBudget) {
    fields.reasoning_budget_tokens = reasoningBudget(settings.reasoningBudget);
  }
  return fields;
}

module.exports = { reasoningBudget, reasoningCapabilities, reasoningFields };
