import React, { useEffect, useState } from "react";
import { Check, File, Loader2 } from "lucide-react";
import { downloadSelection, getDownloadOptions } from "../services/api";
import ModelDialog from "./ModelDialog";

function size(bytes) {
  if (bytes === 0) return "0 B";
  if (bytes == null) return "Unknown";
  return bytes >= 1e9 ? `${(bytes / 1e9).toFixed(2)} GB` : `${(bytes / 1e6).toFixed(1)} MB`;
}

function DownloadFile({ part }) {
  return <li className="model-file">
    {part.present ? <Check size={15} /> : <File size={15} />}
    <span>{part.name}</span>
    <span>{part.present ? "On disk · " : ""}{size(part.size || null)}</span>
  </li>;
}

export default function DownloadOptions({ source, onClose, onStarted }) {
  const [catalog, setCatalog] = useState(null);
  const [variantId, setVariantId] = useState("");
  const [projectorId, setProjectorId] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    const controller = new AbortController();
    getDownloadOptions(source.url, source.library, controller.signal).then(result => {
      if (controller.signal.aborted) return;
      setVariantId(result.selected);
      const recommended = result.projectors.find(p => p.id === source.projectorId);
      setProjectorId(recommended?.id || result.projectors.find(p => p.parts[0].present)?.id || "");
      setCatalog(result);
    }).catch(err => { if (!controller.signal.aborted) setError(err.message); });
    return () => controller.abort();
  }, [source]);

  const variant = catalog?.variants.find(v => v.id === variantId);
  const projector = catalog?.projectors.find(p => p.id === projectorId);
  const files = [...(variant?.parts || []), ...(projector?.parts || [])];
  const pending = files.filter(part => !part.present);
  const sum = parts => parts.every(part => part.size) ? parts.reduce((n, part) => n + part.size, 0) : null;
  const remaining = sum(pending);
  const insufficient = catalog?.availableBytes != null && remaining > catalog.availableBytes;
  const conflict = files.find(part => part.conflict);
  const submit = async () => {
    setBusy(true);
    setError("");
    try {
      const job = await downloadSelection(source.url, source.library, {
        sha: catalog.sha, variant: variant.id, projector: projectorId,
      });
      onStarted(job.filename);
    } catch (err) {
      setError(err.message);
      setBusy(false);
    }
  };
  return (
    <ModelDialog title="Download model" busy={busy} onClose={onClose}
      subtitle={catalog ? `${catalog.repo} · ${catalog.revision}` : source.name || "Hugging Face"}
      footer={<>
        <button type="button" className="btn" disabled={busy} onClick={onClose}>Cancel</button>
        <button type="button" className="btn btn-primary" disabled={!variant || busy || insufficient || !!conflict} onClick={submit}>
          {busy ? "Preparing…" : !variant ? "Download" : !pending.length ? "Verify files" :
            remaining ? `Download ${size(remaining)}` : "Download"}
        </button>
      </>}>
      {!catalog && !error && <p role="status"><Loader2 size={15} className="models-spin" /> Reading repository files…</p>}
      {variant && <>
        <label>Quantization
          <select value={variantId} onChange={e => { setVariantId(e.target.value); setError(""); }}>
            {catalog.variants.map(v => {
              const repeated = catalog.variants.some(item => item.id !== v.id && item.label === v.label);
              const path = repeated ? v.id.replace(/(?:-\d{5}-of-\d{5})?\.gguf$/i, "") : "";
              return <option key={v.id} value={v.id}>
                {[v.label, size(v.size || null), v.parts.length > 1 ? `${v.parts.length} parts` : "1 file",
                  v.parts.every(p => p.present) && "On disk", path].filter(Boolean).join(" · ")}
              </option>;
            })}
          </select>
        </label>
        <div>
          <h3>Required files</h3>
          <ul className="model-files">{variant.parts.map(part => <DownloadFile part={part} key={part.name} />)}</ul>
          {variant.parts.length > 1 && <p className="model-hint">All parts are required. ULS verifies existing files and reuses them.</p>}
        </div>
        {catalog.projectors.length > 0 && <>
          <label>Vision projector (optional)
            <select value={projectorId} onChange={e => { setProjectorId(e.target.value); setError(""); }}>
              <option value="">Text only</option>
              {catalog.projectors.map(p => <option key={p.id} value={p.id}>
                {p.id} · {size(p.size || null)}{p.parts[0].present ? " · On disk" : ""}
              </option>)}
            </select>
          </label>
          <p className="model-hint">Choose a matching projector for image input. You can add it later.</p>
        </>}
        <div className="model-summary">
          <strong>Selected {size(sum(files))}</strong>
          <span>To download {size(remaining)}</span>
          {catalog.availableBytes != null && <span>{size(catalog.availableBytes)} free</span>}
        </div>
        {insufficient && <p role="alert">Not enough free space. Choose a smaller quantization or free up disk space.</p>}
        {conflict && <p role="alert">A local file has a different size. Move {conflict.name} aside before downloading.</p>}
      </>}
      {error && <p role="alert">{error}</p>}
    </ModelDialog>
  );
}
