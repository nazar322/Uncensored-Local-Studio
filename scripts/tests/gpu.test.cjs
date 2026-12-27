const test = require("node:test");
const assert = require("node:assert/strict");
const {
  parseNvidiaSmi, parseLlamaDeviceList, gpuTelemetry, backendGpus, deviceMemory, llamaDevices,
} = require("../server/gpu.cjs");
const { gpuBudgets, modelFit, planContext } = require("../server/llm-context.cjs");
const { resolveSettings } = require("../server/llm-launch.cjs");
const { sampleGpuMemory, readOffload, candidates } = require("../server/llm-optimize.cjs");

const MiB = 1024 ** 2, GiB = 1024 ** 3;
const gtx = "0, GPU-aaaa-0000, NVIDIA GeForce GTX 1080 with Max-Q Design, 8192, 708, 7352, 17, 51";
const a16 = [
  "0, GPU-aaaa-1111, NVIDIA A16, 16384, 1024, 15232, 0, 43",
  "1, GPU-bbbb-2222, NVIDIA A16, 16384, 4096, 12160, 81, 68",
];
const smi = parseNvidiaSmi(a16.join("\r\n"));
const cuda = [
  "  CUDA0: NVIDIA A16 (16383 MiB, 12500 MiB free)",
  "  CUDA1: NVIDIA A16 (16383 MiB, 12100 MiB free)",
];
const backend = { key: "cuda", devices: parseLlamaDeviceList(cuda.join("\n")) };
const cards = (env = {}) => backendGpus(backend, smi, env);
const hardware = (...free) => ({
  freeRamBytes: 64 * GiB,
  gpuMemory: free.map((n, i) => ({ id: "CUDA" + i, freeVramBytes: n == null ? null : n * GiB })),
});

test("GTX 1080 Max-Q keeps the legacy 8 GiB summary and the reported free memory", () => {
  const [d] = parseNvidiaSmi(gtx + "\r\n");
  const t = gpuTelemetry([d]);
  assert.equal(t.gpu_name, "NVIDIA GeForce GTX 1080 with Max-Q Design");
  assert.equal(t.vram_total_gb, 8);
  assert.equal(t.vram_used_gb, 0.69);
  assert.equal(t.vram_free_gb, 7.18);
  assert.equal(t.gpus[0].utilization_gpu, 17);
  assert.equal(t.gpus[0].temperature_gpu, 51);
  assert.equal(deviceMemory([d], "win32").freeVramBytes, 7352 * MiB);
});

test("2 × A16 and 2 × 5090 aggregate exact MiB once, even with reordered duplicate rows", () => {
  const t = gpuTelemetry(parseNvidiaSmi([a16[1], a16[0], a16[1], a16[0].replace(/^0/, "2")].join("\r\n")));
  assert.equal(t.gpu_name, "2 × NVIDIA A16");
  assert.deepEqual(t.gpus.map(d => [d.index, d.uuid]), [[0, "GPU-aaaa-1111"], [1, "GPU-bbbb-2222"]]);
  assert.equal(t.gpus[0].utilization_gpu, 0);
  assert.equal(t.vram_total_gb, 32);
  assert.equal(t.vram_used_gb, 5);
  assert.equal(t.vram_free_gb, 26.75);
  const rtx = gpuTelemetry(parseNvidiaSmi([0, 1].map(i =>
    i + ", GPU-5090-" + i + ", NVIDIA GeForce RTX 5090, 32768, 4, 32636, 0, 35").join("\n")));
  assert.equal(rtx.gpu_name, "2 × NVIDIA GeForce RTX 5090");
  assert.equal(rtx.vram_total_gb, 64);
  assert.equal(rtx.vram_used_gb, 0.01);
});

test("mixed capacities retain logical order, including when CUDA order differs from nvidia-smi", () => {
  const devices = parseNvidiaSmi([gtx, a16[1]].join("\n"));
  const t = gpuTelemetry(devices);
  assert.equal(t.vram_total_gb, 24);
  assert.equal(t.gpu_name, "NVIDIA GeForce GTX 1080 with Max-Q Design + NVIDIA A16");
  const mixed = parseLlamaDeviceList(cuda[0] + "\nCUDA1: " + devices[0].name + " (8191 MiB, 7320 MiB free)");
  const logical = backendGpus({ key: "cuda", devices: mixed }, devices, {});
  assert.deepEqual(logical.map(d => d.physicalIndex), [1, 0]);
  assert.deepEqual(logical.map(d => d.freeMiB), [12160, 7352]);
  assert.equal(deviceMemory(logical, "linux").freeVramBytes, (12160 + 7352) * MiB);
});

test("CUDA masks use the probed logical list and cannot add a device or expose a hidden GPU", () => {
  for (const mask of ["1", "GPU-bbbb", "GPU-bbbb-2222", "1,-1,0"]) {
    const only = backendGpus({ key: "cuda", devices: backend.devices.slice(0, 1) }, smi, { CUDA_VISIBLE_DEVICES: mask });
    assert.deepEqual(only.map(d => [d.index, d.physicalIndex, d.freeMiB]), [[0, 1, 12160]]);
  }
  for (const mask of ["", "-1", "invalid"]) assert.deepEqual(cards({ CUDA_VISIBLE_DEVICES: mask }), []);
  assert.deepEqual(cards({ CUDA_VISIBLE_DEVICES: "1,0" }).map(d => d.physicalIndex), [1, 0]);
  assert.deepEqual(cards({ LLAMA_ARG_DEVICE: "CUDA1" }).map(d => d.physicalIndex), [1]);
  assert.deepEqual(cards({ LLAMA_ARG_DEVICE: "none" }), []);
  assert.deepEqual(cards({ LLAMA_ARG_SPLIT_MODE: "none", LLAMA_ARG_MAIN_GPU: "1" }).map(d => d.index), [1]);
  assert.deepEqual(backendGpus({ key: "cuda", devices: [] }, smi), []);
  assert.deepEqual(backendGpus({ key: "cpu", devices: backend.devices }, smi), []);
  const partial = backendGpus({ key: "cuda", devices: backend.devices.slice(0, 1) }, smi, {});
  assert.equal(partial[0].freeMiB, 12500); // indistinguishable subset, trust the probe
  const mig = cards({ CUDA_VISIBLE_DEVICES: "MIG-GPU-aaaa-1111/1/0" });
  assert.equal(mig[0].freeMiB, 12500);
  const t = gpuTelemetry(smi, {}, "1");
  assert.equal(t.vram_total_gb, 32);
  assert.deepEqual(t.gpus.map(d => d.cuda_index), [null, 0]);
});

test("missing measurements are null, diagnostics and missing cards never invent VRAM", () => {
  const input = [
    "Unable to determine the device handle for GPU 2: Unknown Error", a16[0],
    "1, N/A, NVIDIA A16, 16384, [Not Supported], N/A, N/A, [N/A]",
  ];
  const devices = parseNvidiaSmi(input.join("\n"));
  const t = gpuTelemetry(devices);
  assert.equal(t.gpus.length, 2);
  assert.equal(t.vram_partial, true);
  assert.equal(t.vram_total_gb, 32);
  assert.equal(t.vram_used_gb, 1);
  for (const key of ["uuid", "vram_used_gb", "vram_free_gb", "utilization_gpu", "temperature_gpu"]) {
    assert.equal(t.gpus[1][key], null);
  }
  assert.equal(deviceMemory(devices, "linux").freeVramBytes, 15232 * MiB);
  const empty = gpuTelemetry(parseNvidiaSmi("\nNo devices were found\n"));
  assert.deepEqual(empty.gpus, []);
  assert.equal(empty.gpu_name, "Unavailable");
  assert.equal(empty.vram_total_gb, 0);
  assert.equal(empty.vram_used_gb, 0);
  assert.equal(deviceMemory([], "linux").freeVramBytes, null);
});

test("a dropped card does not borrow the other A16's reading or keep its old probe capacity", () => {
  for (const live of smi) {
    const devices = backendGpus(backend, [live], {});
    assert.equal(devices[live.index].uuid, live.uuid);
    assert.equal(devices[1 - live.index].freeMiB, null);
    assert.equal(deviceMemory(devices, "linux").freeVramBytes, live.freeMiB * MiB);
    assert.equal(sampleGpuMemory(devices).vramMiB, null);
  }
  const remapped = backendGpus(backend, [smi[1]], { CUDA_VISIBLE_DEVICES: "1,0" });
  assert.deepEqual(remapped.map(d => d.freeMiB), [12160, null]);
});

test("llama.cpp fallback does not double-count stdout, stderr, Vulkan or system RAM", () => {
  const output = [...cuda, ...cuda, ...cuda.map(s => s.replace("CUDA", "Vulkan"))].join("\n");
  const devices = parseLlamaDeviceList(output);
  const selected = backendGpus({ key: "system", devices }, [], { CUDA_VISIBLE_DEVICES: "1,0" });
  assert.equal(selected.length, 2);
  assert.equal(selected[0].type, "CUDA");
  assert.equal(selected[0].freeMiB, 12500);
  assert.equal(gpuTelemetry(selected).vram_total_gb, 32);
  assert.deepEqual(llamaDevices(devices, "vulkan").map(d => d.type), ["Vulkan", "Vulkan"]);
  for (const type of ["Vulkan", "ROCm", "HIP", "SYCL"]) {
    const other = parseLlamaDeviceList(type + "0: AMD Radeon (8192 MiB, 6144 MiB free)");
    assert.equal(deviceMemory(backendGpus({ key: type.toLowerCase(), devices: other }, smi), "linux").freeVramBytes, 6 * GiB);
  }
  const igpu = parseLlamaDeviceList("Vulkan0: Intel Iris Xe (8192 MiB, 4096 MiB free)");
  assert.equal(deviceMemory(igpu, "win32").freeVramBytes, null);
  assert.equal(deviceMemory([...igpu, ...smi], "win32").freeVramBytes, 26.75 * GiB);
  assert.equal(deviceMemory(smi, "darwin").sharedMemory, true);
  assert.equal(modelFit(GiB, 16 * GiB, deviceMemory(smi, "darwin")).mode, "unified");
});

test("HIP and ROCm aliases count each AMD device once even when selected explicitly", () => {
  const devices = parseLlamaDeviceList(["ROCm0", "HIP0", "HIP1"].map(id =>
    id + ": AMD Radeon (8192 MiB, 6144 MiB free)").join("\n"));
  assert.equal(devices.length, 2);
  for (const env of [{}, { LLAMA_ARG_DEVICE: "HIP0,ROCm0,ROCm1" }]) {
    const selected = backendGpus({ key: "rocm", devices }, [], env);
    assert.deepEqual(selected.map(d => d.index), [0, 1]);
    assert.equal(deviceMemory(selected, "linux").freeVramBytes, 12 * GiB);
  }
});

test("per-device reserves, including scalar broadcast, follow logical CUDA order and clamp separately", () => {
  const hw = deviceMemory(cards({ CUDA_VISIBLE_DEVICES: "1,0" }), "linux");
  const sizes = args => gpuBudgets(hw, args).map(d => d.usableBytes / MiB);
  assert.deepEqual(sizes([]), [11136, 14208]);
  assert.deepEqual(sizes(["--fit-target", "1536"]), [10624, 13696]);
  assert.deepEqual(sizes(["--fit-target", "2048,4096"]), [10112, 11136]);
  assert.deepEqual(sizes(["--fit-target", "640,16384"]), [11392, 0]);
  assert.equal(modelFit(7 * GiB, 12 * GiB, hw).mode, "gpu");
  assert.equal(modelFit(16 * GiB, 12 * GiB, hw).mode, "multi-gpu");
  assert.equal(modelFit(20 * GiB, 12 * GiB, hw).mode, "hybrid");
  assert.equal(modelFit(30 * GiB, 12 * GiB, hw).mode, "too-large");
});

test("Auto and fixed plans cannot pool the VRAM needed by a single layer or projector", () => {
  const model = { architecture: "llama", sizeBytes: 8 * GiB, fields: {
    context_length: 1048576, block_count: 1, embedding_length: 4096, "attention.head_count": 32,
  } };
  const settings = resolveSettings({ cacheTypeK: "f16", cacheTypeV: "f16" });
  const plan = (hw, overrides, m = model) => planContext(m, { ...settings, ...overrides }, hw);
  const two = hardware(6, 6), one = hardware(11);
  assert.equal(plan(two).cacheBudgetBytes, plan(one).cacheBudgetBytes / 2);
  assert(plan(two).automaticTokens < plan(one).automaticTokens);
  assert.equal(plan(two, { gpuLayers: 1 }).cacheBudgetBytes, 0);
  assert(plan(one, { gpuLayers: 1 }).cacheBudgetBytes > 0);
  assert.equal(plan(two, {}, { ...model, projectorBytes: 6 * GiB }).cacheBudgetBytes, 0);
  assert.equal(plan(hardware(6, null)).cacheBudgetBytes, plan(hardware(6)).cacheBudgetBytes);
  assert.equal(plan(hardware(6, 0)).freeVramBytes, 6 * GiB);
  assert.equal(plan(two, { gpuLayers: 0 }).cacheBudgetBytes, plan(hardware()).cacheBudgetBytes);
});

test("Optimize measures only visible cards and detects a single low-memory GPU", () => {
  const pair = cards();
  pair[1].freeMiB = 120;
  assert.deepEqual(sampleGpuMemory(pair), { vramMiB: 5120, lowMemory: true });
  assert.deepEqual(sampleGpuMemory(cards({ CUDA_VISIBLE_DEVICES: "0" })), { vramMiB: 1024, lowMemory: false });
  pair[0].usedMiB = null;
  assert.deepEqual(sampleGpuMemory(pair), { vramMiB: null, lowMemory: true });
  const placement = {};
  for (const i of [0, 1, 0]) readOffload("CUDA" + i + " (A16): 20 layers ( 3 overflowing)", placement);
  assert.equal(placement.fullLayers, 34);
  const trials = candidates({ backendKey: "cuda", ...resolveSettings({}) }, { cores: 6, logical: 12 }, placement);
  assert(trials.every(t => t.changes.gpuLayers === -1));
});
