const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const { pathToFileURL } = require("node:url");
const {
  normalizeProfile, resolveSettings, parseTuning, availableTuning, workingProfile, commandText,
} = require("../server/llm-launch.cjs");
const { ggufLoadOptions } = require("../server/gguf.cjs");

test("parallel slots are validated and inherited in automatic and custom profiles", () => {
  assert.equal(resolveSettings({}).parallelSlots, 1);
  const globals = { parallelSlots: 3 };
  assert.equal(resolveSettings(globals, { mode: "auto" }).parallelSlots, 3);
  const custom = resolveSettings(globals, { mode: "custom", overrides: { parallelSlots: 16 } });
  assert.equal(workingProfile({ ...custom, backendKey: "cpu" }).overrides.parallelSlots, 16);
  for (const parallelSlots of [0, 17, 2.5, "2", true]) {
    assert.throws(() => resolveSettings({ parallelSlots }), { code: "INVALID_LAUNCH" });
    assert.throws(() => normalizeProfile({ mode: "custom", overrides: { parallelSlots } }), { code: "INVALID_LAUNCH" });
  }
  assert.throws(() => parseTuning("--parallel 2", () => true));
});

test("global, automatic and per-model settings resolve independently without leaking chat data", () => {
  const global = { contextSize: 2048, gpuLayers: 12, preferredBackend: "cpu", cacheTypeK: "q4_0", threads: 2, systemPrompt: "private" };
  const own = { mode: "custom", overrides: { threads: 5, gpuLayers: 0, flashAttn: false }, extraArgs: "--no-warmup" };
  const custom = resolveSettings(global, own);
  assert.equal(custom.threads, 5);
  assert.equal(custom.gpuLayers, 0);
  assert.equal(custom.flashAttn, false);
  assert.equal(custom.cacheTypeK, "q4_0");
  assert.equal(custom.systemPrompt, undefined);
  const inherited = resolveSettings(global);
  assert.equal(inherited.threads, 2);
  assert.equal(inherited.extraArgs, "");
  assert.equal(inherited.flashAttn, true);
  const auto = resolveSettings(global, { ...own, mode: "auto" });
  assert.equal(auto.contextSize, 0);
  assert.equal(auto.gpuLayers, -1);
  assert.equal(auto.preferredBackend, "auto");
  assert.equal(auto.extraArgs, "");
  assert.deepEqual(normalizeProfile({ ...own, mode: "global" }), { mode: "global" });
});

test("a known-good launch restores resolved values when global settings change", () => {
  const old = resolveSettings({ threads: 4 }, { mode: "custom", overrides: { batchSize: 128 }, extraArgs: "--no-repack" });
  const restored = workingProfile({ ...old, contextSize: 4096, backendKey: "cuda" });
  const next = resolveSettings({ threads: 20, batchSize: 512 }, restored);
  assert.equal(next.threads, 4);
  assert.equal(next.preferredBackend, "cuda");
  assert.equal(next.contextSize, 4096);
  assert.equal(next.batchSize, 128);
  assert.equal(next.extraArgs, "--no-repack");
});

test("resolved launch snapshots validate inherited fields and keep thinking independent", () => {
  const settings = resolveSettings({ enableThinking: true }, { mode: "auto" });
  const effective = { ...settings, contextSize: 4096, backendKey: "cuda" };
  assert.equal(settings.enableThinking, true);
  assert.equal(resolveSettings({ enableThinking: false }, workingProfile(effective)).enableThinking, false);
  assert.throws(() => workingProfile({ ...effective, cacheTypeK: "invalid" }), { code: "INVALID_LAUNCH" });
});

test("global, custom and restored contexts support up to 1M without silent clamping", () => {
  for (const contextSize of [0, 512, 4096, 32769, 65536, 131072, 1048576]) {
    const settings = resolveSettings({ contextSize });
    assert.equal(settings.contextSize, contextSize);
    const profile = workingProfile({ ...settings, backendKey: "cuda" });
    assert.equal(resolveSettings({}, profile).contextSize, contextSize);
  }
  for (const contextSize of [-1, 511, "8192", 512.5, 1048577, NaN, Infinity]) {
    assert.throws(() => resolveSettings({ contextSize }), { code: "INVALID_LAUNCH" });
    assert.throws(() => normalizeProfile({ mode: "custom", overrides: { contextSize } }), { code: "INVALID_LAUNCH" });
  }
});

test("invalid fields cannot replace managed settings", () => {
  for (const overrides of [{ model: "other" }, { threads: 0 }, { threads: 2.5 },
    { lazyMode: "never" }, { mmap: "false" }, { gpuLayers: -2 }, { cacheTypeV: "bad" }, { port: 1 }]) {
    assert.throws(() => normalizeProfile({ mode: "custom", overrides }), { code: "INVALID_LAUNCH" });
  }
  assert.throws(() => normalizeProfile({ mode: "invalid" }));
});

test("advanced tuning permits installed flags, validates values and rejects conflicts", () => {
  const supports = flag => flag !== "--no-repack";
  assert.deepEqual(parseTuning('--fit-target 1024,512\n--threads-batch="4" --no-warmup', supports),
    ["--fit-target", "1024,512", "--threads-batch", "4", "--no-warmup"]);
  assert(!availableTuning(supports).some(arg => arg.startsWith("--no-repack")));
  for (const args of ["--fit-target", "--threads-batch -1", "--no-warmup=1", "--no-repack", "--threads 8",
    "--fit-target 512 --fit-target 800", "--cpu-moe --n-cpu-moe 2", "--model C:\\other.gguf", "--host 0.0.0.0",
    "--port=1", "--no-host ; dir", "--rope-scaling unknown", "--cache-ram 0 && echo"]) {
    assert.throws(() => parseTuning(args, supports), { code: "INVALID_LAUNCH" });
  }
  assert.throws(() => parseTuning("--no-warmup", supports, ["--no-warmup"]));
});

test("explicit in-memory Engram overrides the default lazy mode", () => {
  const memory = ggufLoadOptions("qwen4exp", { mmap: true, lazyMode: "off" }, () => true);
  assert.deepEqual(memory.args, ["--load-mode", "mmap", "--lazy-mode", "off"]);
  assert.equal(memory.engramOnDemand, false);
});

test("preview quotes paths and preserves exact argv for PowerShell and POSIX shells", () => {
  assert.equal(commandText("C:\\Program Files\\llama.exe", ["--model", "Jim's model.gguf"], true),
    "& 'C:\\Program Files\\llama.exe' --model 'Jim''s model.gguf'");
  assert.equal(commandText("/bin/llama", ["--model", "a $b.gguf"], false), "/bin/llama --model 'a $b.gguf'");
});

test("preview, save and start send the same launch settings without global chat contents", async t => {
  const api = await import(pathToFileURL(path.resolve(__dirname, "../../app/frontend/src/services/api.js")).href);
  const calls = [];
  t.mock.method(globalThis, "fetch", async (url, options) => {
    calls.push(JSON.parse(options.body));
    return new Response('{"ok":true}');
  });
  const globals = { contextSize: 0, parallelSlots: 2, gpuLayers: -1, mmap: true, cacheTypeK: "q8_0", flashAttn: false, batchSize: 128 };
  const options = { ...globals, systemPrompt: "private", temperature: 0.8 };
  const profile = { mode: "global" };
  await api.previewLlm("m.gguf", options, profile);
  await api.saveModelProfile("m.gguf", options, profile);
  await api.startLlm("m.gguf", options);
  assert.deepEqual(calls[0].globals, globals);
  assert.deepEqual(calls[0], calls[1]);
  assert.deepEqual(calls[2], { model: "m.gguf", ...globals });
});
