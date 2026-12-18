const { MAX_CONTEXT_SIZE } = require("./llm-launch.cjs");

const MiB = 1024 ** 2;
const steps = [1048576, 786432, 524288, 393216, 262144, 196608, 131072, 98304,
  65536, 49152, 32768, 24576, 16384, 12288, 8192, 4096, 2048, 1024, 512];

function nextLowerContext(tokens) {
  return steps.find(step => step < tokens);
}

// b13415 pads a single sequence to 256 cells. Quantized rows contain a
// half-precision scale per block of 32 values in addition to the packed data.
function paddedContext(tokens) {
  return Math.ceil(tokens / 256) * 256;
}

function rowBytes(width, type) {
  if (type === "f16") return width * 2;
  if (width % 32) return NaN;
  return width / 32 * ({ q4_0: 18, q8_0: 34 }[type] ?? NaN);
}

const positive = value => Number.isSafeInteger(value) && value > 0;
const layerValue = (value, i) => Array.isArray(value) ? value[i] : value;

// Single-sequence Gated DeltaNet state in F32. This is a fixed cost, separate
// from the attention cache. PLE has an additional convolution history row.
function recurrentState(fields, count) {
  if (!count) return 0;
  const kernel = fields["ssm.conv_kernel"], inner = fields["ssm.inner_size"];
  const groups = fields["ssm.group_count"], state = fields["ssm.state_size"];
  if (![kernel, inner, groups, state].every(positive)) return null;
  const conv = (kernel - 1) * (inner + 2 * groups * state);
  const ple = fields["ple.layers"]?.length
    ? (fields["ple.conv_kernel"] - 1) * fields["ple.ngram_size"] * fields["hyper_connection.count"] * fields.embedding_length
    : 0;
  const bytes = 4 * (count * (conv + state * inner) + ple);
  return positive(bytes) ? bytes : null;
}

function cacheLayout({ architecture, fields: f }, { cacheTypeK, cacheTypeV }) {
  const draft = f.nextn_predict_layers ?? 0;
  const layers = f.block_count - draft;
  if (!positive(layers) || layers > 2048 || !Number.isInteger(draft) || draft < 0 || f["attention.kv_lora_rank"]) return null;
  const hybrid = ["qwen35", "qwen35moe", "qwen3next", "qwen4exp"].includes(architecture);
  const recurrent = f["attention.recurrent_layers"];
  const interval = f.full_attention_interval ?? (hybrid ? 4 : null);
  if (f["ssm.state_size"] && !recurrent && !positive(interval)) return null;
  const ratios = f["attention.compress_ratios"];
  const pooled = Array.isArray(ratios) ? ratios.some(r => r > 0) : ratios > 0;
  const indexWidth = architecture === "qwen4exp" ? f["attention.indexer.key_length"] * (pooled ? 2 : 1) : 0;
  if (architecture === "qwen4exp" && !positive(indexWidth)) return null;
  let attentionLayers = 0, key = 0, value = 0, indexer = 0;
  for (let i = 0; i < layers; i++) {
    const isRecurrent = recurrent != null ? layerValue(recurrent, i) : (positive(interval) && (i + 1) % interval !== 0);
    if (isRecurrent == null) return null;
    if (isRecurrent) continue;
    const heads = layerValue(f["attention.head_count"], i);
    const kv = layerValue(f["attention.head_count_kv"] ?? f["attention.head_count"], i);
    const k = layerValue(f["attention.key_length"], i) ?? f.embedding_length / heads;
    const v = layerValue(f["attention.value_length"], i) ?? k;
    if (![kv, k, v].every(positive)) return null;
    key += rowBytes(kv * k, cacheTypeK);
    value += rowBytes(kv * v, cacheTypeV);
    // Qwen4 QSA keeps a K-only cache alongside K/V on each attention layer.
    // With pooling enabled each cell stores the raw and pooled index keys.
    indexer += rowBytes(indexWidth, cacheTypeK);
    attentionLayers++;
  }
  const bytesPerToken = key + value + indexer;
  if (!positive(bytesPerToken) || !positive(bytesPerToken * MAX_CONTEXT_SIZE)) return null;
  const recurrentLayers = layers - attentionLayers;
  const recurrentBytes = recurrentState(f, recurrentLayers);
  return { layers, attentionLayers, recurrentLayers, key, value, indexer, bytesPerToken, recurrentBytes };
}

function cacheEstimate(layout, tokens) {
  if (!layout) return null;
  const cells = paddedContext(tokens);
  return {
    attentionLayers: layout.attentionLayers, recurrentLayers: layout.recurrentLayers,
    keyBytes: layout.key * cells, valueBytes: layout.value * cells,
    indexerBytes: layout.indexer * cells, kvCacheBytes: layout.bytesPerToken * cells,
    recurrentBytes: layout.recurrentBytes,
  };
}

// Keep compute buffers, system activity and the GPU fit margin out of the
// cache budget. Placement is an estimate until llama.cpp fits the weights.
function memoryBudget(model, settings, hardware, layout, extra) {
  const { freeRamBytes, freeVramBytes } = hardware;
  const engramBytes = settings.engramOnDemand && model.engramBytes < model.sizeBytes ? model.engramBytes : 0;
  const modelBytes = model.sizeBytes - engramBytes;
  const projectorBytes = model.projectorBytes || 0;
  const ram = Math.max(0, freeRamBytes - 1536 * MiB);
  const gpu = !hardware.sharedMemory && settings.gpuLayers !== 0 && freeVramBytes > 0;
  const target = extra.indexOf("--fit-target");
  const margin = target < 0 ? 1024 : Math.max(768, Number(extra[target + 1].split(",")[0]));
  const vram = gpu ? Math.max(0, freeVramBytes - margin * MiB) : 0;
  const cpuCache = !gpu || extra.includes("--no-kv-offload");
  const fixed = gpu && settings.gpuLayers > 0 && layout;
  const weights = modelBytes + projectorBytes;
  const available = ram + vram - weights;
  let budget;
  if (fixed) {
    const share = Math.min(1, settings.gpuLayers / layout.layers);
    const gpuWeights = modelBytes * share + projectorBytes;
    const onCpu = ram - (weights - gpuWeights);
    const onGpu = vram - gpuWeights;
    if (cpuCache) budget = onGpu < 0 ? 0 : onCpu;
    else budget = Math.min(onGpu / share, share < 1 ? onCpu / (1 - share) : Infinity);
  } else if (cpuCache) {
    budget = Math.min(ram, available);
  } else {
    // Automatic fitting can move weights to the CPU. Keep at least half of
    // usable VRAM for weights unless the whole model needs less than that.
    budget = Math.min(available, vram - Math.min(weights, vram / 2));
  }
  return {
    freeRamBytes, freeVramBytes, modelBytes, engramBytes, projectorBytes,
    cacheBudgetBytes: Math.max(0, Math.floor(budget)),
  };
}

function planContext(model, settings, hardware, extra = []) {
  const { fields } = model;
  const requestedTokens = settings.contextSize;
  const nativeTokens = positive(fields.context_length) ? fields.context_length : null;
  const layout = cacheLayout(model, settings);
  const memory = memoryBudget(model, settings, hardware, layout, extra);
  const warnings = [];
  if (!nativeTokens) warnings.push("The GGUF does not declare a usable native context length.");
  if (!layout) warnings.push("Cache dimensions are unavailable. Auto uses a conservative context.");
  if (layout?.recurrentBytes === null) warnings.push("The recurrent state size is unknown.");
  if (fields["attention.sliding_window"]) warnings.push("The cache estimate assumes full attention on sliding-window layers.");
  if (settings.engramOnDemand && !memory.engramBytes) warnings.push("The on-demand table could not be sized. All weights are counted.");
  if (settings.gpuLayers !== 0 && hardware.freeVramBytes == null && !hardware.sharedMemory) {
    warnings.push("Free GPU memory is unknown. Auto uses available system RAM.");
  }
  if (settings.gpuLayers !== 0 && hardware.freeVramBytes === 0 && !hardware.sharedMemory) {
    warnings.push("No free GPU memory was reported. GPU offload may fail.");
  }

  // Do not extrapolate a large context without both a native length and a
  // cache layout. Leave additional space for variable runtime allocations.
  const ceiling = settings.loadProfile === "safe" ? 4096 : MAX_CONTEXT_SIZE;
  const nativeLimit = Math.max(512, Math.min(nativeTokens ?? 4096, ceiling));
  const state = layout?.recurrentBytes ?? 0;
  const safeBudget = memory.cacheBudgetBytes * 0.75;
  const limit = layout && layout.recurrentBytes !== null
    ? Math.floor((safeBudget - state) / layout.bytesPerToken)
    : (safeBudget >= 512 * MiB ? 4096 : 2048);
  const automaticTokens = steps.find(n => n <= nativeLimit && n <= limit) ?? 512;
  const tokens = requestedTokens || automaticTokens;
  const cache = cacheEstimate(layout, tokens);
  const allocatedTokens = paddedContext(tokens);
  if (nativeTokens && tokens > nativeTokens) warnings.push("This context exceeds the model's native context length.");
  if (!memory.cacheBudgetBytes || (cache && cache.kvCacheBytes + state > memory.cacheBudgetBytes)) {
    warnings.push("Estimated memory use exceeds the available budget. Loading may fail or cause paging.");
  }
  return {
    requestedTokens, nativeTokens, automaticTokens, tokens, allocatedTokens,
    ...memory, cache, warnings,
  };
}

// The command retains the requested size. Chat and usage meters need the
// actual per-slot length, including any padding or adjustment during fitting.
function recordActualContext(settings, actual) {
  if (!positive(actual)) return;
  const plan = settings.contextPlan;
  settings.contextSize = actual;
  plan.actualTokens = actual;
  const cells = paddedContext(actual);
  if (actual !== plan.tokens && actual !== plan.allocatedTokens) {
    plan.warnings.push(`llama.cpp selected ${actual} tokens instead of ${plan.tokens}.`);
  }
  if (plan.cache && cells !== plan.allocatedTokens) {
    for (const key of ["keyBytes", "valueBytes", "indexerBytes", "kvCacheBytes"]) {
      plan.cache[key] = plan.cache[key] / plan.allocatedTokens * cells;
    }
  }
  plan.allocatedTokens = cells;
}

module.exports = { planContext, nextLowerContext, recordActualContext };
