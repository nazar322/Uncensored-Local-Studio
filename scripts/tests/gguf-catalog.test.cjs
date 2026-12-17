const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { repositorySource, catalogFor, selectedFiles } = require("../server/gguf-catalog.cjs");

const one = "Model-AD-IQ2_XS-00001-of-00002.gguf";
const two = "Model-AD-IQ2_XS-00002-of-00002.gguf";
const single = "Instruct-Q4_K_M.gguf";
const mmproj = "mmproj-f16.gguf";
const sha = "b".repeat(40);
const detail = {
  sha, siblings: [one, two, single, mmproj, "mmproj-Q8_0.gguf", "MTP-Q8_0.gguf", "model-LoRA.gguf",
    "other/" + single, "incomplete/" + one, "README.md"].map((rfilename, i) =>
    ({ rfilename, size: 100 + i, lfs: { sha256: "a".repeat(64) } })),
};
const source = repositorySource("https://huggingface.co/org/model/blob/v6/" + two + "?download=true");
function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "uls-catalog-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test("repo, revision and file links identify the right HF source", () => {
  assert.deepEqual(source, { repo: "org/model", revision: "v6", requested: two });
  assert.equal(repositorySource("https://huggingface.co/org/model").revision, "main");
  assert.equal(repositorySource("https://huggingface.co/org/model/tree/v6").revision, "v6");
  assert.equal(repositorySource("https://huggingface.co/org/model/resolve/main/A%20B/m.gguf").requested, "A B/m.gguf");
  assert.throws(() => repositorySource("https://invalid.example/org/model"));
  assert.throws(() => repositorySource("https://huggingface.co/org/model/blob/v6/README.md"));
});

test("catalogue separates optional vision files, unrelated weights and complete quantizations", t => {
  const catalog = catalogFor(source, detail, tempDir(t), false);
  assert.equal(catalog.selected, one);
  assert.equal(catalog.variants.length, 3);
  assert.equal(catalog.projectors.length, 2);
  assert.equal(catalog.variants.find(v => v.id === one).size, 201);
  assert.equal(catalog.variants.find(v => v.id === one).label, "AD-IQ2_XS");
  assert.equal(catalog.variants.find(v => v.id === single).label, "Q4_K_M");
  assert.equal(new Set(catalog.variants.map(v => v.filename)).size, 3);
  assert.throws(() => catalogFor({ ...source, requested: "incomplete/" + one }, detail, tempDir(t), false));
});

test("a selection pins every required shard and only the requested optional file", t => {
  const catalog = catalogFor(source, detail, tempDir(t), true);
  const selection = { variant: one, sha };
  const text = selectedFiles(catalog, detail, selection);
  assert.equal(text.projector, null);
  assert.deepEqual(text.files.map(f => f.filename), [one, two].map(name => "org--model--" + name));
  assert.equal(text.files[1].url, `https://huggingface.co/org/model/resolve/${sha}/${two}`);
  const vision = selectedFiles(catalog, detail, { ...selection, variant: single, projector: mmproj });
  assert.equal(vision.projector, "org--model--" + mmproj);
  assert.deepEqual(vision.files.map(f => f.size), [102, 103]);
  assert(vision.files.every(f => f.sha256 === "a".repeat(64)));
  for (const override of [{ variant: two }, { projector: "other.gguf" }, { variant: mmproj }, { sha: "old" }]) {
    assert.throws(() => selectedFiles(catalog, detail, { ...selection, ...override }), /unavailable/);
  }
});

test("switching between direct URLs and library downloads reuses an existing set", t => {
  const dir = tempDir(t);
  fs.writeFileSync(path.join(dir, one), Buffer.alloc(100));
  const library = catalogFor(source, detail, dir, true);
  const partial = library.variants.find(v => v.id === one);
  assert.equal(partial.filename, one);
  assert.deepEqual(partial.parts.map(p => p.present), [true, false]);
  fs.writeFileSync(path.join(dir, "org--model--" + single), Buffer.alloc(102));
  const direct = catalogFor(source, detail, dir, false);
  assert.equal(direct.variants.find(v => v.id === single).filename, "org--model--" + single);
  fs.writeFileSync(path.join(dir, two), Buffer.alloc(1));
  assert.equal(catalogFor(source, detail, dir, false).variants.find(v => v.id === one).parts[1].conflict, true);
});
