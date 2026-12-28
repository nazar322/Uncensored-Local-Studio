const test = require("node:test");
const assert = require("node:assert/strict");
const { planContext, nextLowerContext, recordActualContext } = require("../server/llm-context.cjs");
const { resolveSettings } = require("../server/llm-launch.cjs");
const { parseNvidiaSmi, parseLlamaDeviceList, backendGpus, deviceMemory } = require("../server/gpu.cjs");

const MiB = 1024 ** 2, GiB = 1024 ** 3;
const memory = { freeRamBytes: 10 * GiB, freeVramBytes: 7 * GiB };
const defaults = resolveSettings({});
const q4 = {
  architecture: "qwen4exp", sizeBytes: 24229947872, engramBytes: 11520258048,
  fields: {
    context_length: 1048576, block_count: 41, nextn_predict_layers: 1, embedding_length: 2048,
    "attention.head_count": 16, "attention.head_count_kv": 2,
    "attention.key_length": 256, "attention.value_length": 256,
    "attention.indexer.key_length": 128,
    "attention.recurrent_layers": Array.from({ length: 41 }, (_, i) => i < 40 && (i + 1) % 4 !== 0),
    "attention.compress_ratios": Array.from({ length: 41 }, (_, i) => (i + 1) % 4 ? 0 : 4),
    "ssm.conv_kernel": 4, "ssm.group_count": 16, "ssm.state_size": 128, "ssm.inner_size": 4096,
    "ple.layers": [1], "ple.ngram_size": 3, "ple.conv_kernel": 4, "hyper_connection.count": 4,
  },
};
const dense = {
  architecture: "llama", sizeBytes: 4 * GiB,
  fields: { context_length: 131072, block_count: 32, embedding_length: 4096,
    "attention.head_count": 32, "attention.head_count_kv": 8 },
};
const plan = (model, overrides = {}, hw = memory, extra = []) =>
  planContext(model, { ...defaults, engramOnDemand: model === q4, ...overrides }, hw, extra);

// Reference sizes from b13415 llama-fit-params --fit-print on, one sequence.
test("Qwen4 charges the attention layers, pooled key index and recurrent state, excluding the draft block", () => {
  const p = plan(q4, { contextSize: 131072 });
  assert.equal(p.tokens, 131072);
  assert.equal(p.nativeTokens, 1048576);
  assert.equal(p.modelBytes, q4.sizeBytes - q4.engramBytes);
  assert.deepEqual(p.cache, {
    attentionLayers: 10, recurrentLayers: 30, keyBytes: 680 * MiB, valueBytes: 680 * MiB,
    indexerBytes: 340 * MiB, kvCacheBytes: 1700 * MiB, recurrentBytes: 63.09375 * MiB,
  });
  for (const [k, v, expected] of [["q4_0", "q8_0", 610], ["q8_0", "q8_0", 850], ["f16", "f16", 1600]]) {
    const { cache } = plan(q4, { contextSize: 65536, cacheTypeK: k, cacheTypeV: v });
    assert.equal(cache.kvCacheBytes, expected * MiB);
    assert.equal(cache.recurrentBytes, p.cache.recurrentBytes);
  }
});

test("Vultr 2 × A16, Qwen4-35B-A3B BF16, resident Engram, 256K F16 KV (metadata only)", () => {
  // https://huggingface.co/unsloth/Qwen4-35B-A3B-GGUF/tree/400b911/BF16
  // All three shards already include the 128 × 160003584 BF16 Engram table.
  const bf16 = { ...q4, sizeBytes: 36113704416 + 35736365888 + 40960917696, engramBytes: 128 * 160003584 * 2 };
  const settings = { contextSize: 262144, cacheTypeK: "f16", cacheTypeV: "f16", lazyMode: "off", engramOnDemand: false };
  const physical = parseNvidiaSmi([0, 1].map(i =>
    i + ", GPU-a16-" + i + ", NVIDIA A16, 16384, 384, 15872, 0, 45").join("\n"));
  const devices = parseLlamaDeviceList([0, 1].map(i =>
    "CUDA" + i + ": NVIDIA A16 (16384 MiB, 15872 MiB free)").join("\n"));
  const gpus = backendGpus({ key: "cuda", devices }, physical, {});
  // Assume 8 GiB of the 120 GiB host and 512 MiB of each GPU are already in use.
  const hw = { freeRamBytes: 112 * GiB, ...deviceMemory(gpus, "linux") };
  const p = plan(bf16, settings, hw);
  assert.equal(p.modelBytes, 112810988000);
  assert.equal(p.residentEngramBytes, 40960917504);
  assert.equal(p.engramBytes, 0);
  assert.equal(p.freeVramBytes, 31 * GiB);
  assert.deepEqual(p.gpuMemory.map(g => g.usableBytes), [14.5 * GiB, 14.5 * GiB]);
  assert.equal(p.tokens, 262144);
  assert.equal(p.automaticTokens, 393216);
  assert.equal(p.cache.keyBytes, 2560 * MiB);
  assert.equal(p.cache.valueBytes, 2560 * MiB);
  assert.equal(p.cache.indexerBytes, 1280 * MiB);
  assert.equal(p.cache.kvCacheBytes, 6400 * MiB);
  assert.equal(p.cache.recurrentBytes, 63.09375 * MiB);
  assert.equal(p.modelBytes + p.cache.kvCacheBytes + p.cache.recurrentBytes, 119588032992);
  assert.deepEqual(p.warnings, []);
  assert(plan(bf16, settings, { ...hw, freeRamBytes: 80 * GiB }).warnings.length);
  assert(plan(bf16, { ...settings, gpuLayers: 40 }, hw).warnings.length);
  const single = plan(bf16, settings, { ...hw, ...deviceMemory(gpus.slice(0, 1), "linux") });
  assert(single.automaticTokens < p.tokens);
});

test("Qwen3.5 uses full_attention_interval without an explicit recurrent mask", () => {
  const model = { architecture: "qwen35", sizeBytes: 7087550080, fields: {
    context_length: 262144, block_count: 33, nextn_predict_layers: 1, full_attention_interval: 4,
    "attention.head_count_kv": 4, "attention.key_length": 256, "attention.value_length": 256,
    "ssm.conv_kernel": 4, "ssm.group_count": 16, "ssm.state_size": 128, "ssm.inner_size": 4096,
  } };
  const { cache } = plan(model, { contextSize: 65536 });
  assert.equal(cache.attentionLayers, 8);
  assert.equal(cache.kvCacheBytes, 1088 * MiB);
  assert.equal(cache.indexerBytes, 0);
  assert.equal(cache.recurrentBytes, 50.25 * MiB);
});

test("dense GQA uses the head dimension, per-layer KV heads and the separate K and V widths", () => {
  const { cache } = plan(dense, { contextSize: 65536, cacheTypeK: "f16", cacheTypeV: "q8_0" });
  assert.equal(cache.keyBytes, 4096 * MiB);
  assert.equal(cache.valueBytes, 2176 * MiB);
  const variable = { ...dense, fields: { ...dense.fields, block_count: 2,
    "attention.head_count_kv": [1, 4], "attention.value_length": 64 } };
  const mixed = plan(variable, { contextSize: 512, cacheTypeK: "q4_0", cacheTypeV: "f16" });
  assert.equal(mixed.cache.keyBytes, 5 * 128 / 32 * 18 * 512);
  assert.equal(mixed.cache.valueBytes, 5 * 64 * 2 * 512);
  assert.equal(mixed.cache.recurrentBytes, 0);
});

test("Auto considers free RAM, VRAM, GPU placement, quantization, projector and on-demand reads", () => {
  const p = plan(q4);
  assert(p.tokens > 32768 && p.tokens <= p.nativeTokens);
  assert.equal(p.requestedTokens, 0);
  assert.equal(p.automaticTokens, p.tokens);
  assert(plan(q4, {}, { ...memory, freeRamBytes: 8 * GiB }).tokens < p.tokens);
  assert(plan(q4, {}, { ...memory, freeVramBytes: 5 * GiB }).tokens < p.tokens);
  assert(plan(q4, { gpuLayers: 0 }).tokens < p.tokens);
  assert(plan(q4, { cacheTypeK: "f16", cacheTypeV: "f16" }).tokens < p.tokens);
  assert(plan(q4, {}, memory, ["--fit-target", "2048"]).tokens < p.tokens);
  const resident = plan(q4, { engramOnDemand: false });
  assert.equal(resident.modelBytes, q4.sizeBytes);
  assert(resident.tokens < p.tokens && resident.warnings.length);
  assert(plan({ ...q4, projectorBytes: GiB }, { engramOnDemand: true }).tokens < p.tokens);
  assert(plan(q4, { loadProfile: "safe" }).tokens <= 4096);
});

test("CPU KV offload, fixed placement and unknown GPU memory have distinct budgets", () => {
  const gpu = plan(dense, { gpuLayers: 32 });
  const cpu = plan(dense, { gpuLayers: 32 }, memory, ["--no-kv-offload"]);
  assert(cpu.tokens > gpu.tokens);
  const noGpu = plan(dense, {}, { ...memory, freeVramBytes: null });
  assert.equal(noGpu.tokens, plan(dense, { gpuLayers: 0 }).tokens);
  assert(noGpu.warnings.some(msg => /GPU/.test(msg)));
  const full = plan(dense, {}, { ...memory, freeVramBytes: 0 });
  assert.equal(full.tokens, noGpu.tokens);
  assert(full.warnings.some(msg => /No free GPU/.test(msg)));
  const shared = plan(dense, {}, { ...memory, sharedMemory: true });
  assert.equal(shared.cacheBudgetBytes, noGpu.cacheBudgetBytes);
});

test("Auto stays monotonic as the GPU gains enough free memory for all weights", () => {
  let previous = 0;
  for (let free = 4 * GiB; free <= 8 * GiB; free += 256 * MiB) {
    const current = plan(dense, {}, { ...memory, freeVramBytes: free });
    assert(current.tokens >= previous);
    previous = current.tokens;
  }
});

test("Auto respects native limits and missing metadata while explicit contexts remain visible with warnings", () => {
  const small = { ...dense, fields: { ...dense.fields, context_length: 8192 } };
  assert.equal(plan(small).tokens, 8192);
  const explicit = plan(small, { contextSize: 1048576 });
  assert.equal(explicit.tokens, 1048576);
  assert(explicit.warnings.some(msg => /native/.test(msg)));
  assert(explicit.warnings.some(msg => /memory/.test(msg)));
  for (const fields of [{}, { ...dense.fields, block_count: 1e9 }, { ...dense.fields, "attention.head_count": 0 }]) {
    const p = plan({ ...dense, fields });
    assert.equal(p.cache, null);
    assert(p.tokens <= 4096 && p.warnings.length);
  }
});

test("multiple slots split the context and duplicate recurrent state without multiplying the KV budget", () => {
  const p = plan(q4, { contextSize: 262144, parallelSlots: 2 });
  const single = plan(q4, { contextSize: 262144 });
  assert.equal(p.slotTokens, 131072);
  assert.equal(p.cache.kvCacheBytes, single.cache.kvCacheBytes);
  assert.equal(p.cache.recurrentBytes, single.cache.recurrentBytes * 2);
  const settings = { contextPlan: p };
  recordActualContext(settings, 131072);
  assert.equal(settings.contextSize, 131072);
  assert.equal(p.allocatedTokens, 262144);
  recordActualContext(settings, 65536);
  assert.equal(p.allocatedTokens, 131072);
  assert.equal(p.cache.kvCacheBytes, single.cache.kvCacheBytes / 2);
  const uneven = plan(q4, { contextSize: 4096, parallelSlots: 3 });
  assert.equal(uneven.slotTokens, 1536);
  assert.equal(uneven.allocatedTokens, 4608);
  const shared = plan(q4, { contextSize: 4096, parallelSlots: 2 }, memory, ["--kv-unified"]);
  assert.equal(shared.slotTokens, 4096);
  recordActualContext({ contextPlan: shared }, 4096);
  assert.equal(shared.allocatedTokens, 4096);
});

test("the native limit applies per slot and a capped slot can still reserve a larger cache", () => {
  const small = { ...dense, fields: { ...dense.fields, context_length: 8192 } };
  const fits = plan(small, { contextSize: 16384, parallelSlots: 2 });
  assert.equal(fits.slotTokens, 8192);
  assert(!fits.warnings.some(w => w.includes("native")));
  const capped = plan(small, { contextSize: 65536, parallelSlots: 2 });
  assert.equal(capped.slotTokens, 8192);
  assert(capped.warnings.some(w => w.includes("native")));
  recordActualContext({ contextPlan: capped }, 8192);
  assert.equal(capped.allocatedTokens, 65536);
});

test("manual launches retain exact argv size while the runtime reports the fitted, padded context", () => {
  const p = plan(q4, { contextSize: 65537 });
  assert.equal(p.tokens, 65537);
  assert.equal(p.allocatedTokens, 65792);
  const settings = { contextSize: p.tokens, contextPlan: p };
  recordActualContext(settings, 65792);
  assert.equal(settings.contextSize, 65792);
  assert.equal(p.warnings.length, 0);
  recordActualContext(settings, 32768);
  assert.equal(p.tokens, 65537);
  assert.equal(p.actualTokens, 32768);
  assert.equal(p.cache.kvCacheBytes, 425 * MiB);
  assert.equal(p.cache.recurrentBytes, 63.09375 * MiB);
  assert(p.warnings.length);
  assert.equal(nextLowerContext(1048576), 786432);
  assert.equal(nextLowerContext(131072), 98304);
  assert.equal(nextLowerContext(65536), 49152);
  assert.equal(nextLowerContext(512), undefined);
});
