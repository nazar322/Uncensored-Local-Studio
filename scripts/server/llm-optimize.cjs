const { invalid } = require("./llm-launch.cjs");

// The raw completion endpoint gives us a fixed token budget, independent of
// chat templates and reasoning mode. No conversation or system prompt is used.
const prompt = "A town library wants to make its reading room more comfortable. It has tall windows facing west, a row of wooden tables, and a small garden just outside. The librarians have a limited budget. They would like to reduce glare in the afternoon, make it easier for readers to find a seat, and keep the room quiet. Suggest three small improvements and explain the benefit of each one.\nFirst,";
const tokens = 24;

function completionPayload(warming) {
  return {
    // Exercise the same Engram rows before timing. Disable prompt reuse.
    prompt, n_predict: warming ? 4 : tokens,
    ignore_eos: true, cache_prompt: false, stream: false, temperature: 0, seed: 42,
  };
}

function readSample(response) {
  const t = response?.timings;
  const values = [t?.prompt_ms, t?.predicted_ms, t?.prompt_per_second, t?.predicted_per_second];
  if (!values.every(value => Number.isFinite(value) && value > 0) ||
      !Number.isInteger(t.prompt_n) || t.prompt_n < 1 || t.predicted_n !== tokens ||
      t.cache_n > 0 || response.truncated) {
    throw new Error("Incomplete, cached or invalid llama.cpp timing sample.");
  }
  return {
    promptTokens: t.prompt_n, generatedTokens: t.predicted_n,
    promptTps: t.prompt_per_second, generationTps: t.predicted_per_second,
    durationMs: t.prompt_ms + t.predicted_ms,
  };
}

// Read only sizing information. MoE auto-fit can offload every dense layer
// while keeping many expert tensors on the CPU. Don't treat those as full layers.
function readOffload(line, placement) {
  const split = line.match(/(\d+) layers \(\s*(\d+) overflowing\)/);
  if (split) {
    const id = line.match(/\b(?:CUDA|Vulkan|SYCL|HIP|ROCm)\d+\b/i)?.[0] || "gpu";
    placement.byDevice ??= {};
    placement.byDevice[id] = Math.max(0, Number(split[1]) - Number(split[2]));
    placement.fullLayers = Object.values(placement.byDevice).reduce((sum, n) => sum + n, 0);
  }
  const offload = line.match(/offloaded (\d+)\/(\d+) layers to GPU/i);
  if (offload) {
    placement.offloaded = Number(offload[1]);
    placement.totalLayers = Number(offload[2]);
  }
}

function sampleGpuMemory(devices) {
  // A partial sum would understate the peak. Even an incomplete sample
  // can identify a device under pressure.
  const complete = devices.length && devices.every(d => Number.isFinite(d.usedMiB));
  return {
    vramMiB: complete ? Math.round(devices.reduce((sum, d) => sum + d.usedMiB, 0)) : null,
    lowMemory: devices.some(d => d.freeMiB != null && d.freeMiB < 256),
  };
}

function candidates(base, { cores, logical, fit, lazy }, placement = {}) {
  const cpu = base.backendKey === "cpu";
  const threads = Math.max(1, Math.min(64, cores));
  const ownsPlacement = /(?:^|\s)--(?:cpu-moe|n-cpu-moe)(?:[=\s]|$)/.test(base.extraArgs);
  const ownsMargin = /(?:^|\s)--fit-target(?:[=\s]|$)/.test(base.extraArgs);
  const gpuLayers = cpu || ownsPlacement ? base.gpuLayers : -1;
  const defaults = {
    gpuLayers, threads,
    ...(lazy ? { mmap: true, mlock: false, lazyMode: "on" } : {}),
  };
  const compact = { batchSize: 128, ubatchSize: 64 };
  const balanced = { batchSize: 256, ubatchSize: 128 };
  const margin = fit && gpuLayers === -1 && !ownsMargin;
  const full = placement.fullLayers ?? placement.offloaded;
  // A fixed layer count cannot reproduce a fitted multi-device tensor split.
  const multiGpu = base.contextPlan?.gpuMemory?.length > 1 || Object.keys(placement.byDevice || {}).length > 1;
  const fixed = !multiGpu && !cpu && !ownsMargin && !ownsPlacement && base.backendKey !== "sycl" && full > 1;
  return [
    { id: "balanced", label: "Physical cores", changes: { ...defaults, ...balanced } },
    { id: "throughput", label: margin ? "GPU fit" : "Larger batch", changes: {
      ...defaults, threads: Math.min(base.threads, logical), batchSize: 512, ubatchSize: 128,
      ...(margin ? { extraArgs: `${base.extraArgs} --fit-target 640`.trim() } : {}),
    } },
    { id: "compact", label: "Compact cache", changes: {
      ...defaults, ...compact, cacheTypeK: "q4_0", cacheTypeV: "q4_0",
    } },
    { id: "split", label: fixed ? "Fixed GPU layers" : "Thread balance", changes: {
      ...defaults, ...balanced,
      ...(fixed ? { gpuLayers: Math.max(1, full - 1) }
        : { threads: Math.min(64, logical > threads ? logical : Math.max(1, Math.floor(threads / 2))) }),
    } },
    { id: "light", label: "Fewer threads", changes: {
      ...defaults, ...compact, threads: Math.max(1, threads - 1), cacheTypeK: "q8_0", cacheTypeV: "q8_0",
    } },
  ];
}

function median(numbers) {
  const sorted = [...numbers].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return (sorted[mid] + sorted[sorted.length - 1 - mid]) / 2;
}

function summarize(row) {
  const samples = row.runs.flatMap(run => run.samples);
  for (const key of ["promptTps", "generationTps", "durationMs"]) {
    row[key] = median(samples.map(sample => sample[key]));
  }
  row.peakRamMiB = Math.max(...row.runs.map(run => run.peakRamMiB));
  const peaks = row.runs.map(run => run.peakVramMiB).filter(Number.isFinite);
  row.peakVramMiB = peaks.length ? Math.max(...peaks) : null;
  const pressure = row.runs.some(run => run.lowMemory);
  if (pressure) row.error = "Insufficient memory headroom.";
}

function pickWinner(baseline, challenger) {
  if (!challenger || challenger.error || challenger.runs.length < 2) return baseline.error ? null : baseline;
  if (baseline.error) return challenger;
  // Require a repeatable 3% reduction in elapsed inference time. A cold
  // first read from disk must not decide which profile wins.
  const repeat = row => median(row.runs.at(-1).samples.map(sample => sample.durationMs));
  return challenger.durationMs <= baseline.durationMs * 0.97 &&
    repeat(challenger) <= repeat(baseline) * 0.97 ? challenger : baseline;
}

async function optimize({ base, hardware, build, measure, signal, state }) {
  let promptTokens;
  const seen = new Set();
  const run = async (row, plan) => {
    signal.throwIfAborted();
    state.phase = "Loading";
    state.current = row.label;
    state.confirming = row.runs.length > 0;
    state.memory = null;
    try {
      const result = await measure(plan);
      signal.throwIfAborted();
      if (result.samples.length !== 2 || result.samples.some(s => s.promptTokens !== (promptTokens ?? result.samples[0].promptTokens))) {
        throw new Error("Different prompt token counts. The runs cannot be compared.");
      }
      promptTokens ??= result.samples[0].promptTokens;
      row.runs.push(result);
      summarize(row);
    } catch (err) {
      signal.throwIfAborted();
      row.error = String(err.message || err).slice(-300);
    }
    state.finished++;
  };
  const plans = new Map();
  function prepare(id, label, changes) {
    const plan = build(changes);
    const key = JSON.stringify(plan.args);
    if (seen.has(key)) return null;
    seen.add(key);
    const row = { id, label, profile: plan.snapshot, engramOnDemand: plan.effective.engramOnDemand, runs: [] };
    plans.set(row, plan);
    return row;
  }
  const baseline = prepare("baseline", "Current settings", {});
  state.results.push(baseline);
  await run(baseline, plans.get(baseline));
  const alternatives = [];
  for (const { id, label, changes } of candidates(base, hardware, baseline.runs[0]?.placement)) {
    try {
      const row = prepare(id, label, changes);
      if (row) alternatives.push(row);
    } catch (err) {
      if (err.code !== "INVALID_LAUNCH") throw err;
      state.results.push({ id, label, error: err.message, runs: [] });
    }
  }
  state.total = 1 + alternatives.length + 2;
  for (const row of alternatives) {
    state.results.push(row);
    await run(row, plans.get(row));
  }
  const best = alternatives.filter(row => !row.error).sort((a, b) => a.durationMs - b.durationMs)[0];
  if (best) await run(best, plans.get(best));
  if (!baseline.error) await run(baseline, plans.get(baseline));
  signal.throwIfAborted();
  state.total = state.finished;
  const winner = pickWinner(baseline, best);
  if (!winner) throw invalid("No stable configuration was confirmed. Check the measurements and try again.");
  return {
    winnerId: winner.id,
    timeSavedPct: baseline.error ? null : 100 * (1 - winner.durationMs / baseline.durationMs),
  };
}

module.exports = { completionPayload, readSample, readOffload, sampleGpuMemory, candidates, pickWinner, optimize };
