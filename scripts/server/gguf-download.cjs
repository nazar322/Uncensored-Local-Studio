const fs = require("node:fs");
const path = require("node:path");
const { createHash, randomUUID } = require("node:crypto");
const { pipeline } = require("node:stream/promises");
const { ggufParts, hasGgufHeader } = require("./gguf.cjs");

// Generate only siblings of the chosen quantization. Preserve the repository,
// revision, subfolder and query string, even when the link is to the last part.
function ggufDownloadPlan(url, filename) {
  const remote = new URL(url);
  const paths = ggufParts(remote.pathname);
  const names = ggufParts(filename);
  if (names.length !== paths.length || path.basename(filename) !== filename ||
      !/\.gguf$/i.test(filename) || /[\\/:]/.test(filename)) {
    throw new Error("Keep the numbered GGUF suffix when naming a split model.");
  }
  return names.map((name, index) => {
    remote.pathname = paths[index];
    return { filename: name, url: remote.href };
  });
}

function applyGgufMetadata(files, repositoryFilename, detail) {
  const siblings = new Map(detail.siblings.map(item => [item.rfilename, item]));
  return ggufParts(repositoryFilename).map((name, index) => {
    const entry = siblings.get(name);
    if (!entry) throw new Error(`The repository is missing ${name}.`);
    const file = files[index];
    const url = new URL(file.url);
    if (/^[0-9a-f]{40}$/i.test(detail.sha)) {
      url.pathname = url.pathname.replace(/\/resolve\/[^/]+\//, `/resolve/${detail.sha}/`);
    }
    return { ...file, url: url.href, size: Number(entry.size || entry.lfs?.size || 0), sha256: entry.lfs?.sha256 };
  });
}

async function checkExisting(file, dest, signal, onProgress) {
  if (!fs.lstatSync(dest, { throwIfNoEntry: false })) return 0;
  const stat = fs.statSync(dest);
  let valid = stat.isFile() && (!file.size || file.size === stat.size) && hasGgufHeader(dest);
  if (valid && file.sha256) {
    const hash = createHash("sha256");
    let bytes = 0;
    for await (const chunk of fs.createReadStream(dest, { signal, highWaterMark: 1024 ** 2 })) {
      hash.update(chunk);
      bytes += chunk.length;
      onProgress(bytes);
    }
    valid = hash.digest("hex") === file.sha256;
  }
  if (!valid) throw new Error(`${file.filename} does not match the selected model. Move it aside and retry.`);
  return stat.size;
}

// Each completed part survives cancellation so a retry does not re-download
// gigabytes. Only publish a part after the stream has closed and passed checks.
async function downloadGgufParts(dir, files, state, signal, checkSpace) {
  const total = files.every(file => file.size > 0) ? files.reduce((sum, file) => sum + file.size, 0) : 0;
  state.totalBytes = total;
  if (total) {
    const needed = files.reduce((sum, file) =>
      sum + (fs.existsSync(path.join(dir, file.filename)) ? 0 : file.size), 0);
    if (needed) checkSpace(dir, needed);
  }
  let completed = 0;
  for (const [index, file] of files.entries()) {
    signal.throwIfAborted();
    const dest = path.join(dir, file.filename);
    Object.assign(state, { part: index + 1, speed: "Checking files", eta: -1 });
    const report = (bytes, expected) => {
      state.downloadedBytes = completed + bytes;
      const fraction = total ? state.downloadedBytes / total : (index + (expected ? bytes / expected : 0)) / files.length;
      state.progress = Math.min(99, Math.floor(100 * fraction));
    };
    const existing = await checkExisting(file, dest, signal, bytes => report(bytes, file.size));
    if (existing) {
      report(existing, existing);
      completed += existing;
      continue;
    }
    const temp = path.join(dir, `.${randomUUID()}.part`);
    try {
      const response = await fetch(file.url, { signal, headers: { "Accept-Encoding": "identity" } });
      const length = Number(response.headers.get("content-length")) || 0;
      const expected = file.size || length;
      try {
        if (response.status !== 200 || /text\/html/i.test(response.headers.get("content-type") || "") ||
            (file.size && length && file.size !== length)) {
          throw new Error(`Unexpected response for ${file.filename} (HTTP ${response.status}). Check the file URL.`);
        }
        if (!total) checkSpace(dir, expected);
      } catch (err) {
        await response.body?.cancel();
        throw err;
      }
      const hash = file.sha256 ? createHash("sha256") : null;
      let bytes = 0;
      const started = Date.now();
      await pipeline(response.body, async function* (stream) {
        for await (const chunk of stream) {
          hash?.update(chunk);
          bytes += chunk.length;
          const rate = bytes * 1000 / Math.max(1, Date.now() - started);
          state.speed = `${(rate / 1024 ** 2).toFixed(1)} MB/s`;
          report(bytes, expected);
          state.eta = total ? Math.max(0, Math.round((total - state.downloadedBytes) / rate)) : -1;
          yield chunk;
        }
      }, fs.createWriteStream(temp, { flags: "wx" }), { signal });
      signal.throwIfAborted();
      if ((expected && bytes !== expected) || !hasGgufHeader(temp) ||
          (hash && hash.digest("hex") !== file.sha256)) {
        throw new Error(`Invalid or incomplete GGUF part: ${file.filename}. Retry the download.`);
      }
      if (fs.lstatSync(dest, { throwIfNoEntry: false })) throw new Error(`${file.filename} already exists.`);
      fs.renameSync(temp, dest);
      completed += bytes;
    } finally {
      fs.rmSync(temp, { force: true });
    }
  }
  Object.assign(state, { totalBytes: completed, downloadedBytes: completed, progress: 100, eta: 0, speed: "Complete" });
}

module.exports = { ggufDownloadPlan, applyGgufMetadata, downloadGgufParts };
