import React, { useEffect, useState } from "react";
import { Check, Copy, Gauge, RotateCcw } from "lucide-react";
import ModelDialog from "./ModelDialog";
import ModelOptimization from "./ModelOptimization";
import { getModelProperties, modelDisplayName, previewLlm, saveModelProfile } from "../services/api";

const modes = { auto: "Automatic", global: "Global settings", custom: "Custom" };
const switches = [[true, "On"], [false, "Off"]];
const cacheTypes = [["q4_0", "Q4_0"], ["q8_0", "Q8_0"], ["f16", "F16"]];

function Command({ command, title }) {
  const [copied, setCopied] = useState(false);
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(command);
      setCopied(true);
      setTimeout(() => setCopied(false), 1800);
    } catch {
      setCopied("error");
    }
  };
  return (
    <details className="model-command">
      <summary>{title}</summary>
      <pre>{command}</pre>
      <button className="btn" onClick={copy} type="button">
        {copied === true ? <Check size={14} /> : <Copy size={14} />}
        {copied === "error" ? "Select the command to copy it manually" : copied ? "Copied" : "Copy command"}
      </button>
    </details>
  );
}

export default function ModelProperties({ model, globals, onClose, onSaved }) {
  const [info, setInfo] = useState(null);
  const [draft, setDraft] = useState(null);
  const [preview, setPreview] = useState(null);
  const [supported, setSupported] = useState([]);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [advanced, setAdvanced] = useState(false);
  const [showOptimizer, setShowOptimizer] = useState(false);
  const filename = model.filename;
  const defaultMode = model.defaultProfileMode || "auto";

  useEffect(() => {
    let active = true;
    getModelProperties(filename).then(result => {
      if (!active) return;
      setInfo(result);
      setDraft(result.profile || { mode: defaultMode });
      if (result.optimizing === filename) setShowOptimizer(true);
    }).catch(err => { if (active) setError(err.message); });
    return () => { active = false; };
  }, [filename, defaultMode]);

  useEffect(() => {
    if (!draft) return;
    const controller = new AbortController();
    const { signal } = controller;
    setPreview(null);
    setError("");
    const timer = setTimeout(() => {
      previewLlm(filename, globals, draft, signal).then(result => {
        if (signal.aborted) return;
        setPreview(result.effective);
        setSupported(result.supportedArgs);
      }).catch(err => { if (!signal.aborted) setError(err.message); });
    }, 220);
    return () => { clearTimeout(timer); controller.abort(); };
  }, [filename, globals, draft]);

  const save = async load => {
    setBusy(true);
    try {
      await saveModelProfile(filename, globals, draft);
      onSaved(load);
    } catch (err) {
      setError(err.message);
      setBusy(false);
    }
  };
  const custom = draft?.mode === "custom";
  const overrides = draft?.overrides || {};
  const update = (key, value) => {
    const next = { ...overrides };
    if (value === undefined) delete next[key];
    else next[key] = value;
    setDraft({ ...draft, overrides: next });
  };
  const numeric = (key, label, min, max, fallback) => (
    <label>{label}
      <input type="number" min={min} max={max} step="1" value={overrides[key] ?? ""}
        placeholder={`Global (${globals?.[key] ?? fallback})`}
        onChange={e => update(key, e.target.value === "" ? undefined : Number(e.target.value))} />
    </label>
  );
  const select = (key, label, options) => (
    <label>{label}
      <select value={String(overrides[key] ?? "")}
        onChange={e => update(key, options.find(([id]) => String(id) === e.target.value)?.[0])}>
        <option value="">Use global</option>
        {options.map(([id, text]) => <option key={String(id)} value={String(id)}>{text}</option>)}
      </select>
    </label>
  );
  const reset = profile => { setDraft(profile); setAdvanced(false); };
  if (showOptimizer && info) {
    return <ModelOptimization filename={filename} globals={globals} draft={draft} preview={preview}
      info={info} onBack={async profile => {
        if (profile) reset(profile);
        setShowOptimizer(false);
        try { setInfo(await getModelProperties(filename)); } catch (err) { setError(err.message); }
      }} />;
  }
  return (
    <ModelDialog title="Model properties" subtitle={modelDisplayName(filename)}
      busy={busy} onClose={onClose} footer={<>
        <button type="button" className="model-dialog-link" disabled={!info || busy}
          onClick={() => reset({ mode: defaultMode })}><RotateCcw size={14} />Reset</button>
        <button type="button" className="btn" disabled={!preview || busy} onClick={() => setShowOptimizer(true)}>
          <Gauge size={15} />Optimize
        </button>
        <button type="button" className="btn" disabled={!preview || busy} onClick={() => save(false)}>Save</button>
        <button type="button" className="btn btn-primary" disabled={!preview || busy} onClick={() => save(true)}>
          {info?.running ? "Save & reload" : "Save & load"}
        </button>
      </>}>
      {!draft && !error && <p role="status">Reading model settings…</p>}
      {draft && <>
        <div className="model-mode" role="group" aria-label="Launch configuration">
          {Object.entries(modes).map(([mode, label]) => (
            <button key={mode} type="button" aria-pressed={draft.mode === mode}
              onClick={() => setDraft({ ...draft, mode })}>{label}</button>
          ))}
        </div>
        <p className="model-hint">{custom
          ? "Only the values you change override global settings for this model."
          : draft.mode === "auto" ? "ULS chooses the backend, GPU layers and context using your hardware and the model."
          : "Uses your current Text generation settings, including future changes."}</p>
        {custom && <>
          <div className="model-tabs">
            <button type="button" aria-pressed={!advanced} onClick={() => setAdvanced(false)}>Performance</button>
            <button type="button" aria-pressed={advanced} onClick={() => setAdvanced(true)}>Advanced</button>
          </div>
          {!advanced ? <div className="model-fields">
            {select("preferredBackend", "Backend", [["auto", "Auto"], ...info.backends.map(b => [b.key, b.key.toUpperCase()])])}
            {numeric("gpuLayers", "GPU layers (−1 for auto)", -1, 999, -1)}
            {numeric("threads", "CPU threads", 1, 64, 4)}
            {numeric("contextSize", "Context size (0 for auto)", 0, 32768, 0)}
            {numeric("batchSize", "Batch size", 64, 2048, 512)}
            {numeric("ubatchSize", "Micro batch size", 32, 2048, 512)}
            {select("cacheTypeK", "Key cache", cacheTypes)}
            {select("cacheTypeV", "Value cache", cacheTypes)}
            {select("flashAttn", "Flash attention", switches)}
            {select("cachePrompt", "Prompt cache", switches)}
          </div> : <>
            <div className="model-fields">
              {select("mmap", "Memory mapping", switches)}
              {select("mlock", "Lock memory (CPU only)", switches)}
              {model.architecture === "qwen4exp" &&
                select("lazyMode", "Engram loading", [["auto", "Auto"], ["on", "On demand from disk"], ["off", "In memory"]])}
            </div>
            {model.architecture === "qwen4exp" && preview && !preview.engramOnDemand &&
              <p className="model-hint">Loading Engram into memory can exceed available RAM. To read from SSD on demand, enable memory mapping and select On demand from disk.</p>}
            <label>Additional llama.cpp arguments
              <textarea spellCheck={false} rows={3} placeholder="--fit-target 1024" maxLength={4096}
                value={draft.extraArgs || ""} onChange={e => setDraft({ ...draft, extraArgs: e.target.value })} />
            </label>
            <details>
              <summary>Supported arguments</summary>
              <p className="model-hint">Separate flags with spaces or line breaks. ULS controls files, networking and settings shown above.</p>
              <div className="model-flag-list">{supported.map(flag => <code key={flag}>{flag}</code>)}</div>
            </details>
          </>}
        </>}
        {preview ? <>
          <div className="model-summary">
            <strong>{preview.backendKey.toUpperCase()}</strong>
            <span>{preview.threads} threads</span>
            <span>{preview.gpuLayers < 0 ? "Auto GPU layers" : `${preview.gpuLayers} GPU layers`}</span>
            <span>{preview.contextSize.toLocaleString()} context</span>
            {preview.engramOnDemand && <span>Engram on demand</span>}
          </div>
          <Command title="Preview launch command" command={preview.launchCommand} />
        </> : !error && <p role="status">Checking launch settings…</p>}
        {info.running?.launchCommand && <Command title="Currently running command" command={info.running.launchCommand} />}
        {info.lastWorkingProfile &&
          <button type="button" className="model-dialog-link" onClick={() => reset(info.lastWorkingProfile)}>
            Restore last working settings
          </button>}
        {info.running && <p className="model-hint">Save applies on the next load. Reload restarts this model now.</p>}
      </>}
      {error && <p role="alert">{error}</p>}
    </ModelDialog>
  );
}
