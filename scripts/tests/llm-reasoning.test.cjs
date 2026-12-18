const test = require("node:test");
const assert = require("node:assert/strict");
const { pathToFileURL } = require("node:url");
const path = require("node:path");
const { reasoningBudget, reasoningCapabilities, reasoningFields } = require("../server/llm-reasoning.cjs");

const qwen = {
  chat_template: "{% if enable_thinking %}...",
  chat_template_caps: {
    supports_reasoning_effort: true,
    reasoning_effort_levels: ["low", "high", "xhigh"],
    reasoning_effort_rejected: ["minimal", "medium", "max"],
  },
};

test("a Qwen4 template exposes only its supported levels and keeps the old Think preference", () => {
  const settings = reasoningCapabilities(qwen);
  assert.deepEqual(settings.reasoningLevels, ["off", "low", "high", "xhigh"]);
  assert.equal(settings.defaultReasoningEffort, "off");
  assert.equal(reasoningCapabilities(qwen, true).defaultReasoningEffort, "high");
  assert.deepEqual(reasoningFields(settings), { reasoning_effort: "none" });
  for (const invalid of ["medium", "minimal", "max", "on", "HIGH", 4, ["low"]]) {
    assert.throws(() => reasoningFields(settings, invalid), { code: "INVALID_LAUNCH", statusCode: 400 });
  }
});

test("Unlimited is the default and budgets only affect messages with thinking enabled", () => {
  const settings = { ...reasoningCapabilities(qwen), supportsReasoningBudget: true };
  assert.equal(reasoningBudget(), -1);
  assert.deepEqual(reasoningFields(settings, "high"), { reasoning_effort: "high", reasoning_budget_tokens: -1 });
  settings.reasoningBudget = 128;
  for (const effort of ["low", "high", "xhigh"]) {
    assert.deepEqual(reasoningFields(settings, effort), { reasoning_effort: effort, reasoning_budget_tokens: 128 });
  }
  assert.deepEqual(reasoningFields(settings, "off"), { reasoning_effort: "none" });
  assert.deepEqual(reasoningFields({ ...settings, supportsReasoningBudget: false }, "low"), { reasoning_effort: "low" });
  assert.equal(reasoningBudget(1), 1);
  for (const value of [-2, 0, 1.1, "32", null, true, Infinity, NaN, 2147483648]) {
    assert.throws(() => reasoningBudget(value), { statusCode: 400 });
  }
});

test("binary thinking templates support on and off without fabricated effort levels", () => {
  const settings = reasoningCapabilities({ chat_template: "{% if enable_thinking is defined %}" });
  assert.deepEqual(settings.reasoningLevels, ["off", "on"]);
  assert.deepEqual(reasoningFields(settings, "on"), { chat_template_kwargs: { enable_thinking: true } });
  assert.deepEqual(reasoningFields(settings, "off"), { reasoning_effort: "none" });
  assert.throws(() => reasoningFields(settings, "high"));
});

test("plain models stay usable without a template and do not inherit another model's levels", () => {
  for (const props of [null, {}, { chat_template: "plain", chat_template_caps: {} }]) {
    const settings = reasoningCapabilities(props, true);
    assert.deepEqual(settings.reasoningLevels, []);
    assert.equal(settings.supportsThinking, false);
    assert.deepEqual(reasoningFields(settings), {});
    assert.throws(() => reasoningFields(settings, "low"));
  }
});

test("declared off switch, unsupported options, duplicates and mandatory thinking are distinguished", () => {
  const settings = reasoningCapabilities({ chat_template_caps: {
    reasoning_effort_levels: ["off", "low", "medium", "low", "high", null, "bad value"],
    reasoning_effort_rejected: ["medium"],
  } });
  assert.deepEqual(settings.reasoningLevels, ["off", "low", "high"]);
  assert.deepEqual(reasoningFields(settings, "off"), { reasoning_effort: "off" });
  const mandatory = reasoningCapabilities({ chat_template_caps: { reasoning_effort_levels: ["low", "high"] } });
  assert.deepEqual(mandatory.reasoningLevels, ["low", "high"]);
  assert.throws(() => reasoningFields(mandatory, "off"));
});

test("the UI passes effort on chat requests and saves the budget separately from launch settings", async t => {
  const api = await import(pathToFileURL(path.resolve(__dirname, "../../app/frontend/src/services/api.js")).href);
  const calls = [];
  t.mock.method(globalThis, "fetch", async (url, options) => {
    const body = JSON.parse(options.body);
    calls.push({ url, body });
    if (body.stream) return new Response('data: {"choices":[{"delta":{"content":"OK"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n');
    return new Response('{"ok":true,"choices":[{"message":{"content":"OK"}}]}');
  });
  await api.saveModelProfile("a.gguf", { threads: 4 }, { mode: "auto" }, 512);
  await api.chatWithLlm([], { maxTokens: 100, reasoningEffort: "low" });
  await api.streamChatWithLlm([], { maxTokens: 100, reasoningEffort: "off" });
  await api.saveModelProfile("a.gguf", {}, { mode: "global" }, -1);
  assert.deepEqual(calls.map(c => c.url), ["/api/llm/model-settings", "/api/llm/chat", "/api/llm/chat", "/api/llm/model-settings"]);
  assert.deepEqual(calls[0].body, { model: "a.gguf", globals: { threads: 4 }, profile: { mode: "auto" }, reasoningBudget: 512 });
  assert.equal(calls[1].body.reasoning_effort, "low");
  assert.equal(calls[2].body.reasoning_effort, "off");
  assert.equal(calls[2].body.max_tokens, 100);
  assert.equal(calls[3].body.reasoningBudget, -1);
});
