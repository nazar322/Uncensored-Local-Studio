import React, { useEffect, useMemo, useState } from "react";
import { Check, Copy, Gauge, RotateCcw } from "lucide-react";
import ModelDialog from "./ModelDialog";
import ModelOptimization from "./ModelOptimization";
import { getModelProperties, modelDisplayName, saveModelProfile } from "../services/api";
import { ContextEstimate, ContextSize, useLaunchPreview } from "./ContextSize";
import { responseLimit } from "../utils/responseTokens";
import { contextProfile } from "../utils/contextSize";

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
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [advanced, setAdvanced] = useState(false);
  const [budgetInput, setBudgetInput] = useState(null);
  const [showOptimizer, setShowOptimizer] = useState(false);
  const filename = model.filename;
  const defaultMode = model.defaultProfileMode || "auto";

  useEffect(() => {
    let active = true;
    getModelProperties(filename).then(result => {
      if (!active) return;
      setInfo(result);
      setBudgetInput(result.reasoningBudget > 0 ? String(result.reasoningBudget) : null);
      setDraft(result.profile || { mode: defaultMode });
      if (result.optimizing === filename) setShowOptimizer(true);
    }).catch(err => { if (active) setError(err.message); });
    return () => { active = false; };
  }, [filename, defaultMode]);

  const profile = useMemo(() => contextProfile(draft), [draft]);
  const { preview, pending, supported = [], error: previewError } = useLaunchPreview(filename, globals, profile);
  useEffect(() => { setError(""); }, [draft]);

  const estimate = previewError ? <p role="alert">{previewError}</p>
    : <ContextEstimate plan={preview?.contextPlan} pending={pending} />;
  const budget = budgetInput === null ? -1 : Number(budgetInput);
  const replyCap = responseLimit(globals);
  const validBudget = budgetInput === null || (Number.isInteger(budget) && budget > 0 && budget <= 2147483647);
  const budgetAvailable = preview?.supportsReasoningBudget !== false;
  const canSave = preview && !busy && validBudget && (budget === -1 || budgetAvailable);
  const save = async load => {
    if (!canSave) return;
    setBusy(true);
    try {
      await saveModelProfile(filename, globals, profile, budget);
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
  const budgetControl = (
    <div className="model-reasoning">
      <div className="model-fields">
        <label>Reasoning budget
          <select value={budgetInput === null ? "unlimited" : "limited"} disabled={!budgetAvailable && budgetInput === null}
            onChange={e => setBudgetInput(e.target.value === "unlimited" ? null : "512")}>
            <option value="unlimited">Unlimited</option>
            <option value="limited">Token limit</option>
          </select>
        </label>
        {budgetInput !== null && <label>Reasoning tokens
          <input type="number" min={1} step={1} value={budgetInput} aria-invalid={!validBudget}
            onChange={e => setBudgetInput(e.target.value)} />
        </label>}
      </div>
      {!validBudget ? <p role="alert">Enter a positive whole number of tokens.</p> :
        !budgetAvailable ? <p className="model-hint">This backend does not support a reasoning budget.</p> :
        <p className="model-hint">Applies to the next message after saving. Unlimited removes the separate thinking limit.
          The reply limit still covers both thinking and the answer.</p>}
      {validBudget && replyCap != null && budget >= replyCap && <p className="model-hint">The reply limit is {replyCap.toLocaleString()} tokens. Choose a smaller budget to leave room for the answer.</p>}
    </div>
  );
  if (showOptimizer && info) {
    return <ModelOptimization filename={filename} globals={globals} draft={profile} preview={preview}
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
          onClick={() => { reset({ mode: defaultMode }); setBudgetInput(null); }}><RotateCcw size={14} />Reset</button>
        <button type="button" className="btn" disabled={!preview || busy} onClick={() => setShowOptimizer(true)}>
          <Gauge size={15} />Optimize
        </button>
        <button type="button" className="btn" disabled={!canSave} onClick={() => save(false)}>Save</button>
        <button type="button" className="btn btn-primary" disabled={!canSave} onClick={() => save(true)}>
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
        {!custom ? <details className="model-advanced">
          <summary>Advanced</summary>
          {budgetControl}
        </details> : <>
          <div className="model-tabs">
            <button type="button" aria-pressed={!advanced} onClick={() => setAdvanced(false)}>Performance</button>
            <button type="button" aria-pressed={advanced} onClick={() => setAdvanced(true)}>Advanced</button>
          </div>
          {!advanced ? <>
            <ContextSize value={overrides.contextSize} globalValue={globals?.contextSize ?? 0}
              suggested={preview?.contextPlan?.automaticTokens} onChange={value => update("contextSize", value)} />
            {estimate}
            <div className="model-fields">
              {select("preferredBackend", "Backend", [["auto", "Auto"], ...info.backends.map(b => [b.key, b.key.toUpperCase()])])}
              {numeric("gpuLayers", "GPU layers (−1 for auto)", -1, 999, -1)}
              {numeric("threads", "CPU threads", 1, 64, 4)}
              {numeric("parallelSlots", "Parallel slots (1–16)", 1, 16, 1)}
              {select("flashAttn", "Flash attention", switches)}
              {numeric("batchSize", "Batch size", 64, 2048, 512)}
              {numeric("ubatchSize", "Micro batch size", 32, 2048, 512)}
              {select("cacheTypeK", "Key cache", cacheTypes)}
              {select("cacheTypeV", "Value cache", cacheTypes)}
              {select("cachePrompt", "Prompt cache", switches)}
            </div>
          </> : <>
            {budgetControl}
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
        {(!custom || advanced) && estimate}
        {!profile && advanced && <p role="alert">Enter a valid context size in Performance before saving.</p>}
        {preview && <>
          <div className="model-summary">
            <strong>{preview.backendKey.toUpperCase()}</strong>
            <span>{preview.threads} threads</span>
            <span>{preview.parallelSlots} {preview.parallelSlots === 1 ? "slot" : "slots"}</span>
            <span>{preview.gpuLayers < 0 ? "Auto GPU layers" : `${preview.gpuLayers} GPU layers`}</span>
            {!preview.contextPlan && <span>{preview.contextSize.toLocaleString()} context</span>}
            {preview.engramOnDemand && <span>Engram on demand</span>}
          </div>
          <Command title="Preview launch command" command={preview.launchCommand} />
        </>}
        {info.running?.launchCommand && <Command title="Currently running command" command={info.running.launchCommand} />}
        {info.lastWorkingProfile &&
          <button type="button" className="model-dialog-link" onClick={() => reset(info.lastWorkingProfile)}>
            Restore last working settings
          </button>}
        {info.running && <p className="model-hint">Launch settings apply on the next load. The reasoning budget applies after Save without reloading.</p>}
      </>}
      {error && <p role="alert">{error}</p>}
    </ModelDialog>
  );
}
