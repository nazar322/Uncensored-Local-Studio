const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const { pathToFileURL } = require("node:url");
const { findMultiFileModel, buildModelArgs, describeMissingComponents, componentsDir, componentBytes } = require("../server/multi-file-models.cjs");

const root = path.resolve(__dirname, "..", "..");
const MODEL = "qwen-image-2.1-omni-v0.2-Q4_K_M.gguf";

function withModels(files, run) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pls-models-"));
  try {
    fs.mkdirSync(componentsDir(dir));
    files.forEach((file) => fs.writeFileSync(path.join(componentsDir(dir), file), "test weights"));
    run(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

test("only Qwen Image 2.1 is treated as a multi-file model", () => {
  assert.ok(findMultiFileModel(MODEL));
  for (const other of ["qwen-image-Q8_0.gguf", "qwen2.5-coder-0.5b-instruct-q4_k_m.gguf", "CyberRealistic_V8_FP16.safetensors", "flux1-dev.gguf", "qwen_image_2.1_vae_bf16.safetensors", "qwen-image-2.10.gguf"]) {
    assert.equal(findMultiFileModel(other), null, other);
  }
});

test("single-file checkpoints still launch with --model", () => {
  assert.deepEqual(buildModelArgs("/m/sd15.safetensors", "/m"), ["--model", "/m/sd15.safetensors"]);
});

test("Qwen launches with its companion files", () => {
  withModels(["Qwen3VL-8B-Instruct-Q4_K_M.gguf", "qwen_image_2.1_vae_bf16.safetensors"], (dir) => {
    const model = path.join(dir, MODEL);
    const args = buildModelArgs(model, dir);
    assert.equal(args[args.indexOf("--diffusion-model") + 1], model);
    assert.ok(args.includes("--llm") && args.includes("--vae") && args.includes("--lora-model-dir"));
    assert.ok(!args.includes("--model") && !args.includes("--llm_vision"));
    assert.equal(describeMissingComponents(model, dir), null);
  });
});

test("Qwen counts its four companions exactly once without charging SD models or partial downloads", async () => {
  const { QWEN_SPEED_LORA } = await import("../../app/frontend/src/utils/qwenImage.js");
  const files = findMultiFileModel(MODEL).components.map(item => item.filename);
  assert.equal(files.length, 4);
  assert.ok(files.includes(QWEN_SPEED_LORA));
  withModels([...files, "unrelated.gguf", "other.part"], dir => {
    const bytes = Buffer.byteLength("test weights");
    assert.equal(componentBytes(MODEL, dir), 4 * bytes);
    assert.equal(componentBytes("sdxl.safetensors", dir), 0);
    const args = buildModelArgs(MODEL, dir);
    assert.ok(args.includes("--llm_vision"));
    assert.ok(!args.includes(undefined));
    assert.ok(!args.some(arg => arg.endsWith(QWEN_SPEED_LORA)));
    fs.truncateSync(path.join(componentsDir(dir), files[0]));
    assert.equal(componentBytes(MODEL, dir), 3 * bytes);
    assert.match(describeMissingComponents(MODEL, dir), /text encoder/);
  });
});

test("an 8 GiB GPU gets an offload warning for the entire Qwen bundle, even with a second idle GPU", async () => {
  const { imageMemoryWarning } = await import("../../app/frontend/src/utils/imageMemory.js");
  const { normalizeModel } = await import("../../app/frontend/src/services/api.js");
  const GiB = 1024 ** 3;
  const model = normalizeModel({ filename: MODEL, sizeBytes: 4 * GiB, componentBytes: 7 * GiB });
  const telemetry = { gpu_name: "NVIDIA GTX 1080", vram_free_gb: 23, gpus: [
    { index: 0, cuda_index: 0, vram_total_gb: 8, vram_free_gb: 7 },
    { index: 1, cuda_index: 1, vram_total_gb: 16, vram_free_gb: 16 },
  ] };
  const gpu = { backendType: "cuda", useGpu: true };
  const warning = imageMemoryWarning(model, telemetry, gpu);
  assert.equal(warning.modelSizeGb, 11);
  assert.equal(warning.freeVramGb, 7);
  assert.equal(warning.multiFile, true);
  assert.equal(imageMemoryWarning(model, telemetry, { backendType: "cpu" }), null);
  assert.equal(imageMemoryWarning(model, telemetry, { backendType: "vulkan" }, { vulkanDeviceIndex: 1 }), null);
  assert.equal(imageMemoryWarning({ sizeBytes: 4 * GiB }, telemetry, gpu), null);
  assert.equal(imageMemoryWarning({ sizeBytes: 7 * GiB }, telemetry, gpu).multiFile, false);
});

test("Qwen defaults apply on the first load, preserve user changes and do not leak the sampler to SD", async () => {
  const { imageLaunchSettings, QWEN_DEFAULTS, isQwenImage21 } = await import("../../app/frontend/src/utils/qwenImage.js");
  const original = { sampler: "euler_a", backendType: "cuda", steps: 21 };
  const qwen = imageLaunchSettings(MODEL, "sdxl.safetensors", original);
  assert.deepEqual(qwen, { ...original, ...QWEN_DEFAULTS });
  assert.equal(imageLaunchSettings(MODEL, MODEL, { ...qwen, steps: 35 }).steps, 35);
  assert.equal(imageLaunchSettings("sdxl.safetensors", MODEL, qwen).sampler, "euler_a");
  assert.equal(imageLaunchSettings("other.ckpt", "sd15.ckpt", original), original);
  assert.equal(isQwenImage21("qwen_image_2.1_vae_bf16.safetensors"), false);
});

test("edited photos keep their shape", async () => {
  const { editSize } = await import(pathToFileURL(path.join(root, "app/frontend/src/utils/qwenImage.js")).href);
  assert.deepEqual(editSize(1000, 1000, 1024, 1024), { width: 1024, height: 1024 });
  const wide = editSize(1920, 1080, 1024, 1024);
  assert.ok(Math.abs(wide.width / wide.height - 16 / 9) < 0.06 && wide.width % 32 === 0 && wide.height % 32 === 0);
});

test("Qwen Image 2.1 files are recognised as image models", () => {
  assert.ok(require("../server/model-kind.cjs").IMAGE_ARCHITECTURES.has("qwen_image21"));
});

test("missing companion files are named", () => {
  withModels(["qwen_image_2.1_vae_bf16.safetensors"], (dir) => {
    assert.match(describeMissingComponents(path.join(dir, MODEL), dir), /Qwen3VL-8B-Instruct-Q4_K_M\.gguf/);
  });
});

test("Qwen requests use the speed LoRA and send photos as references", async () => {
  const originalFetch = global.fetch;
  const originalWindow = global.window;
  const calls = [];
  global.window = { location: { protocol: "http:" } };
  global.fetch = async (url, options) => {
    calls.push({ url, body: JSON.parse(options.body) });
    return { ok: true, status: 200, json: async () => ({ images: ["iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Wl2nWQAAAAASUVORK5CYII="] }) };
  };
  try {
    const { generateImage } = await import(`${pathToFileURL(path.join(root, "app/frontend/src/services/api.js")).href}?qwen-test`);
    const base = { width: 1216, height: 684, steps: 8, cfgScale: 1, seed: 1, sampler: "euler" };
    await generateImage("make it night", "", base, MODEL, "data:image/png;base64,QUJD");
    await generateImage("a cat", "", { ...base, cfgScale: 5, steps: 35 }, MODEL, null);
    await generateImage("a cat", "", base, "sd15.safetensors", "data:image/png;base64,QUJD");
    await generateImage("a cat", "", base, "sdxl.safetensors", null);
    assert.ok(calls[0].url.endsWith("/sdapi/v1/txt2img"));
    assert.deepEqual(calls[0].body.extra_images, ["QUJD"]);
    assert.equal(calls[0].body.lora.length, 1);
    assert.equal(calls[0].body.height % 32, 0);
    assert.equal(calls[1].body.lora, undefined);
    assert.equal(calls[1].body.extra_images, undefined);
    assert.ok(calls[2].url.endsWith("/sdapi/v1/img2img"));
    assert.ok(calls[3].url.endsWith("/sdapi/v1/txt2img"));
    for (const { body } of calls.slice(2)) {
      assert.equal(body.lora, undefined);
      assert.equal(body.extra_images, undefined);
      assert.equal(body.height, 684);
    }
  } finally {
    global.fetch = originalFetch;
    global.window = originalWindow;
  }
});

test("the image proxy only drops Origin for the app's own page", () => {
  const server = fs.readFileSync(path.join(root, "scripts/server/serve.cjs"), "utf8");
  const source = server.match(/function isSameOriginRequest\(req\) \{[\s\S]*?\n\}/)[0];
  const isSameOriginRequest = new Function(`${source}; return isSameOriginRequest;`)();
  const request = (origin) => ({ headers: { host: "localhost:1420", origin } });
  assert.equal(isSameOriginRequest(request("http://localhost:1420")), true);
  assert.equal(isSameOriginRequest(request("https://evil.example")), false);
  assert.equal(isSameOriginRequest(request("null")), false);
  assert.equal(isSameOriginRequest(request(undefined)), false);
});
