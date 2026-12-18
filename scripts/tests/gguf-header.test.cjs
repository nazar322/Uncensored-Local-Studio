const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const assert = require("node:assert/strict");
const test = require("node:test");
const { contextMetadata, readGgufArchitecture } = require("../server/gguf-header.cjs");
const { requireGguf } = require("../server/gguf.cjs");

const u32 = n => { const b = Buffer.alloc(4); b.writeUInt32LE(n); return b; };
const u64 = n => { const b = Buffer.alloc(8); b.writeBigUInt64LE(BigInt(n)); return b; };
const str = s => Buffer.concat([u64(Buffer.byteLength(s)), Buffer.from(s)]);
const entry = (key, type, ...parts) => Buffer.concat([str(key), u32(type), ...parts]);
function file(keys, tensors = [], bytes = 0) {
  const header = Buffer.concat([Buffer.from("GGUF"), u32(3), u64(tensors.length), u64(keys.length), ...keys,
    ...tensors.map(([name, offset]) => Buffer.concat([str(name), u32(1), u64(16), u32(0), u64(offset)]))]);
  return Buffer.concat([header, Buffer.alloc((32 - header.length % 32) % 32 + bytes)]);
}
function folder(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "uls-header-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test("GGUF contexts survive large tokenizer arrays, out-of-order keys and unrelated namespaces", t => {
  const dir = folder(t);
  const name = "small.gguf";
  const header = file([
    entry("llama.context_length", 4, u32(1024)),
    entry("test.context_length", 10, u64(131072)),
    entry("general.architecture", 8, str("test")),
    entry("tokenizer.ggml.tokens", 9, u32(8), u64(3), str("one"), str("x".repeat(5 * 1024 ** 2)), str("last")),
    entry("test.attention.head_count_kv", 9, u32(5), u64(2), u32(2), u32(4)),
    entry("test.attention.recurrent_layers", 9, u32(7), u64(2), Buffer.from([0, 1])),
    entry("test.block_count", 4, u32(2)),
  ]);
  fs.writeFileSync(path.join(dir, name), header);
  assert.equal(readGgufArchitecture(header), "test");
  const metadata = contextMetadata(requireGguf(dir, name));
  assert.deepEqual(metadata.fields, {
    context_length: 131072, block_count: 2, "attention.head_count_kv": [2, 4], "attention.recurrent_layers": [0, 1],
  });
  fs.writeFileSync(path.join(dir, name), file([entry("general.architecture", 8, str("test")), entry("test.context_length", 4, u32(2048))]));
  assert.equal(contextMetadata(requireGguf(dir, name)).fields.context_length, 2048);
});

test("split model metadata comes from part one and counts only the actual Engram tensor span", t => {
  const dir = folder(t);
  const first = "pack-00001-of-00002.gguf", second = "pack-00002-of-00002.gguf";
  fs.writeFileSync(path.join(dir, first), file([
    entry("general.architecture", 8, str("qwen4exp")),
    entry("qwen4exp.context_length", 4, u32(1048576)),
  ]));
  fs.writeFileSync(path.join(dir, second), file([], [
    ["other.weight", 128], ["per_layer_token_embd.weight", 64], ["first.weight", 0],
  ], 192));
  const read = () => contextMetadata(requireGguf(dir, second));
  assert.equal(read().fields.context_length, 1048576);
  assert.equal(read().engramBytes, 64);
  fs.writeFileSync(path.join(dir, second), file([], [["per_layer_token_embd.weight", 0]], 128));
  assert.equal(read().engramBytes, 128);
  fs.writeFileSync(path.join(dir, second), file([], [["unrelated.weight", 0]], 256));
  assert.equal(read().engramBytes, 0);
});

test("corrupt offsets, oversized arrays and truncated metadata degrade without large allocations", t => {
  const dir = folder(t);
  const name = "broken.gguf";
  for (const data of [
    file([entry("tokenizer.ggml.tokens", 9, u32(8), u64(2n ** 63n))]),
    file([entry("general.architecture", 8, u64(4000000))]),
    file([entry("general.architecture", 8, str("test"))]).subarray(0, 32),
    file([entry("general.architecture", 8, str("qwen4exp"))], [["per_layer_token_embd.weight", 5000]], 64),
  ]) {
    fs.writeFileSync(path.join(dir, name), data);
    const m = contextMetadata(requireGguf(dir, name));
    assert.deepEqual(m.fields, {});
    assert.equal(m.engramBytes, 0);
  }
});
