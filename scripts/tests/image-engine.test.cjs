const assert = require("node:assert/strict");
const child = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const { activateImageEngine, requireImageDevice } = require("../server/image-engine.cjs");

const release = "master-1352-400a530";
const help = "--listen-port <int> --model <path> --diffusion-model --llm_vision --lora-model-dir --list-devices";
const cudaFiles = ["cublas64_12.dll", "cublasLt64_12.dll", "cudart64_12.dll"];

function fixture(t, id = "cuda", platform = "win32") {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "uls engine-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const parent = path.join(root, platform === "win32" ? "win" : platform === "darwin" ? "mac" : "linux");
  const dir = path.join(parent, id);
  const stage = path.join(parent, "." + id + "-new-fixture");
  const old = dir + ".previous";
  const exe = platform === "win32" ? "sd-" + id + ".exe" : platform === "darwin" ? "sd" : "sd-server-" + id;
  for (const folder of [dir, stage]) {
    fs.mkdirSync(folder, { recursive: true });
    fs.writeFileSync(path.join(folder, exe), folder === dir ? "old" : "new");
    if (platform === "win32") {
      fs.writeFileSync(path.join(folder, "stable-diffusion.dll"), "library");
      if (id === "cuda") for (const dll of cudaFiles) fs.writeFileSync(path.join(folder, dll), "runtime");
    }
  }
  const read = (folder, name = exe) => fs.readFileSync(path.join(folder, name), "utf8");
  const install = () => activateImageEngine(id, stage, release, root, platform);
  const rollback = () => activateImageEngine(id, undefined, undefined, root, platform);
  return { dir, stage, old, exe, read, install, rollback };
}

function mockEngine(t, devices = "CUDA0\tTest GPU\nCPU\tProcessor") {
  return t.mock.method(child, "spawnSync", (binary, args, options) => {
    assert.equal(options.cwd, path.dirname(binary));
    assert.ok(options.timeout > 0);
    assert.equal(options.windowsHide, true);
    if (args[0] === "--help") return { status: 0, stdout: help };
    assert.deepEqual(args, ["--list-devices"]);
    return { status: 0, stdout: devices, stderr: "load_backend: loaded CUDA backend" };
  });
}

test("Windows refuses empty executables, missing DLLs and incomplete CUDA runtimes before switching", t => {
  const { dir, stage, old, exe, install, read } = fixture(t);
  const probe = mockEngine(t);
  for (const name of [exe, "stable-diffusion.dll", ...cudaFiles]) {
    const file = path.join(stage, name);
    fs.writeFileSync(file, "");
    assert.throws(install, /Missing or empty/);
    fs.unlinkSync(file);
    assert.throws(install, /Missing or empty/);
    fs.writeFileSync(file, "restored");
    assert.equal(read(dir), "old");
    assert.ok(!fs.existsSync(old));
    assert.ok(!fs.existsSync(path.join(stage, ".backend-version")));
  }
  assert.equal(probe.mock.callCount(), 0);
});

test("a failed startup, unrecognized server or CPU-only fallback preserves the installed GPU engine", t => {
  const { dir, stage, old, read, install } = fixture(t);
  const probe = mockEngine(t, "CPU\tIntel\nCUDA error: initialization failed");
  probe.mock.mockImplementationOnce(() => ({ status: 1, stderr: "startup failed" }));
  assert.throws(install, /startup failed/);
  probe.mock.mockImplementationOnce(() => ({ status: 0, stdout: "usage: sd-cli" }));
  assert.throws(install, /compatible/);
  assert.throws(install, /did not report a cuda0/);
  assert.equal(read(dir), "old");
  assert.equal(read(stage), "new");
  assert.ok(!fs.existsSync(old));
});

test("verified Windows upgrade retains the previous engine and manual rollback pauses auto-update", t => {
  const { dir, stage, old, read, install, rollback } = fixture(t);
  const probe = mockEngine(t);
  install();
  assert.equal(read(dir), "new");
  assert.equal(read(dir, ".backend-version").trim(), release);
  assert.equal(read(old), "old");
  assert.ok(!fs.existsSync(stage));
  // Pre-update builds could run as a server but had no --list-devices option.
  probe.mock.mockImplementationOnce(() => ({ status: 0, stdout: "--listen-port <int> --model <file>" }));
  rollback();
  assert.equal(read(dir), "old");
  assert.equal(read(old), "new");
  assert.ok(fs.existsSync(path.join(dir, ".keep-version")));
  assert.ok(!fs.existsSync(path.join(dir, ".backend-version")));
});

test("a failed directory rename puts the old Linux engine back", t => {
  const { dir, stage, old, read, install } = fixture(t, "cpu", "linux");
  mockEngine(t);
  const rename = fs.renameSync;
  t.mock.method(fs, "renameSync", (from, to) => {
    if (from === stage) throw new Error("locked");
    return rename(from, to);
  });
  assert.throws(install, /locked/);
  assert.equal(read(dir), "old");
  assert.equal(read(stage), "new");
  assert.ok(!fs.existsSync(old));
});

test("device discovery distinguishes Vulkan adapters and ignores diagnostic text", t => {
  const { dir, exe } = fixture(t, "vulkan", "linux");
  const binary = path.join(dir, exe);
  mockEngine(t, "ggml_vulkan: Vulkan0 disabled\nVulkan1\tTest GPU\nCPU\tIntel");
  requireImageDevice(binary, "vulkan1");
  assert.throws(() => requireImageDevice(binary, "vulkan0"), /vulkan0/);
  assert.throws(() => requireImageDevice(binary, "cuda0"), /cuda0/);
});

test("Metal upgrade keeps the legacy Core ML environment outside the engine swap", t => {
  const { dir, old, read, install, rollback } = fixture(t, "metal", "darwin");
  const parent = path.dirname(dir);
  fs.renameSync(path.join(dir, "sd"), path.join(parent, "sd"));
  fs.rmdirSync(dir);
  const venv = path.join(parent, "coreml_venv");
  fs.mkdirSync(venv);
  fs.writeFileSync(path.join(venv, "test"), "unchanged");
  mockEngine(t, "Metal0\tApple GPU\nCPU\tApple");
  install();
  assert.equal(read(old), "old");
  rollback();
  assert.equal(read(dir), "old");
  assert.equal(read(venv, "test"), "unchanged");
  assert.ok(!fs.existsSync(path.join(old, "coreml_venv")));
});
