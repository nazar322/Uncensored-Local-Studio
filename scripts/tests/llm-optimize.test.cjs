const test = require("node:test");
const assert = require("node:assert/strict");
const { pathToFileURL } = require("node:url");
const path = require("node:path");
const {
  completionPayload, readSample, readOffload, candidates, optimize,
} = require("../server/llm-optimize.cjs");
const { resolveSettings, workingProfile } = require("../server/llm-launch.cjs");

const hardware = { cores: 4, logical: 8, fit: true, lazy: true };
const base = {
  ...resolveSettings({ contextSize: 4096, threads: 6 }),
  backendKey: "cuda", architecture: "qwen4exp", engramOnDemand: true,
};

test("timing checks require a full, uncached, fixed-budget completion", () => {
  const request = completionPayload(false);
  assert.equal(request.cache_prompt, false);
  assert.equal(request.prompt, completionPayload(true).prompt);
  assert(completionPayload(true).n_predict < request.n_predict);
  const timings = { cache_n: 0, prompt_n: 25, predicted_n: request.n_predict, prompt_ms: 1000,
    predicted_ms: 2000, prompt_per_second: 25, predicted_per_second: 12 };
  assert.equal(readSample({ timings }).durationMs, 3000);
  for (const wrong of [{ predicted_n: 1 }, { cache_n: 3 }, { prompt_n: 0 },
    { predicted_per_second: Infinity }, { prompt_ms: -1 }, { predicted_ms: null }]) {
    assert.throws(() => readSample({ timings: { ...timings, ...wrong } }));
  }
  assert.throws(() => readSample({ timings, truncated: true }));
});

test("MoE placements account for CPU overflow and retain lazy Engram access", () => {
  const placement = {};
  readOffload("CUDA0 (GTX): 41 layers (23 overflowing), 6478 MiB used", placement);
  readOffload("load_tensors: offloaded 42/42 layers to GPU", placement);
  const profiles = candidates(base, hardware, placement);
  assert.equal(profiles.find(p => p.id === "split").changes.gpuLayers, 17);
  assert.equal(profiles.find(p => p.id === "throughput").changes.extraArgs, "--fit-target 640");
  for (const { changes } of profiles) {
    assert.equal(changes.mmap, true);
    assert.equal(changes.mlock, false);
    assert.equal(changes.lazyMode, "on");
    assert.equal(changes.contextSize, undefined);
  }
});

test("respect CPU-only mode, single-core hardware and explicit MoE placement or fit arguments", () => {
  const cpu = candidates({ ...base, gpuLayers: 0, backendKey: "cpu" }, { cores: 1, logical: 1 });
  assert(cpu.every(p => p.changes.gpuLayers === 0 && p.changes.threads === 1 && !p.changes.extraArgs));
  const moe = candidates({ ...base, gpuLayers: 12, extraArgs: "--n-cpu-moe=3" }, hardware, { offloaded: 12 });
  assert(moe.every(p => p.changes.gpuLayers === 12 && !p.changes.extraArgs));
  const preset = candidates({ ...base, extraArgs: "--threads-batch 4\n--fit-target 1024" }, hardware);
  assert(preset.every(p => !p.changes.extraArgs));
});

function runSearch(timings, { abort, duplicate, pressure, invalid } = {}) {
  const controller = new AbortController();
  const state = { finished: 0, results: [] };
  const visits = [];
  const build = changes => {
    const snapshot = workingProfile({ ...base, ...changes });
    return { snapshot, effective: { ...base, ...changes }, args: duplicate ? ["same"] : [JSON.stringify(snapshot)] };
  };
  const measure = async plan => {
    const row = state.results.find(r => r.profile === plan.snapshot);
    visits.push(row.id);
    if (abort === row.id) controller.abort();
    const value = timings[row.id]?.[row.runs.length] ?? 1200;
    if (value instanceof Error) throw value;
    const samples = [0, 1].map(index => ({
      promptTokens: invalid === row.id && index ? 12 : 75,
      generatedTokens: 24, durationMs: value, promptTps: 80, generationTps: 14,
    }));
    return { samples, placement: { fullLayers: 15 }, peakRamMiB: 9000, peakVramMiB: 6800, lowMemory: pressure === row.id };
  };
  const result = optimize({ base, hardware, build, measure, state, signal: controller.signal });
  return { result, visits, state };
}

test("recheck the fastest eligible profile and baseline, keeping active context and measured settings", async () => {
  const { result, state, visits } = runSearch({
    baseline: [1000, 1000], balanced: [new Error("load failed")], throughput: [800, 800],
    compact: [400], light: [200],
  }, { pressure: "compact", invalid: "light" });
  const summary = await result;
  assert.equal(summary.winnerId, "throughput");
  assert(Math.abs(summary.timeSavedPct - 20) < .01);
  assert.deepEqual(visits.slice(-2), ["throughput", "baseline"]);
  const best = state.results.find(r => r.id === summary.winnerId);
  assert.equal(best.profile.overrides.contextSize, 4096);
  assert.equal(best.profile.extraArgs, "--fit-target 640");
  assert.equal(state.finished, state.total);
  assert.equal(state.results.filter(r => r.error).length, 3);
});

test("a cold baseline, noise, or a failed recheck cannot produce a spurious win", async () => {
  for (const challenger of [[600, 1100], [980, 980], [650, new Error("failed confirmation")]]) {
    const { result } = runSearch({ baseline: [1000, 1000], balanced: challenger });
    assert.deepEqual(await result, { winnerId: "baseline", timeSavedPct: 0 });
  }
  const { result } = runSearch({ baseline: [1800, 850], balanced: [900, 900] });
  assert.equal((await result).winnerId, "baseline");
});

test("duplicate launch commands are skipped, failed baselines have no invented gain", async () => {
  const { result, visits } = runSearch({}, { duplicate: true });
  assert.equal((await result).winnerId, "baseline");
  assert.deepEqual(visits, ["baseline", "baseline"]);
  const recovered = runSearch({ baseline: [new Error("failed")], compact: [950, 910] });
  assert.deepEqual(await recovered.result, { winnerId: "compact", timeSavedPct: null });
  await assert.rejects(runSearch({ baseline: [new Error("failed")] }, { duplicate: true }).result, /No stable/);
});

test("cancellation stops the search during a measurement and yields no recommendation", async () => {
  const { result, visits } = runSearch({}, { abort: "balanced" });
  await assert.rejects(result, { name: "AbortError" });
  assert.deepEqual(visits, ["baseline", "balanced"]);
});

test("optimizer sends only launch settings and cancels just the requested job", async t => {
  const api = await import(pathToFileURL(path.resolve(__dirname, "../../app/frontend/src/services/api.js")).href);
  const calls = [];
  t.mock.method(globalThis, "fetch", async (url, options) => {
    calls.push([url, options.body && JSON.parse(options.body)]);
    return new Response('{"ok":true,"job":null}');
  });
  await api.optimizeLlm("a.gguf", { threads: 4, systemPrompt: "private", seed: 42 }, { mode: "global" });
  await api.getLlmOptimization();
  await api.cancelLlmOptimization("job-id");
  assert.deepEqual(calls, [
    ["/api/llm/optimize", { model: "a.gguf", globals: { threads: 4 }, profile: { mode: "global" } }],
    ["/api/llm/optimize", undefined],
    ["/api/llm/optimize/cancel", { id: "job-id" }],
  ]);
});
