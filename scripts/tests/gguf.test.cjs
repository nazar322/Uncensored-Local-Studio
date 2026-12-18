const assert = require("node:assert/strict");
const { createHash } = require("node:crypto");
const fs = require("node:fs");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const {
  ggufParts, selectGgufFile, ggufSize, requireGguf, listGgufModels, loadGlobalProfileDefaults, ggufLoadOptions,
} = require("../server/gguf.cjs");
const { ggufDownloadPlan, applyGgufMetadata, downloadGgufParts } = require("../server/gguf-download.cjs");

const first = "Qwen4-AD-IQ2_XS-00001-of-00002.gguf";
const second = "Qwen4-AD-IQ2_XS-00002-of-00002.gguf";

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "uls-gguf-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function gguf(arch) {
  const header = Buffer.alloc(24);
  header.write("GGUF");
  header.writeUInt32LE(3, 4);
  if (!arch) return header;
  header.writeBigUInt64LE(1n, 16);
  const str = value => {
    const size = Buffer.alloc(8);
    size.writeBigUInt64LE(BigInt(value.length));
    return Buffer.concat([size, Buffer.from(value)]);
  };
  return Buffer.concat([header, str("general.architecture"), Buffer.from([8, 0, 0, 0]), str(arch)]);
}

test("existing text models keep global defaults across restarts, including incomplete split sets", t => {
  const dir = tempDir(t);
  const file = path.join(dir, "llm-profile-defaults.json");
  for (const name of [second, "old.gguf", "mmproj-old.gguf", "._metadata.gguf", "pending.gguf.part"]) {
    fs.writeFileSync(path.join(dir, name), gguf("llama"));
  }
  const existing = loadGlobalProfileDefaults(file, dir);
  assert.deepEqual(existing, new Set([first, "old.gguf"]));
  fs.writeFileSync(path.join(dir, first), gguf("qwen4exp"));
  fs.writeFileSync(path.join(dir, "new.gguf"), gguf("llama"));
  for (const part of [first, second]) fs.writeFileSync(path.join(dir, "new-" + part), gguf("qwen4exp"));
  const restarted = loadGlobalProfileDefaults(file, dir);
  assert.deepEqual(restarted, existing);
  assert(restarted.has(requireGguf(dir, second).filename));
  assert(!restarted.has(requireGguf(dir, "new-" + second).filename));
});

test("an initially empty library keeps automatic defaults when files arrive while ULS is closed", t => {
  const dir = tempDir(t);
  const file = path.join(dir, "llm-profile-defaults.json");
  assert.equal(loadGlobalProfileDefaults(file, dir).size, 0);
  fs.writeFileSync(path.join(dir, "new.gguf"), gguf("llama"));
  assert.equal(loadGlobalProfileDefaults(file, dir).size, 0);
});

test("an unreadable defaults list is never replaced with the current library", t => {
  const dir = tempDir(t);
  const file = path.join(dir, "llm-profile-defaults.json");
  fs.writeFileSync(file, '"invalid"');
  assert.throws(() => loadGlobalProfileDefaults(file, dir), /Invalid list/);
  assert.equal(fs.readFileSync(file, "utf8"), '"invalid"');
});

test("a split model has one name and one total size, even when opened from part 2", t => {
  const dir = tempDir(t);
  fs.writeFileSync(path.join(dir, second), gguf());
  const list = () => listGgufModels(dir, [second, first, "pending.gguf.part"]);
  assert.deepEqual(list()[0].missingParts, [1]);
  assert.throws(() => requireGguf(dir, second), /00001-of-00002/);
  fs.writeFileSync(path.join(dir, first), gguf("qwen4exp"));
  const model = requireGguf(dir, second);
  assert.deepEqual(list(), [model]);
  assert.equal(model.filename, first);
  assert.equal(model.architecture, "qwen4exp");
  assert.equal(model.sizeBytes, gguf("qwen4exp").length + gguf().length);
  fs.writeFileSync(path.join(dir, second), "bad part");
  assert.deepEqual(list()[0].missingParts, [2]);
  assert.throws(() => requireGguf(dir, first), /00002-of-00002/);
  fs.writeFileSync(path.join(dir, "Qwen4.gguf"), gguf("llama"));
  assert.equal(requireGguf(dir, "Qwen4.gguf").architecture, "llama");
  assert.throws(() => requireGguf(dir, "../other.gguf"));
});

test("the catalogue selects complete quantizations in one folder and sums all parts", () => {
  const preferred = ggufParts("Q4/Model-Q4_K_M-00002-of-00002.gguf");
  const files = ["mmproj-Q4_K_M.gguf", "mtp-Q4_K_M.gguf", "x-LoRA.gguf", "other/" + second,
    "folder/" + second, "folder/" + first, preferred[0]];
  assert.equal(selectGgufFile(files), "folder/" + first);
  assert.equal(selectGgufFile([...files, preferred[1]]), preferred[0]);
  assert.equal(selectGgufFile([first, "other/" + second]), "");
  assert.equal(selectGgufFile(["x-Q4_K_M.gguf", "x-Q6_K.gguf"], "high"), "x-Q6_K.gguf");
  const siblings = [{ rfilename: first, size: 12709689632 }, { rfilename: second, lfs: { size: 11520258240 } }];
  assert.equal(ggufSize(siblings, second), 24229947872);
  assert.equal(ggufSize(siblings.slice(0, 1), first), 0);
});

test("lazy Engram reads require Qwen4 metadata, mmap and a compatible backend", () => {
  const settings = { mmap: true, mlock: true, gpuLayers: -1 };
  const supports = () => true;
  const auto = ggufLoadOptions("qwen4exp", settings, supports);
  assert.equal(auto.engramOnDemand, true);
  assert.deepEqual(auto.args, ["--load-mode", "mmap", "--lazy-mode", "on", "--fit", "on"]);
  const manual = ggufLoadOptions("qwen4exp", { ...settings, gpuLayers: 12 }, supports);
  assert.deepEqual(manual.args.slice(-2), ["--override-tensor", "per_layer_token_embd=CPU"]);
  assert.deepEqual(ggufLoadOptions("qwen35", settings, supports).args, ["--load-mode", "mmap+mlock"]);
  assert.equal(ggufLoadOptions("qwen4exp", { ...settings, mmap: false }, supports).engramOnDemand, false);
  assert.equal(ggufLoadOptions("qwen4exp", settings, f => f !== "--lazy-mode").engramOnDemand, false);
  assert.deepEqual(ggufLoadOptions("qwen4exp", settings, () => false).args, ["--mlock", "--mmap"]);
});

test("file links preserve subdirectories and query, pin one revision and reject ambiguous sets", () => {
  const url = "https://huggingface.co/org/model/resolve/v6/A%20B/" + second + "?download=true";
  const files = ggufDownloadPlan(url, "org--model--" + second);
  assert.equal(files[0].filename, "org--model--" + first);
  assert.equal(files[0].url, url.replace(second, first));
  const sha = "a".repeat(40);
  const siblings = [first, second].map(name => ({ rfilename: "A B/" + name, lfs: { size: 234, sha256: "b".repeat(64) } }));
  const pinned = applyGgufMetadata(files, "A B/" + first, { siblings, sha });
  assert.equal(pinned[1].url, url.replace("/v6/", "/" + sha + "/"));
  assert.equal(pinned[0].sha256, siblings[0].lfs.sha256);
  assert.throws(() => applyGgufMetadata(files, "A B/" + first, { siblings: siblings.slice(0, 1) }), /missing/);
  assert.throws(() => ggufDownloadPlan(url, "renamed.gguf"));
  assert.throws(() => ggufDownloadPlan(url, "../" + first));
  assert.throws(() => ggufParts("m-00003-of-00002.gguf"));
  assert.throws(() => ggufParts("m-00001-of-99999.gguf"));
});

async function downloadFixture(t, handle) {
  const dir = tempDir(t);
  const requests = [];
  const data = [gguf("qwen4exp"), gguf()];
  const server = http.createServer((req, res) => {
    const i = ["/" + first, "/" + second].indexOf(req.url);
    requests.push(i);
    if (!handle?.(i, res, data[i])) res.end(data[i]);
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => {
    server.close();
    server.closeAllConnections();
  });
  const url = `http://127.0.0.1:${server.address().port}/${second}`;
  const files = ggufDownloadPlan(url, second).map((file, i) => ({
    ...file, size: data[i].length, sha256: createHash("sha256").update(data[i]).digest("hex"),
  }));
  return { dir, requests, data, files };
}

test("cancelling part 2 keeps the first file, then a retry checks and reuses it", async t => {
  const controller = new AbortController();
  const { dir, requests, files, data } = await downloadFixture(t, (i, res, bytes) => {
    if (i === 1 && !controller.signal.aborted) {
      res.write(bytes.subarray(0, 5));
      setImmediate(() => controller.abort());
      return true;
    }
  });
  const sizes = [];
  const checkSpace = (_, size) => sizes.push(size);
  await assert.rejects(downloadGgufParts(dir, files, {}, controller.signal, checkSpace), { name: "AbortError" });
  assert.deepEqual(fs.readdirSync(dir), [first]);
  const state = {};
  await downloadGgufParts(dir, files, state, new AbortController().signal, checkSpace);
  assert.deepEqual(requests, [0, 1, 1]);
  const total = data[0].length + data[1].length;
  assert.deepEqual(sizes, [total, data[1].length]);
  assert.equal(state.progress, 100);
  assert.equal(state.downloadedBytes, total);
  assert.deepEqual(fs.readFileSync(path.join(dir, second)), data[1]);
});

test("a wrong hash or HTML response never publishes a corrupt part", async t => {
  const { dir, files } = await downloadFixture(t, (i, res) => {
    if (i === 1) {
      res.setHeader("Content-Type", "text/html");
      res.end("<html>Sign in</html>");
      return true;
    }
  });
  const run = () => downloadGgufParts(dir, files, {}, new AbortController().signal, () => {});
  const sha = files[0].sha256;
  files[0].sha256 = "0".repeat(64);
  await assert.rejects(run(), /Invalid or incomplete/);
  assert.deepEqual(fs.readdirSync(dir), []);
  files[0].sha256 = sha;
  await assert.rejects(run(), /Unexpected response/);
  assert.deepEqual(fs.readdirSync(dir), [first]);
  files[0].sha256 = "0".repeat(64);
  await assert.rejects(run(), /does not match/);
  assert.deepEqual(fs.readFileSync(path.join(dir, first)), gguf("qwen4exp"));
});

test("direct GGUF links without repository metadata still validate the file header", async t => {
  const { dir, files } = await downloadFixture(t, (i, res) => {
    if (i === 1) {
      res.end(Buffer.alloc(24));
      return true;
    }
  });
  const plan = ggufDownloadPlan(files[1].url, second);
  await assert.rejects(downloadGgufParts(dir, plan, {}, new AbortController().signal, () => {}), /Invalid or incomplete/);
  assert.deepEqual(fs.readdirSync(dir), [first]);
});
