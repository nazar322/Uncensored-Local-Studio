const os = require("node:os");

// Only launch settings belong here. Prompt text and sampling options stay in the chat.
const DEFAULTS = {
  preferredBackend: "auto", contextSize: 0, gpuLayers: -1, parallelSlots: 1,
  threads: Math.min(16, Math.max(4, os.cpus().length - 2)),
  batchSize: 512, ubatchSize: 512, cacheTypeK: "q8_0", cacheTypeV: "q8_0",
  mmap: true, mlock: false, lazyMode: "auto", flashAttn: true, cachePrompt: true,
};
const MAX_CONTEXT_SIZE = 1024 * 1024;
const ranges = { contextSize: [0, MAX_CONTEXT_SIZE], parallelSlots: [1, 16], threads: [1, 64], gpuLayers: [-1, 999], batchSize: [64, 2048], ubatchSize: [32, 2048] };
const choices = {
  cacheTypeK: ["q4_0", "q8_0", "f16"], cacheTypeV: ["q4_0", "q8_0", "f16"],
  lazyMode: ["auto", "on", "off"],
};
function invalid(message) {
  return Object.assign(new Error(message), { code: "INVALID_LAUNCH", statusCode: 400 });
}

function validateRange(key, value) {
  const [min, max] = ranges[key];
  if (!Number.isInteger(value) || value < min || value > max || (key === "contextSize" && value > 0 && value < 512)) {
    throw invalid(`Invalid ${key}. Use ${key === "contextSize" ? "0 or 512" : min} to ${max}.`);
  }
}

function normalizeProfile(profile = { mode: "global" }) {
  if (!["global", "auto", "custom"].includes(profile?.mode)) throw invalid("Select a launch mode.");
  if (profile.mode !== "custom") return { mode: profile.mode };
  const overrides = {};
  for (const [key, value] of Object.entries(profile.overrides || {})) {
    if (!Object.hasOwn(DEFAULTS, key)) throw invalid(`Unknown launch setting: ${key}.`);
    if (ranges[key]) {
      validateRange(key, value);
    } else if (choices[key] ? !choices[key].includes(value) :
      key === "preferredBackend" ? typeof value !== "string" || !/^[a-z0-9_-]{1,32}$/i.test(value) : typeof value !== "boolean") {
      throw invalid(`Invalid ${key}.`);
    }
    overrides[key] = value;
  }
  const extraArgs = profile.extraArgs ?? "";
  if (typeof extraArgs !== "string" || extraArgs.length > 4096) throw invalid("Use up to 4096 characters for extra arguments.");
  return { mode: "custom", overrides, extraArgs: extraArgs.trim() };
}

function resolveSettings(globalSettings = {}, profile) {
  const { mode, overrides, extraArgs } = normalizeProfile(profile);
  const result = { ...DEFAULTS };
  if (mode !== "auto") {
    for (const key of Object.keys(DEFAULTS)) {
      if (globalSettings[key] != null) result[key] = globalSettings[key];
    }
  }
  // Concurrency is a serving preference even when the hardware profile is automatic.
  result.parallelSlots = globalSettings.parallelSlots ?? DEFAULTS.parallelSlots;
  Object.assign(result, overrides);
  validateRange("parallelSlots", result.parallelSlots);
  validateRange("contextSize", result.contextSize);
  return {
    ...result, profileMode: mode, extraArgs: extraArgs || "",
    enableThinking: globalSettings.enableThinking === true,
    performanceProfile: mode === "global" ? globalSettings.performanceProfile || "balanced" : mode,
    mmproj: globalSettings.mmproj,
  };
}

// Expose tuning switches only. File paths, network bindings, model selection and
// options already managed by ULS never pass through the free-form field.
const tuning = {
  "--fit-target": "MiB", "--threads-batch": "1–64", "--cache-ram": "MiB",
  "--n-cpu-moe": "1–999", "--cpu-moe": "", "--no-warmup": "", "--no-kv-offload": "",
  "--no-op-offload": "", "--no-repack": "", "--no-host": "", "--swa-full": "",
  "--cpu-strict": "0|1", "--cpu-strict-batch": "0|1", "--poll-batch": "0|1",
  "--rope-scaling": "none|linear|yarn", "--rope-scale": "factor",
  "--rope-freq-base": "frequency", "--rope-freq-scale": "factor",
  "--no-cont-batching": "", "--no-cache-idle-slots": "", "--kv-unified": "",
};
function availableTuning(supports) {
  return Object.entries(tuning).filter(([flag]) => supports(flag)).map(([flag, value]) => [flag, value].filter(Boolean).join(" "));
}

function parseTuning(source, supports, managed = []) {
  const args = [];
  const tokens = source.trim().split(/\s+/).filter(Boolean);
  while (tokens.length) {
    const [flag, inline] = tokens.shift().split(/=(.*)/s);
    if (managed.includes(flag) || !Object.hasOwn(tuning, flag)) {
      throw invalid(`${flag} is managed by ULS or unavailable. Choose a supported tuning flag.`);
    }
    if (!supports(flag)) throw invalid(`${flag} is unsupported by the selected llama.cpp build.`);
    if (args.includes(flag)) throw invalid(`${flag} is specified twice.`);
    args.push(flag);
    const type = tuning[flag];
    if (!type) {
      if (inline !== undefined) throw invalid(`${flag} takes no value.`);
      continue;
    }
    const value = (inline ?? tokens.shift() ?? "").replace(/^(['"])(.*)\1$/, "$2");
    let valid;
    if (type === "MiB") {
      const sizes = value.split(",");
      valid = sizes.length <= (flag === "--fit-target" ? 16 : 1) &&
        sizes.every(size => /^\d+$/.test(size) && Number(size) <= 1048576);
    } else if (type === "factor" || type === "frequency") {
      valid = /^\d*\.?\d+$/.test(value) && Number(value) > 0 && Number.isFinite(Number(value));
    } else if (type.includes("–")) {
      valid = /^\d+$/.test(value) && Number(value) > 0 && Number(value) <= Number(type.split("–")[1]);
    } else valid = type.split("|").includes(value);
    if (!valid) throw invalid(`${flag} expects ${type}.`);
    args.push(value);
  }
  for (const [a, b] of [["--cpu-moe", "--n-cpu-moe"], ["--rope-scale", "--rope-freq-scale"]]) {
    if (args.includes(a) && args.includes(b)) throw invalid(`Use either ${a} or ${b}.`);
  }
  return args;
}

function commandText(binary, args, windows = process.platform === "win32") {
  const quote = value => /^[a-z0-9_./:\\,=-]+$/i.test(value) ? value :
    "'" + value.replaceAll("'", windows ? "''" : "'\\''") + "'";
  return (windows ? "& " : "") + [binary, ...args].map(quote).join(" ");
}

function workingProfile(settings) {
  const overrides = Object.fromEntries(Object.keys(DEFAULTS).map(key => [key, settings[key]]));
  overrides.preferredBackend = settings.backendKey;
  return normalizeProfile({ mode: "custom", overrides, extraArgs: settings.extraArgs });
}

module.exports = { MAX_CONTEXT_SIZE, normalizeProfile, resolveSettings, parseTuning, availableTuning, commandText, workingProfile, invalid };
