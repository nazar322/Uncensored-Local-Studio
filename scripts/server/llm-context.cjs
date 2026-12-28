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
  const layerBytes = [];
  let attentionLayers = 0, key = 0, value = 0, indexer = 0;
  for (let i = 0; i < layers; i++) {
    const isRecurrent = recurrent != null ? layerValue(recurrent, i) : (positive(interval) && (i + 1) % interval !== 0);
    if (isRecurrent == null) return null;
    if (isRecurrent) {
      layerBytes.push(0);
      continue;
    }
    const heads = layerValue(f["attention.head_count"], i);
    const kv = layerValue(f["attention.head_count_kv"] ?? f["attention.head_count"], i);
    const k = layerValue(f["attention.key_length"], i) ?? f.embedding_length / heads;
    const v = layerValue(f["attention.value_length"], i) ?? k;
    if (![kv, k, v].every(positive)) return null;
    const kBytes = rowBytes(kv * k, cacheTypeK);
    const vBytes = rowBytes(kv * v, cacheTypeV);
    // Qwen4 QSA keeps a K-only cache alongside K/V on each attention layer.
    // With pooling enabled each cell stores the raw and pooled index keys.
    const indexBytes = rowBytes(indexWidth, cacheTypeK);
    key += kBytes;
    value += vBytes;
    indexer += indexBytes;
    layerBytes.push(kBytes + vBytes + indexBytes);
    attentionLayers++;
  }
  const bytesPerToken = key + value + indexer;
  if (!positive(bytesPerToken) || !positive(bytesPerToken * MAX_CONTEXT_SIZE)) return null;
  const recurrentLayers = layers - attentionLayers;
  const recurrentBytes = recurrentState(f, recurrentLayers);
  return { layers, attentionLayers, recurrentLayers, layerBytes, key, value, indexer, bytesPerToken, recurrentBytes };
}

function cacheEstimate(layout, cells, slots) {
  if (!layout) return null;
  return {
    attentionLayers: layout.attentionLayers, recurrentLayers: layout.recurrentLayers,
    keyBytes: layout.key * cells, valueBytes: layout.value * cells,
    indexerBytes: layout.indexer * cells, kvCacheBytes: layout.bytesPerToken * cells,
    recurrentBytes: layout.recurrentBytes == null ? null : layout.recurrentBytes * slots,
  };
}

// --fit-target broadcasts a scalar or follows the logical device order.
// Keep the existing compute-buffer floor even for a smaller fit target.
function gpuBudgets(hardware, extra = []) {
  if (hardware.sharedMemory) return [];
  const devices = hardware.gpuMemory ?? (hardware.freeVramBytes == null ? [] : [hardware]);
  const target = extra.indexOf("--fit-target");
  const margins = (target < 0 ? hardware.fitTarget ?? "1024" : extra[target + 1]).split(",").map(Number);
  return devices.map(({ id, uuid, name, freeVramBytes }, i) => {
    const margin = margins[margins.length === 1 ? 0 : i];
    const reserveBytes = Math.max(768, Number.isFinite(margin) ? margin : 1024) * MiB;
    return { id, uuid, name, freeVramBytes, reserveBytes, usableBytes: Math.max(0, (freeVramBytes ?? 0) - reserveBytes) };
  });
}

const sum = values => values.reduce((total, value) => total + value, 0);

// Catalog files have no local tensor directory yet. Distinguish a fit on
// one card from one that depends on how llama.cpp can split the layers.
function modelFit(sizeBytes, ramBytes, hardware) {
  const usableRam = Math.max(0, ramBytes - Math.max(4096 * MiB, ramBytes * 0.3));
  const runtimeNeed = sizeBytes * 1.25 + 1536 * MiB;
  const capacities = gpuBudgets(hardware).map(d => d.usableBytes);
  const vramBytes = sum(capacities);
  const mode = capacities.some(n => n >= runtimeNeed) ? "gpu"
    : vramBytes >= runtimeNeed ? "multi-gpu"
    : vramBytes + usableRam < runtimeNeed ? "too-large"
    : hardware.sharedMemory ? "unified" : vramBytes ? "hybrid" : "ram";
  return { mode, usableRam, runtimeNeed, vramBytes };
}

// Default layer splitting keeps each layer's KV on one device. Find the
// largest cache whose consecutive layers could fit in these separate budgets.
// This is an estimate only. llama.cpp still chooses the actual weight split.
function layerCacheLimit(capacities, layout) {
  const total = sum(capacities);
  if (capacities.length < 2 || !layout) return total;
  let low = 0, high = Math.floor(total / layout.bytesPerToken);
  while (low < high) {
    const tokens = Math.ceil((low + high) / 2);
    let device = 0, remaining = capacities[0];
    for (const width of layout.layerBytes) {
      const cost = tokens * width;
      while (device < capacities.length && remaining < cost) remaining = capacities[++device];
      if (device === capacities.length) break;
      remaining -= cost;
    }
    if (device === capacities.length) high = tokens - 1;
    else low = tokens;
  }
  return low * layout.bytesPerToken;
}

// Fixed offload assigns whole layers in proportion to device free memory.
// Charge the projector to one device and keep the input Engram table on CPU.
function fixedBudget(layout, requested, gpuMemory, ram, weights, projector, cpuCache) {
  const layers = Math.min(requested, layout.layers);
  const onCpu = layout.layers - layers;
  const hostLeft = ram - weights * onCpu / layout.layers;
  const hostShare = cpuCache ? 1 : sum(layout.layerBytes.slice(0, onCpu)) / layout.bytesPerToken;
  let limit = hostShare ? hostLeft / hostShare : hostLeft < 0 ? 0 : Infinity;
  const free = sum(gpuMemory.map(d => d.freeVramBytes ?? 0));
  let cumulative = 0, start = onCpu;
  for (const [i, d] of gpuMemory.entries()) {
    cumulative += d.freeVramBytes ?? 0;
    const end = onCpu + Math.ceil(layers * cumulative / free);
    const cost = weights * (end - start) / layout.layers + (i === 0 ? projector : 0);
    if (cost > d.usableBytes) return 0;
    const share = sum(layout.layerBytes.slice(start, end)) / layout.bytesPerToken;
    if (!cpuCache && share) limit = Math.min(limit, (d.usableBytes - cost) / share);
    start = end;
  }
  return limit;
}

function memoryBudget(model, settings, hardware, layout, extra) {
  const { freeRamBytes, sharedMemory } = hardware;
  const gpuMemory = gpuBudgets(hardware, extra);
  const freeVramBytes = gpuMemory.some(d => d.freeVramBytes != null)
    ? sum(gpuMemory.map(d => d.freeVramBytes ?? 0)) : null;
  const table = model.engramBytes > 0 && model.engramBytes < model.sizeBytes ? model.engramBytes : 0;
  const engramBytes = settings.engramOnDemand ? table : 0;
  const residentEngramBytes = table - engramBytes;
  const modelBytes = model.sizeBytes - engramBytes;
  const weights = modelBytes - residentEngramBytes;
  const projectorBytes = model.projectorBytes || 0;
  const ram = freeRamBytes - 1536 * MiB - residentEngramBytes;
  const vram = settings.gpuLayers !== 0 ? sum(gpuMemory.map(d => d.usableBytes)) : 0;
  const cpuCache = !vram || extra.includes("--no-kv-offload");
  const available = ram + vram - weights - projectorBytes;
  let budget;
  if (ram < 0 || (vram && projectorBytes > gpuMemory[0].usableBytes)) {
    budget = 0;
  } else if (vram && settings.gpuLayers > 0 && layout) {
    budget = fixedBudget(layout, settings.gpuLayers, gpuMemory, ram, weights, projectorBytes, cpuCache);
  } else if (cpuCache) {
    budget = Math.min(ram, available);
  } else {
    // Auto may move weights to RAM. Retain at least half of GPU memory for
    // weights unless the whole model needs less than that.
    const remaining = vram - projectorBytes;
    const cacheShare = remaining > 0 ? 1 - Math.min(weights / remaining, 0.5) : 0;
    const capacities = gpuMemory.map((d, i) => (d.usableBytes - (i ? 0 : projectorBytes)) * cacheShare);
    budget = Math.min(available, layerCacheLimit(capacities, layout));
  }
  return {
    freeRamBytes, freeVramBytes, sharedMemory, gpuMemory, modelBytes, engramBytes, residentEngramBytes, projectorBytes,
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
  if (settings.gpuLayers !== 0 && memory.freeVramBytes == null && !hardware.sharedMemory) {
    warnings.push("Free GPU memory is unknown. Auto uses available system RAM.");
  }
  if (settings.gpuLayers !== 0 && memory.freeVramBytes != null && !memory.gpuMemory.some(d => d.usableBytes)) {
    warnings.push("No free GPU memory remains after reserves. GPU offload may fail.");
  }

  if (settings.gpuLayers !== 0 && memory.gpuMemory.length > 1 && memory.gpuMemory.some(d => !d.usableBytes)) {
    warnings.push("One or more devices have no known usable VRAM. Their capacity is excluded.");
  }

  // Do not extrapolate a large context without both a native length and a
  // cache layout. Leave additional space for variable runtime allocations.
  const ceiling = settings.loadProfile === "safe" ? 4096 : MAX_CONTEXT_SIZE;
  const nativeLimit = Math.max(512, Math.min(nativeTokens ?? 4096, ceiling));
  const slots = settings.parallelSlots ?? 1;
  const unified = extra.includes("--kv-unified");
  const state = (layout?.recurrentBytes ?? 0) * slots;
  const safeBudget = memory.cacheBudgetBytes * 0.75;
  const limit = layout && layout.recurrentBytes !== null
    ? Math.floor((safeBudget - state) / layout.bytesPerToken)
    : (safeBudget >= 512 * MiB ? 4096 : 2048);
  const automaticTokens = steps.find(n => n <= nativeLimit && n <= limit) ?? 512;
  const tokens = requestedTokens || automaticTokens;
  // --ctx-size is the total budget. Dedicated slots are padded separately.
  // Unified KV shares the entire budget, so the per-request ceiling is not reserved.
  const slotCells = paddedContext(unified ? tokens : Math.floor(tokens / slots));
  const allocatedTokens = slotCells * (unified ? 1 : slots);
  // b13415 can limit what a client may use after allocating the KV cache.
  const slotTokens = Math.min(slotCells, nativeTokens ?? slotCells);
  const cache = cacheEstimate(layout, allocatedTokens, slots);
  if (slots > 1 && slotTokens < 512) warnings.push("Less than 512 tokens per slot. Increase context or reduce parallel slots.");
  if (slotCells > slotTokens) warnings.push("The requested window per slot exceeds the native limit. llama.cpp may cap it after allocating the cache.");
  if (!memory.cacheBudgetBytes || (cache && cache.kvCacheBytes + state > memory.cacheBudgetBytes)) {
    warnings.push("Estimated memory use exceeds the available budget. Loading may fail or cause paging.");
  }
  return {
    requestedTokens, nativeTokens, automaticTokens, tokens, allocatedTokens, slots, slotTokens, unified,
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
  const cells = actual === plan.nativeTokens && actual === plan.slotTokens
    ? plan.allocatedTokens : paddedContext(actual) * (plan.unified ? 1 : plan.slots ?? 1);
  if (actual !== plan.slotTokens && (plan.slots > 1 || actual !== plan.tokens)) {
    plan.warnings.push(`llama.cpp selected ${actual} tokens per slot instead of ${plan.slotTokens}.`);
  }
  if (plan.cache && cells !== plan.allocatedTokens) {
    for (const key of ["keyBytes", "valueBytes", "indexerBytes", "kvCacheBytes"]) {
      plan.cache[key] = plan.cache[key] / plan.allocatedTokens * cells;
    }
  }
  plan.allocatedTokens = cells;
}

module.exports = { gpuBudgets, modelFit, planContext, nextLowerContext, recordActualContext };
