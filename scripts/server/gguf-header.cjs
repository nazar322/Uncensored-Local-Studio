const fs = require("node:fs");
const path = require("node:path");

// GGUF v2/v3, little endian. Keep the file cursor bounded even for untrusted
// length fields. Tokenizer arrays often put the tensor directory past 10 MiB.
const WIDTH = [1, 1, 2, 2, 4, 4, 4, 1, 0, 0, 8, 8, 8];
const STRING = 8, ARRAY = 9;
const MAX_HEADER = 64 * 1024 * 1024;
const FIELDS = new Set([
  "context_length", "block_count", "embedding_length", "nextn_predict_layers", "full_attention_interval",
  "attention.head_count", "attention.head_count_kv", "attention.key_length", "attention.value_length",
  "attention.recurrent_layers", "attention.compress_ratios", "attention.indexer.key_length",
  "attention.sliding_window", "attention.kv_lora_rank",
  "ssm.conv_kernel", "ssm.inner_size", "ssm.state_size", "ssm.group_count",
  "ple.layers", "ple.conv_kernel", "ple.ngram_size", "hyper_connection.count",
]);

function readHeader(source, size, onlyArchitecture = false) {
  const page = Buffer.isBuffer(source) ? source : Buffer.allocUnsafe(65536);
  let start = 0, end = Buffer.isBuffer(source) ? size : 0, pos = 0;
  const limit = Math.min(size, MAX_HEADER);
  function check(ok) {
    if (!ok) throw new Error("Invalid or unsupported GGUF header.");
  }
  function skip(n) {
    check(Number.isSafeInteger(n) && n >= 0 && pos + n <= limit);
    pos += n;
  }
  function take(n) {
    const offset = pos;
    skip(n);
    if (pos > end) {
      start = offset;
      end = start + fs.readSync(source, page, 0, Math.min(page.length, limit - start), start);
      check(pos <= end);
    }
    return offset - start;
  }
  const u32 = () => page.readUInt32LE(take(4));
  const u64 = () => Number(page.readBigUInt64LE(take(8)));
  function string() {
    const n = u64();
    check(n <= 1024);
    const i = take(n);
    return page.toString("utf8", i, i + n);
  }
  function integer(type) {
    const i = take(WIDTH[type]);
    if (type === 7) return page[i];
    if (type === 10) return Number(page.readBigUInt64LE(i));
    if (type === 11) return Number(page.readBigInt64LE(i));
    return type % 2 ? page.readIntLE(i, WIDTH[type]) : page.readUIntLE(i, WIDTH[type]);
  }
  let stringsLeft = 2_000_000;
  function value(type, keep) {
    const array = type === ARRAY;
    if (array) type = u32();
    const count = array ? u64() : 1;
    if (type === STRING) {
      stringsLeft -= count;
      check(stringsLeft >= 0);
      for (let i = 0; i < count; i++) skip(u64());
    } else if (!keep || count > 2048 || type === 6 || type === 12) {
      check(WIDTH[type]);
      skip(WIDTH[type] * count);
    } else {
      check(WIDTH[type]);
      return array ? Array.from({ length: count }, () => integer(type)) : integer(type);
    }
  }

  check(u32() === 0x46554747 && [2, 3].includes(u32()));
  const tensors = u64(), keys = u64();
  check(keys <= 65536 && tensors <= 1_000_000);
  let architecture = "", alignment = 32;
  const values = new Map();
  for (let i = 0; i < keys; i++) {
    const key = string(), type = u32();
    if (key === "general.architecture" && type === STRING) {
      architecture = string();
      if (onlyArchitecture) break;
    } else if (key === "general.alignment" && type === 4) {
      alignment = u32();
    } else {
      const relevant = !onlyArchitecture && FIELDS.has(key.slice(key.indexOf(".") + 1));
      const data = value(type, relevant);
      if (data !== undefined) values.set(key, data);
    }
  }
  const fields = {};
  for (const [key, data] of values) {
    if (key.startsWith(architecture + ".")) fields[key.slice(architecture.length + 1)] = data;
  }
  // A secondary shard can have just split.* metadata. Identify the actual
  // lazy tensor by name, never by its shard number or the size of the shard.
  let engramBytes = 0;
  if (!onlyArchitecture && (!architecture || architecture === "qwen4exp") && tensors) {
    const offsets = [];
    let engram;
    for (let i = 0; i < tensors; i++) {
      const name = string(), dims = u32();
      check(dims >= 1 && dims <= 4);
      skip(8 * dims + 4); // shape and type
      const offset = u64();
      if (name === "per_layer_token_embd.weight") engram = offset;
      offsets.push(offset);
    }
    if (engram !== undefined && alignment > 0 && alignment <= 65536) {
      const dataSize = size - Math.ceil(pos / alignment) * alignment;
      let next = dataSize;
      for (const offset of offsets) {
        if (offset > engram && offset < next) next = offset;
      }
      if (next > engram) engramBytes = next - engram;
    }
  }
  return { architecture, fields, engramBytes };
}

function readGgufArchitecture(buffer) {
  try { return readHeader(buffer, buffer.length, true).architecture || null; }
  catch { return null; }
}

const cache = new Map();
function fileHeader(file) {
  const stat = fs.statSync(file);
  const stamp = `${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}:${stat.ino}`;
  const prior = cache.get(file);
  if (prior?.stamp === stamp) return prior.header;
  const fd = fs.openSync(file, "r");
  try {
    const header = readHeader(fd, stat.size);
    if (cache.size >= 128) cache.delete(cache.keys().next().value);
    cache.set(file, { stamp, header });
    return header;
  } finally {
    fs.closeSync(fd);
  }
}

// Read on preview/load only. Keep model listings cheap and let llama.cpp
// handle models with unfamiliar metadata using a conservative context.
function contextMetadata(model) {
  let first;
  try { first = fileHeader(model.modelPath); } catch {}
  const architecture = first?.architecture || model.architecture;
  let engramBytes = first?.engramBytes || 0;
  if (architecture === "qwen4exp") {
    for (const part of model.parts.slice(1)) {
      try { engramBytes += fileHeader(path.join(path.dirname(model.modelPath), part)).engramBytes; } catch {}
    }
  }
  return { architecture, fields: first?.fields || {}, sizeBytes: model.sizeBytes, engramBytes };
}

module.exports = { readGgufArchitecture, contextMetadata };
