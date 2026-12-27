// Keep driver measurements in MiB until the API boundary. In particular,
// NVIDIA's free memory excludes driver reservations that "total - used" includes.
const NVIDIA_ARGS = [
  "--query-gpu=index,uuid,name,memory.total,memory.used,memory.free,utilization.gpu,temperature.gpu",
  "--format=csv,noheader,nounits",
];
const MiB = 1024 ** 2;
const gb = mib => Number.isFinite(mib) ? Math.round(mib / 1024 * 100) / 100 : null;
const metric = text => /^\d+(?:\.\d+)?$/.test(text) && Number.isFinite(Number(text)) ? Number(text) : null;

function parseNvidiaSmi(output) {
  const devices = [];
  const ids = new Set(), indices = new Set();
  for (const line of String(output || "").split(/\r?\n/)) {
    // Only the name can contain commas. Ignore driver diagnostics interleaved
    // with good rows (a lost GPU can also cause a nonzero exit status).
    const row = line.split(",").map(s => s.trim());
    if (row.length < 8 || !/^\d+$/.test(row[0])) continue;
    const index = Number(row[0]);
    const uuid = /^GPU-/i.test(row[1]) ? row[1] : null;
    if (indices.has(index) || (uuid && ids.has(uuid))) continue;
    indices.add(index);
    if (uuid) ids.add(uuid);
    const name = row.slice(2, -5).join(", ").replace(/^"|"$/g, "");
    const [total, used, free, utilization, temperature] = row.slice(-5).map(metric);
    const totalMiB = total || null;
    const usedMiB = totalMiB && used > totalMiB ? null : used;
    const freeMiB = totalMiB && free > totalMiB ? null : free;
    devices.push({
      type: "NVIDIA", index, uuid, name: !name || /^(?:N\/A|\[.*\])$/i.test(name) ? "NVIDIA GPU" : name,
      totalMiB, usedMiB, freeMiB,
      utilization_gpu: utilization > 100 ? null : utilization, temperature_gpu: temperature,
    });
  }
  return devices.sort((a, b) => a.index - b.index);
}

// HIP and ROCm use the same AMD device ordinals. Keep the reported
// spelling for display, but match aliases when parsing and selecting.
const normalizeLlamaId = value => value.toLowerCase().replace(/^rocm/, "hip");

function parseLlamaDeviceList(output) {
  const devices = new Map();
  const pattern = /\b(CUDA|Vulkan|SYCL|HIP|ROCm)(\d*)\s*:\s*(.+?)\s+\(([\d.]+)\s+MiB(?:,\s*([\d.]+|N\/A)\s+MiB free)?\)/gi;
  for (const [, type, ordinal, name, total, free] of String(output || "").matchAll(pattern)) {
    const index = Number(ordinal);
    const totalMiB = metric(total);
    if (!totalMiB) continue;
    const reported = metric(free);
    const freeMiB = reported > totalMiB ? null : reported;
    const id = normalizeLlamaId(type + index);
    if (devices.has(id)) continue;
    devices.set(id, {
      type, index, name: name.trim(), totalMiB, freeMiB,
      usedMiB: freeMiB == null ? null : totalMiB - freeMiB,
      // Preserve the existing /api/llm/backends device fields.
      vram_gb: gb(totalMiB), free_vram_gb: gb(freeMiB),
    });
  }
  return [...devices.values()];
}

function gpuName(devices) {
  const counts = new Map();
  for (const { name } of devices) counts.set(name, (counts.get(name) || 0) + 1);
  return [...counts].map(([name, count]) => count > 1 ? count + " × " + name : name).join(" + ");
}

// Never concatenate NVML, CUDA and Vulkan inventories. A physical adapter
// can appear in all three, even with different reported memory sizes.
function gpuTelemetry(devices, fallback = {}, mask = process.env.CUDA_VISIBLE_DEVICES) {
  const sum = key => gb(devices.reduce((total, d) => total + (d[key] ?? 0), 0));
  const cuda = visibleNvidia(devices, mask);
  return {
    gpu_name: gpuName(devices) || fallback.name || "Unavailable",
    vram_total_gb: devices.length ? sum("totalMiB") : fallback.vram_gb || 0,
    vram_used_gb: sum("usedMiB"),
    vram_free_gb: devices.some(d => d.freeMiB != null) ? sum("freeMiB") : null,
    vram_partial: devices.some(d => d.totalMiB == null || d.usedMiB == null || d.freeMiB == null),
    gpus: devices.map(d => ({
      type: d.type, index: d.index, uuid: d.uuid ?? null, name: d.name,
      cuda_index: d.type === "NVIDIA" ? (cuda.includes(d) ? cuda.indexOf(d) : null)
        : d.type.toLowerCase() === "cuda" ? d.index : null,
      vram_total_gb: gb(d.totalMiB), vram_used_gb: gb(d.usedMiB), vram_free_gb: gb(d.freeMiB),
      utilization_gpu: d.utilization_gpu ?? null, temperature_gpu: d.temperature_gpu ?? null,
    })),
  };
}

// A system build can register several APIs for the same hardware. Prefer
// the requested family, keeping logical order for --fit-target.
function llamaDevices(devices, key, requested) {
  if (!devices.length || key === "cpu" || key === "metal") return [];
  const types = devices.map(d => normalizeLlamaId(d.type));
  const preferred = key === "system" ? requested?.match(/^[a-z]+/i)?.[0] : key;
  const family = preferred && normalizeLlamaId(preferred);
  const type = types.includes(family) ? family
    : types.includes("cuda") ? "cuda" : types[0];
  return devices.filter((_, i) => types[i] === type).sort((a, b) => a.index - b.index);
}

// --list-devices inherits the launch environment. Its CUDA0 may be physical
// GPU 1, for example. Use the mask to map telemetry, never to index the
// already-renumbered list a second time.
function visibleNvidia(devices, mask) {
  if (mask == null) return devices;
  const result = [];
  for (const token of mask.toLowerCase().split(",").map(s => s.trim())) {
    if (!/^(?:\d+|gpu-.+|mig-.+)$/.test(token)) break;
    const matches = devices.filter(d => /^\d+$/.test(token)
      ? d.index === Number(token) : d.uuid?.toLowerCase().startsWith(token));
    // An unavailable card or a MIG slice has no usable parent measurement.
    // Leave its slot empty instead of assigning the next device's capacity.
    const gpu = matches.length === 1 ? matches[0] : null;
    if (gpu && result.includes(gpu)) break;
    result.push(gpu);
  }
  return result;
}

function backendGpus(backend, nvidia = [], env = process.env) {
  const requested = env.LLAMA_ARG_DEVICE;
  let devices = llamaDevices(backend?.devices || [], backend?.key, requested);
  if (devices[0]?.type.toLowerCase() === "cuda") {
    const mask = env.CUDA_VISIBLE_DEVICES;
    const visible = visibleNvidia(nvidia, mask);
    if (mask != null) devices = devices.slice(0, visible.length);
    const lost = nvidia.length > 0 && visible.length < devices.length;
    devices = devices.map(d => {
      const matches = visible.filter(g => g?.name === d.name);
      const unique = matches.length === 1 && devices.filter(other => other.name === d.name).length === 1;
      // CUDA and NVML ordering need not agree. If the backend exposes only
      // a subset of identical cards, trust its probe instead of guessing.
      const ordinal = lost ? visible.find(g => g?.index === d.index) : visible[d.index];
      const match = unique ? matches[0]
        : visible.length <= devices.length && matches.includes(ordinal) ? ordinal : null;
      // A cached --list-devices may predate a lost card. Preserve the
      // logical slot (and its margin) without crediting any stale memory.
      const missing = nvidia.length && mask != null && !ordinal && !/MIG-/i.test(mask);
      if (!match && (lost || missing)) return { ...d, freeMiB: null, usedMiB: null };
      if (!match) return d;
      return {
        ...d, uuid: match.uuid, physicalIndex: match.index,
        freeMiB: match.freeMiB == null ? d.freeMiB : Math.min(match.freeMiB, d.totalMiB),
        usedMiB: match.usedMiB ?? d.usedMiB,
      };
    });
  }
  if (requested) {
    const byId = new Map(devices.map(d => [normalizeLlamaId(d.type + d.index), d]));
    devices = [...new Set(requested.split(",").map(s => byId.get(normalizeLlamaId(s.trim()))).filter(Boolean))];
  }
  if (env.LLAMA_ARG_SPLIT_MODE === "none") {
    devices = [devices[Number(env.LLAMA_ARG_MAIN_GPU || 0)]].filter(Boolean);
  }
  return devices;
}

function sharedGpu(d) {
  return /Intel.*(?:UHD|Iris|HD Graphics)|Radeon.*(?:\d{3}M|Vega \d+ Graphics)/i.test(d.name);
}

function deviceMemory(devices, platform = process.platform) {
  const sharedMemory = platform === "darwin" || (devices.length > 0 && devices.every(sharedGpu));
  const gpuMemory = sharedMemory ? [] : devices.map(d => ({
    id: d.type + d.index, uuid: d.uuid ?? null, name: d.name,
    freeVramBytes: sharedGpu(d) || d.freeMiB == null ? null : Math.floor(d.freeMiB * MiB),
  }));
  const known = gpuMemory.filter(d => d.freeVramBytes != null);
  const freeVramBytes = known.length ? known.reduce((sum, d) => sum + d.freeVramBytes, 0) : null;
  return { sharedMemory, gpuMemory, freeVramBytes };
}

module.exports = {
  NVIDIA_ARGS, parseNvidiaSmi, parseLlamaDeviceList, gpuName, gpuTelemetry, llamaDevices, backendGpus, deviceMemory, sharedGpu,
};
