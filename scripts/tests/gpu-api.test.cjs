const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const http = require("node:http");
const child = require("node:child_process");
const { once } = require("node:events");
const { NVIDIA_ARGS } = require("../server/gpu.cjs");

test("hardware, telemetry and preview reuse one NVIDIA sample and respect the CUDA mask", {
  skip: process.platform === "darwin", timeout: 15000,
}, async t => {
  // Run the actual HTTP routes on a random local port. Isolate config,
  // histories and the synthetic GGUF from the user's installation.
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "uls-gpu-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  for (const dir of ["server", "search"]) {
    fs.cpSync(path.join(__dirname, "..", dir), path.join(root, "scripts", dir), { recursive: true });
  }
  const original = process.env;
  process.env = { ...original, LOCALAI_LLM_SYSTEM_SERVER: __filename, CUDA_VISIBLE_DEVICES: "1", LD_LIBRARY_PATH: "/opt/cuda/lib",
    LLAMA_ARG_DEVICE: "", LLAMA_ARG_SPLIT_MODE: "layer", LLAMA_ARG_FIT_TARGET: "1024" };
  t.after(() => { process.env = original; });
  const rows = [
    "0, GPU-aaa, NVIDIA A16, 16384, 1024, 15232, 21, 40",
    "1, GPU-bbb, NVIDIA A16, 16384, 8192, 8064, 87, 68",
  ];
  const calls = [];
  const probes = new Map();
  const cudaDir = path.join(root, "app/backend", process.platform === "win32" ? "win" : "linux", "cuda");
  const imageServer = path.join(cudaDir, process.platform === "win32" ? "sd-cuda.exe" : "sd-server-cuda");
  fs.mkdirSync(cudaDir, { recursive: true });
  fs.writeFileSync(imageServer, "fixture");
  fs.writeFileSync(path.join(cudaDir, ".backend-version"), "master-1352-400a530");
  const imageProbes = [];
  t.mock.method(child, "execSync", () => "");
  t.mock.method(child, "spawnSync", (binary, args, options) => {
    if (/nvidia-smi/i.test(binary)) {
      calls.push(args);
      return { status: 0, stdout: rows.join("\n") };
    }
    if (binary === __filename) probes.set(args[0], options.env);
    if (binary === imageServer) {
      imageProbes.push(args);
      return args[0] === "--list-devices"
        ? { status: 0, stdout: "CUDA0\tNVIDIA A16\nCPU\tIntel" }
        : { status: 1, stderr: "Startup model validation failed: cannot read model family" };
    }
    if (args[0] === "--list-devices") return { status: 0,
      stdout: "CUDA0: NVIDIA A16 (16384 MiB, 8064 MiB free)\nVulkan0: NVIDIA A16 (16384 MiB, 8064 MiB free)" };
    return { status: 0, stdout: "--load-mode --lazy-mode --fit --fit-target" };
  });
  let poll, finish, server, now = Date.now();
  t.mock.method(Date, "now", () => now);
  t.mock.method(child, "execFile", (binary, args, options, callback) => {
    assert.match(binary, /nvidia-smi/i);
    calls.push(args);
    finish = callback;
  });
  t.mock.method(globalThis, "setInterval", fn => { poll = fn; }, { times: 1 });
  const listen = http.Server.prototype.listen;
  t.mock.method(http.Server.prototype, "listen", function () {
    server = this;
    return listen.call(this, 0, "127.0.0.1");
  }, { times: 1 });
  require(path.join(root, "scripts/server/serve.cjs"));
  t.after(() => server.close());
  await once(server, "listening");
  const request = async (route, body) => {
    const response = await fetch("http://127.0.0.1:" + server.address().port + "/api/" + route,
      body ? { method: "POST", body: JSON.stringify(body) } : {});
    const json = await response.json();
    assert.equal(response.status, 200, json.error);
    return json;
  };
  const specs = await request("hardware-specs");
  const telemetry = await request("telemetry");
  assert.equal(specs.gpu_name, "2 × NVIDIA A16");
  assert.equal(specs.gpu_vram_gb, 32);
  assert.equal(specs.llm_usable_vram_gb, 6.88);
  assert.equal(telemetry.vram_total_gb, 32);
  assert.equal(telemetry.vram_used_gb, 9);
  assert.equal(telemetry.vram_free_gb, 22.75);
  assert.deepEqual(telemetry.gpus, specs.gpus);
  assert.deepEqual(telemetry.gpus.map(g => g.cuda_index), [null, 0]);

  await t.test("updated image engine uses device enumeration and lists companion sizes separately", async () => {
    const options = await request("backend-options");
    assert.equal(options.cudaAvailable, true);
    assert.deepEqual(imageProbes, [["--list-devices"]]);
    const folder = path.join(root, "app/models");
    const parts = path.join(folder, "components");
    fs.mkdirSync(parts, { recursive: true });
    fs.writeFileSync(path.join(folder, "qwen-image-2.1-omni.gguf"), "weights");
    fs.writeFileSync(path.join(parts, "Qwen3VL-8B-Instruct-Q4_K_M.gguf"), "encoder");
    fs.writeFileSync(path.join(parts, "qwen_image_2.1_vae_bf16.safetensors"), "vae");
    fs.writeFileSync(path.join(parts, "empty.gguf"), "");
    fs.writeFileSync(path.join(parts, "unfinished.gguf.part"), "partial");
    const list = await request("models");
    assert.equal(list.components.length, 2);
    assert.equal(list.models.length, 1);
    assert.equal(list.models[0].sizeBytes, 7);
    assert.equal(list.models[0].componentBytes, 10);
  });

  const header = Buffer.alloc(24);
  header.write("GGUF");
  header.writeUInt32LE(3, 4);
  fs.writeFileSync(path.join(root, "app/llm-models/test.gguf"), header);
  const { effective } = await request("llm/preview", {
    model: "test.gguf", profile: { mode: "custom", extraArgs: "--fit-target 2048" },
  });
  for (const flag of ["--list-devices", "--help"]) {
    const env = probes.get(flag);
    assert.equal(env?.CUDA_VISIBLE_DEVICES, "1", flag);
    if (process.platform === "linux") assert.equal(env.LD_LIBRARY_PATH, __dirname + ":/opt/cuda/lib");
  }
  assert.equal(process.env.LD_LIBRARY_PATH, "/opt/cuda/lib");
  assert.equal(effective.contextPlan.gpuMemory.length, 1);
  assert.equal(effective.contextPlan.gpuMemory[0].uuid, "GPU-bbb");
  assert.equal(effective.contextPlan.gpuMemory[0].usableBytes, (8064 - 2048) * 1024 ** 2);
  assert.match(effective.launchCommand, /--n-gpu-layers -1/);
  assert.doesNotMatch(effective.launchCommand, /--tensor-split|--split-mode|--main-gpu/);
  assert.deepEqual(calls, [NVIDIA_ARGS]);
  now += 5000;
  poll();
  now += 5000;
  poll(); // No concurrent subprocess while the first is still running.
  assert.equal(calls.length, 2);
  finish(new Error("GPU lost"), "Unable to query GPU 0\n" + rows[1]);
  const partial = await request("telemetry");
  assert.equal(partial.gpus.length, 1);
  assert.equal(partial.vram_total_gb, 16);
  assert.equal(partial.gpus[0].index, 1);
  poll();
  finish(null, rows.join("\r\n"));
  assert.equal((await request("telemetry")).vram_total_gb, 32);
  assert.equal(calls.length, 3);
  now += 5000;
  poll();
  finish({ code: "ENOENT" }, "");
  const fallback = await request("telemetry");
  assert.equal(fallback.gpus.length, 1);
  assert.equal(fallback.gpus[0].type, "CUDA");
  assert.equal(fallback.vram_total_gb, 16);
  assert.equal(fallback.vram_free_gb, 7.88);
});
