const path = require("node:path");
const fs = require("node:fs");
const { ggufChoices, ggufParts, selectGgufFile } = require("./gguf.cjs");
const { ggufDownloadPlan, applyGgufMetadata } = require("./gguf-download.cjs");

function repositorySource(url) {
  const parsed = new URL(url);
  const [owner, name, action, revision, ...parts] = parsed.pathname.split("/").filter(Boolean);
  if (parsed.protocol !== "https:" || !/^(?:www\.)?huggingface\.co$/i.test(parsed.hostname) ||
      ![owner, name].every(s => s && /^[\w.-]+$/.test(s)) ||
      (action && (!["blob", "resolve", "tree"].includes(action) || !revision))) {
    throw new Error("Use a Hugging Face model repository or GGUF file link.");
  }
  const requested = action && action !== "tree" ? parts.map(decodeURIComponent).join("/") : "";
  if (requested && !/\.gguf$/i.test(requested)) throw new Error("Choose a GGUF file or the model repository.");
  return { repo: owner + "/" + name, revision: decodeURIComponent(revision || "main"), requested };
}

function catalogFor(source, detail, dir, library) {
  if (!/^[a-f0-9]{40}$/i.test(detail.sha) || !Array.isArray(detail.siblings)) {
    throw new Error("Could not identify this Hugging Face revision.");
  }
  const { repo, requested } = source;
  const entries = new Map(detail.siblings.map(file => [file.rfilename, file]));
  const candidates = ggufChoices(detail.siblings);
  const vision = [...entries.keys()].filter(file => /mmproj.*\.gguf$/i.test(file) && !/-\d{5}-of-\d{5}\.gguf$/i.test(file));
  const counts = new Map();
  for (const name of [...candidates.map(v => v.name), ...vision]) {
    const base = path.posix.basename(name).toLowerCase();
    counts.set(base, (counts.get(base) || 0) + 1);
  }
  const describe = id => {
    const base = path.posix.basename(id);
    const local = counts.get(base.toLowerCase()) > 1 ? id.replaceAll("/", "--") : base;
    const prefix = repo.replace("/", "--") + "--";
    const remoteNames = ggufParts(id);
    const describeLocal = filename => ggufParts(filename).map((dest, i) => {
      const name = remoteNames[i];
      const file = entries.get(name);
      const size = Number(file.size || file.lfs?.size || 0);
      if (/[\\/:*?"<>|\x00-\x1f]/.test(dest) || path.basename(dest) !== dest) {
        throw new Error("The repository contains an invalid local filename.");
      }
      const stat = fs.statSync(path.join(dir, dest), { throwIfNoEntry: false });
      return { name, size, present: !!(size && stat?.isFile() && stat.size === size), conflict: !!stat && !!size && stat.size !== size };
    });
    // The library prefixes filenames with the repository. A pasted file URL
    // normally keeps its original name. Reuse either set and verify it on disk.
    const primary = library ? prefix + local : local;
    const alternate = library ? local : prefix + local;
    const preferred = describeLocal(primary);
    const other = describeLocal(alternate);
    const existingBytes = parts => parts.reduce((sum, part) => sum + (part.present ? part.size : 0), 0);
    const useOther = !other.some(part => part.conflict) && existingBytes(other) > existingBytes(preferred);
    const filename = useOther ? alternate : primary;
    const parts = useOther ? other : preferred;
    const stem = base.replace(/(?:-\d{5}-of-\d{5})?\.gguf$/i, "");
    const quant = stem.match(/(?:^|[-.])((?:(?:AD|UD)-)?(?:I?Q\d[\w.]*|BF16|F16|F32|MXFP4|FP8))$/i);
    return { id, filename, label: quant?.[1] || stem, parts,
      size: parts.every(part => part.size) ? parts.reduce((sum, part) => sum + part.size, 0) : 0 };
  };
  const variants = candidates.map(item => describe(item.name)).sort((a, b) => a.size - b.size);
  if (!variants.length) throw new Error("No complete GGUF models were found in this revision.");
  const selected = requested ? ggufParts(requested)[0] : selectGgufFile(detail.siblings);
  if (!variants.some(v => v.id === selected)) throw new Error("This file is not a complete GGUF model. Check the other parts or choose the repository.");
  const projectors = vision.map(describe);
  let availableBytes = null;
  if (fs.statfsSync) {
    const stat = fs.statfsSync(dir);
    availableBytes = Number(stat.bavail) * Number(stat.bsize);
  }
  return { repo, revision: source.revision, sha: detail.sha, variants, projectors, selected, availableBytes };
}

// Recreate all destinations and URLs from the pinned repository metadata. The
// browser chooses IDs only, and cannot remove individual shards from the plan.
function selectedFiles(catalog, detail, selection) {
  const variant = catalog.variants.find(v => v.id === selection.variant);
  const projector = catalog.projectors.find(p => p.id === selection.projector);
  if (!variant || (selection.projector && !projector) || selection.sha !== catalog.sha) {
    throw new Error("The selected files are unavailable. Reopen the download options.");
  }
  const files = [variant, projector].filter(Boolean).flatMap(item => {
    const file = item.id.split("/").map(encodeURIComponent).join("/");
    const url = `https://huggingface.co/${catalog.repo}/resolve/${catalog.sha}/${file}`;
    return applyGgufMetadata(ggufDownloadPlan(url, item.filename), item.id, detail);
  });
  return { files, projector: projector?.filename || null };
}

module.exports = { repositorySource, catalogFor, selectedFiles };
