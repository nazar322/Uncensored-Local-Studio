// Shared by the portable installers, in-app downloads and the server's GPU check.
// A server can print --help even when a loadable ggml backend is missing.
const fs = require("node:fs");
const path = require("node:path");
const child = require("node:child_process");

function probe(binary, flag) {
  const dir = path.dirname(binary);
  const env = { ...process.env };
  const libraryPath = process.platform === "darwin" ? "DYLD_LIBRARY_PATH" : "LD_LIBRARY_PATH";
  if (process.platform !== "win32") {
    env[libraryPath] = [dir, env[libraryPath]].filter(Boolean).join(path.delimiter);
  }
  const { status, error, stdout, stderr } = child.spawnSync(binary, [flag], {
    cwd: dir, env, encoding: "utf8", timeout: 10000, windowsHide: true,
  });
  if (error || status !== 0) {
    const detail = error?.message || stderr?.trim().slice(-320) || "exit code " + status;
    throw new Error(path.basename(binary) + " " + flag + " failed (" + detail + ").");
  }
  return [stdout, stderr].filter(Boolean).join("\n");
}

function requireImageDevice(binary, device) {
  const output = probe(binary, "--list-devices");
  // Device rows are "CUDA0<TAB>GPU name". Diagnostics can mention CUDA even if no GPU loaded.
  const devices = output.split(/\r?\n/).map(line => line.trim().match(/^(CPU|Metal\d*|CUDA\d+|Vulkan\d+)(?=\s|:|$)/i)?.[1]?.toLowerCase());
  if (!devices.some(name => name === device || name?.replace(/\d+$/, "") === device)) {
    throw new Error("The image engine did not report a " + device + " device.");
  }
}

function enginePaths(id, root, platform) {
  const win = platform === "win32";
  const mac = platform === "darwin";
  if (mac ? id !== "metal" : !["cpu", "cuda", "vulkan"].includes(id)) {
    throw new Error("Unsupported image backend: " + id);
  }
  const dir = path.join(root, mac ? "mac" : win ? "win" : "linux", id);
  const executable = mac ? "sd" : win ? "sd-" + id + ".exe" : "sd-server-" + id;
  return { dir, executable };
}

function validateEngine(dir, executable, id, release) {
  const binary = path.join(dir, executable);
  const required = [executable];
  if (executable.endsWith(".exe")) {
    required.push("stable-diffusion.dll");
    if (id === "cuda" && release) required.push("cublas64_12.dll", "cublasLt64_12.dll", "cudart64_12.dll");
  }
  for (const file of required) {
    const stat = fs.statSync(path.join(dir, file), { throwIfNoEntry: false });
    if (!stat?.isFile() || !stat.size) throw new Error("Missing or empty image engine file: " + file);
  }
  const help = probe(binary, "--help");
  if (!help.includes("--listen-port") || !help.includes("--model ")) {
    throw new Error("The executable is not a compatible stable-diffusion.cpp server.");
  }
  // Rollback targets and the older macOS release predate device enumeration.
  if (release && !release.includes("master-685-") &&
      !["--list-devices", "--diffusion-model", "--llm_vision", "--lora-model-dir"].every(flag => help.includes(flag))) {
    throw new Error("The new image engine lacks required Qwen Image 2.1 options.");
  }
  if (help.includes("--list-devices")) {
    const vulkan = String(process.env.SD_VULKAN_DEVICE || process.env.UAIS_VULKAN_DEVICE || "").match(/^(?:vulkan)?(\d+)$/i);
    const device = id === "vulkan" && vulkan ? "vulkan" + vulkan[1] : id === "cuda" ? "cuda0" : id;
    requireImageDevice(binary, device);
  }
}

// Use sibling directories so renames stay on one filesystem. The live directory
// is never populated file by file, including during a two-archive CUDA update.
function activateImageEngine(id, staging, release, root = path.resolve(__dirname, "../../app/backend"), platform = process.platform) {
  const { dir, executable } = enginePaths(id, root, platform);
  const previous = dir + ".previous";
  const pending = dir + ".swapping";
  const rollback = !staging;
  const source = rollback ? previous : path.resolve(staging);
  if (path.dirname(source) !== path.dirname(dir) || (!rollback && !path.basename(source).startsWith("." + id + "-new-"))) {
    throw new Error("Expected a staging folder beside " + dir);
  }
  if (!rollback && !release) throw new Error("Missing image engine release.");
  if (fs.existsSync(pending)) throw new Error("Unfinished image engine update. Check " + pending);
  if (rollback && !fs.existsSync(previous)) throw new Error("No previous " + id + " engine is available.");
  validateEngine(source, executable, id, release);
  if (rollback) {
    fs.writeFileSync(path.join(source, ".keep-version"), "Automatic updates paused after rollback.\n");
  } else {
    fs.writeFileSync(path.join(source, ".backend-version"), release + "\n");
  }

  // Legacy Macs kept Metal alongside a Python environment. Leave that directory intact.
  const parent = path.dirname(dir);
  if (id === "metal" && !fs.existsSync(dir) && !fs.existsSync(previous) && fs.existsSync(path.join(parent, "sd"))) {
    fs.mkdirSync(previous);
    for (const file of fs.readdirSync(parent).filter(name => /^(sd|version\.txt)$|\.(dylib|metallib)$/.test(name))) {
      fs.copyFileSync(path.join(parent, file), path.join(previous, file === "version.txt" ? ".backend-version" : file));
    }
  }
  const hadEngine = fs.existsSync(dir);
  if (hadEngine) fs.renameSync(dir, pending);
  try {
    fs.renameSync(source, dir);
  } catch (err) {
    if (hadEngine) fs.renameSync(pending, dir);
    throw err;
  }
  if (hadEngine) {
    try {
      if (!rollback) fs.rmSync(previous, { recursive: true, force: true });
      fs.renameSync(pending, previous);
    } catch (err) {
      fs.renameSync(dir, source);
      fs.renameSync(pending, dir);
      throw err;
    }
  }
}

if (require.main === module) {
  const [command, id, staging, release] = process.argv.slice(2);
  try {
    if (command === "rollback") activateImageEngine(id);
    else if (command === "install" && staging && release) activateImageEngine(id, staging, release);
    else throw new Error("Expected install <backend> <folder> <release> or rollback <backend>.");
    console.log(id + (command === "rollback" ? " restored. Automatic updates paused for this backend." : " image engine verified."));
  } catch (err) {
    console.error(err.message);
    process.exitCode = 1;
  }
}

module.exports = { activateImageEngine, requireImageDevice };
