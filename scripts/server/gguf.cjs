const fs = require("node:fs");
const path = require("node:path");
const { detectModelKindCached } = require("./model-kind.cjs");

// llama.cpp discovers sibling shards from the path of part 1. Keep the full
// prefix (including any repository subdirectory) and quantization intact.
const SPLIT = /-(\d{5})-of-(\d{5})(\.gguf)$/i;
const MAX_PARTS = 1024;

function ggufParts(name) {
  const match = SPLIT.exec(name);
  if (!match) return [name];
  const index = Number(match[1]);
  const count = Number(match[2]);
  // A user-supplied URL must not turn into an unbounded download queue.
  if (index < 1 || index > count || count > MAX_PARTS) {
    throw new Error(`Invalid GGUF part number or count in ${name}.`);
  }
  const prefix = name.slice(0, match.index);
  return Array.from({ length: count }, (_, i) =>
    `${prefix}-${String(i + 1).padStart(5, "0")}-of-${match[2]}${match[3]}`);
}

function ggufChoices(siblings = []) {
  const names = new Set(siblings.map(item => typeof item === "string" ? item : item?.rfilename));
  const candidates = [];
  for (const name of names) {
    if (!name || !/\.gguf$/i.test(name) || /mmproj|(?:^|\/)(?:mtp|lora)(?:[-_./]|$)|[-_.](?:lora|mtp)\.gguf$/i.test(name)) continue;
    const split = SPLIT.exec(name);
    if (split && (split[1] !== "00001" || !Number(split[2]) || Number(split[2]) > MAX_PARTS)) continue;
    if (split && !ggufParts(name).every(part => names.has(part))) continue;
    candidates.push({ name, base: name.replace(SPLIT, ".gguf").toLowerCase() });
  }
  return candidates;
}

function selectGgufFile(siblings = [], tier = "low") {
  const candidates = ggufChoices(siblings);
  const preferences = tier === "high"
    ? ["q6_k", "q5_k_m", "q4_k_m", "q8_0"]
    : ["q4_k_m", "q4_k_s", "q4_0", "q3_k_m", "iq4_xs"];
  for (const quant of preferences) {
    const match = candidates.find(file => file.base.endsWith(`${quant}.gguf`));
    if (match) return match.name;
  }
  return candidates[0]?.name || "";
}

function ggufSize(siblings, filename) {
  const sizes = new Map(siblings.map(file => [file.rfilename, Number(file.size || file.lfs?.size)]));
  const bytes = ggufParts(filename).map(part => sizes.get(part));
  return bytes.every(size => size > 0) ? bytes.reduce((sum, size) => sum + size, 0) : 0;
}

// Only inspect the header. The Engram shard itself can be larger than free RAM.
function hasGgufHeader(file) {
  const fd = fs.openSync(file, "r");
  try {
    const header = Buffer.alloc(24);
    return fs.readSync(fd, header, 0, header.length, 0) === header.length &&
      header.toString("latin1", 0, 4) === "GGUF";
  } finally {
    fs.closeSync(fd);
  }
}

function inspectGguf(dir, name) {
  if (!name || name !== path.basename(name) || !/\.gguf$/i.test(name)) {
    throw new Error("Select a GGUF text model.");
  }
  const parts = ggufParts(name);
  const missingParts = [];
  let sizeBytes = 0;
  for (const [i, part] of parts.entries()) {
    const file = path.join(dir, part);
    try {
      const stat = fs.statSync(file);
      if (!stat.isFile() || (parts.length > 1 && !hasGgufHeader(file))) {
        missingParts.push(i + 1);
        continue;
      }
      sizeBytes += stat.size;
    } catch {
      missingParts.push(i + 1);
    }
  }
  const filename = parts[0];
  const modelPath = path.join(dir, filename);
  const detected = missingParts.includes(1) ? { kind: "unknown" } : detectModelKindCached(modelPath);
  const architecture = detected.kind === "text" ? detected.detail.toLowerCase() : "";
  return { filename, modelPath, parts, missingParts, sizeBytes, architecture, detectedKind: detected.kind };
}

function requireGguf(dir, name) {
  const model = inspectGguf(dir, name);
  if (model.missingParts.length) {
    const first = model.parts[model.missingParts[0] - 1];
    throw new Error(`Missing or unreadable GGUF file: ${first}. Keep all parts in the same folder.`);
  }
  return model;
}

function listGgufModels(dir, names) {
  const groups = new Map();
  for (const name of names) {
    if (!/\.gguf$/i.test(name)) continue;
    try {
      const first = name.replace(SPLIT, "-00001-of-$2$3");
      if (!groups.has(first)) groups.set(first, inspectGguf(dir, name));
    } catch {
      // A malformed shard name should not hide other models in the folder.
    }
  }
  return [...groups.values()];
}

// Snapshot the installed model IDs once, before accepting imports or downloads.
// Even an empty library needs a snapshot so later additions survive a restart.
function loadGlobalProfileDefaults(file, dir) {
  const read = () => {
    const ids = JSON.parse(fs.readFileSync(file, "utf8"));
    if (!Array.isArray(ids) || !ids.every(id => typeof id === "string")) {
      throw new Error("Invalid list of existing model IDs.");
    }
    return new Set(ids);
  };
  if (fs.existsSync(file)) return read();
  const installed = listGgufModels(dir, fs.readdirSync(dir).filter(name => !name.startsWith("._")))
    .filter(model => !/mmproj/i.test(model.filename))
    .map(model => model.filename);
  try {
    fs.writeFileSync(file, JSON.stringify(installed, null, 2) + "\n", { flag: "wx" });
  } catch (err) {
    if (err.code === "EEXIST") return read();
    throw err;
  }
  return new Set(installed);
}

function ggufLoadOptions(architecture, settings, supports) {
  const { mmap, mlock, gpuLayers } = settings;
  const loadMode = supports("--load-mode");
  const engramOnDemand = architecture === "qwen4exp" && settings.lazyMode !== "off" && mmap && loadMode && supports("--lazy-mode");
  const args = [];
  if (engramOnDemand) {
    args.push("--load-mode", "mmap", "--lazy-mode", "on");
    // In b13415 lazy PLE is CPU-backed by default. A manual tensor
    // override disables llama.cpp's automatic GPU fit on larger models.
    if (gpuLayers < 0 && supports("--fit")) {
      args.push("--fit", "on");
    } else if (supports("--override-tensor")) {
      args.push("--override-tensor", "per_layer_token_embd=CPU");
    }
  } else if (loadMode) {
    args.push("--load-mode", mmap ? (mlock ? "mmap+mlock" : "mmap") : (mlock ? "mlock" : "none"));
    if (architecture === "qwen4exp" && supports("--lazy-mode")) args.push("--lazy-mode", "off");
  } else {
    if (mlock) args.push("--mlock");
    if (mmap) args.push("--mmap");
  }
  return { args, engramOnDemand };
}

module.exports = {
  ggufParts, ggufChoices, selectGgufFile, ggufSize, hasGgufHeader, inspectGguf,
  requireGguf, listGgufModels, loadGlobalProfileDefaults, ggufLoadOptions,
};
