const test = require("node:test");
const assert = require("node:assert/strict");
const { resolveSettings } = require("../server/llm-launch.cjs");
const picker = import("../../app/frontend/src/utils/contextSize.js");

test("context presets use exact binary token counts accepted by the launcher", async () => {
  const { CONTEXT_PRESETS, contextChoice, contextTokens, tokenCount } = await picker;
  assert.deepEqual(CONTEXT_PRESETS.map(p => [p.label, p.tokens]), [
    ["8K", 8192], ["16K", 16384], ["32K", 32768], ["64K", 65536],
    ["128K", 131072], ["256K", 262144], ["512K", 524288], ["1M", 1048576],
  ]);
  for (const { label, tokens } of CONTEXT_PRESETS) {
    assert.equal(contextChoice(tokens), label);
    assert.equal(resolveSettings({ contextSize: contextTokens(tokens) }).contextSize, tokens);
  }
  assert.equal(tokenCount(1048576), "1,048,576");
});

test("manual context keeps the draft editable and preserves legacy and unaligned values", async () => {
  const { contextChoice, contextTokens } = await picker;
  for (const n of [512, 2048, 4096, 65537, 1048575]) {
    assert.equal(contextChoice(n), "custom");
    assert.equal(contextTokens(n), n);
  }
  for (const text of ["512", "8192", "65537", "1048576"]) {
    assert.equal(contextChoice(text), "custom");
    assert.equal(contextTokens(text), Number(text));
  }
  assert.equal(contextChoice(contextTokens("8192")), "8K");
});

test("invalid manual values cannot become Auto, inherited settings or launch arguments", async () => {
  const { contextTokens, contextProfile } = await picker;
  for (const value of ["", "0", " ", "511", "512.5", "1e4", "8K", "1,024", "1048577", -1, 511, 512.5, NaN, null]) {
    assert.equal(contextTokens(value), null);
    assert.equal(contextProfile({ mode: "custom", overrides: { contextSize: value } }), null);
  }
});

test("model context distinguishes inherited settings, explicit Auto and a manual override", async () => {
  const { contextChoice, contextProfile } = await picker;
  const globals = { contextSize: 65537 };
  const draft = { mode: "custom", overrides: { threads: 5 }, extraArgs: "--no-warmup" };
  assert.equal(contextChoice(undefined), "global");
  assert.equal(resolveSettings(globals, contextProfile(draft)).contextSize, 65537);
  draft.overrides.contextSize = 0;
  assert.equal(contextChoice(0), "auto");
  assert.equal(resolveSettings(globals, contextProfile(draft)).contextSize, 0);
  draft.overrides.contextSize = "98765";
  const profile = contextProfile(draft);
  assert.deepEqual(profile, { ...draft, overrides: { threads: 5, contextSize: 98765 } });
  assert.equal(resolveSettings(globals, profile).contextSize, 98765);
  assert.equal(draft.overrides.contextSize, "98765");
  draft.overrides.contextSize = "";
  for (const mode of ["global", "auto"]) {
    assert.deepEqual(contextProfile({ ...draft, mode }), { mode });
  }
});
