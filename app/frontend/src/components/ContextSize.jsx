import React, { useEffect, useId, useRef, useState } from "react";
import { AlertTriangle, ChevronDown } from "lucide-react";
import { launchSettings, listLlmModels, modelDisplayName, previewLlm } from "../services/api";
import { CONTEXT_PRESETS, MIN_CONTEXT, MAX_CONTEXT, contextChoice, contextTokens, tokenCount } from "../utils/contextSize";
import "../styles/context-size.css";

export function ContextSize({ value, onChange, globalValue, suggested }) {
  const id = useId();
  const input = useRef(null);
  const focusManual = useRef(false);
  const choice = contextChoice(value);
  const tokens = contextTokens(value);
  const inherited = globalValue !== undefined;
  const manual = choice === "custom";
  const initialTokens = (tokens ?? globalValue) || suggested || CONTEXT_PRESETS[0].tokens;

  useEffect(() => {
    if (manual && focusManual.current) {
      input.current?.focus();
      input.current?.select();
      focusManual.current = false;
    }
  }, [manual]);

  const option = (key, label, caption, next) => (
    <label key={key} className="context-option" title={typeof next === "number" && next > 0 ? `${caption} tokens` : undefined}>
      <input type="radio" name={id} checked={choice === key} onChange={() => {
        if (key === "custom") focusManual.current = true;
        onChange(next);
      }} />
      <span>{label}</span>
      <small>{caption}</small>
    </label>
  );

  return (
    <div className="context-picker">
      <div role="radiogroup" aria-labelledby={id}>
        <div className="context-heading">
          <span className="row-item-title" id={id}>Context size</span>
          {inherited ? (
            <label className="context-inherit">
              <input type="radio" name={id} checked={choice === "global"} onChange={() => onChange(undefined)} />
              Use global ({globalValue ? tokenCount(globalValue) : "Auto"})
            </label>
          ) : tokens > 0 && <strong>{tokenCount(tokens)} tokens</strong>}
        </div>
        <div className="context-options">
          {option("auto", "Auto", "By model", 0)}
          {CONTEXT_PRESETS.map(({ tokens: count, label }) => option(label, label, tokenCount(count), count))}
          {option("custom", "Custom", "Enter value", String(initialTokens))}
        </div>
      </div>
      {manual && <div className="context-manual">
        <label htmlFor={id + "-tokens"}>Context tokens</label>
        <input id={id + "-tokens"} ref={input} type="number" inputMode="numeric" min={MIN_CONTEXT}
          max={MAX_CONTEXT} step={1} value={value} aria-invalid={tokens === null}
          aria-describedby={id + "-range"} onChange={e => onChange(e.target.value)} />
        <span id={id + "-range"} role={tokens === null ? "alert" : undefined}>
          {tokens === null ? `Enter a whole number from ${tokenCount(MIN_CONTEXT)} to ${tokenCount(MAX_CONTEXT)}.`
            : `${tokenCount(MIN_CONTEXT)}–${tokenCount(MAX_CONTEXT)} tokens`}
        </span>
      </div>}
    </div>
  );
}

// A preview belongs only to the exact draft it checked. A slow response must
// never re-enable Save or show a previous model's estimate for a new choice.
export function useLaunchPreview(filename, globals, profile) {
  const [result, setResult] = useState(null);
  // Keep the argument reference available while editing an invalid command.
  const [args, setArgs] = useState(null);
  // Editing the system prompt or sampling settings must not restart the preview.
  const options = JSON.stringify(launchSettings(globals));
  useEffect(() => {
    if (!filename || !profile) return;
    const controller = new AbortController();
    const { signal } = controller;
    const timer = setTimeout(async () => {
      const request = { filename, options, profile };
      try {
        const data = await previewLlm(filename, JSON.parse(options), profile, signal);
        if (signal.aborted) return;
        setResult({ ...request, preview: data.effective });
        setArgs({ filename, supported: data.supportedArgs });
      } catch (err) {
        if (!signal.aborted) setResult({ ...request, error: err.message });
      }
    }, 220);
    return () => { clearTimeout(timer); controller.abort(); };
  }, [filename, options, profile]);
  const current = result && result.filename === filename && result.options === options && result.profile === profile;
  return {
    preview: current ? result.preview : undefined,
    error: current ? result.error : undefined,
    pending: Boolean(filename && profile && !current),
    supported: args?.filename === filename ? args?.supported : undefined,
  };
}

const memory = bytes => `${(bytes / 1024 ** 2).toLocaleString("en-US", { maximumFractionDigits: 1 })} MiB`;

export function ContextEstimate({ plan, pending }) {
  if (pending) return <div className="context-estimate">
    <div className="context-pending" role="status">Estimating memory…</div>
  </div>;
  if (!plan) return null;
  const { tokens, nativeTokens, automaticTokens, allocatedTokens, cache, warnings } = plan;
  return (
    <div className="context-estimate" aria-live="polite">
      <dl>
        <div><dt>Planned context</dt><dd>{tokenCount(tokens)} tokens</dd></div>
        <div><dt>Native limit</dt><dd>{nativeTokens ? tokenCount(nativeTokens) : "Unknown"}</dd></div>
        <div><dt>Est. KV cache</dt><dd>{cache ? memory(cache.kvCacheBytes) : "Unknown"}</dd></div>
        {cache?.recurrentLayers > 0 && <div><dt>Recurrent state</dt>
          <dd>{cache.recurrentBytes == null ? "Unknown" : memory(cache.recurrentBytes)}</dd></div>}
      </dl>
      {plan.gpuMemory?.length > 1 && <p>
        Usable VRAM after reserves · {plan.gpuMemory.map(g => g.id + " " + memory(g.usableBytes)).join(" · ")}.
        {" "}The actual split depends on which layers fit on each GPU.
      </p>}
      {allocatedTokens > tokens && <p>llama.cpp rounds the allocation up to {tokenCount(allocatedTokens)} tokens.</p>}
      {warnings?.map(warning => <p key={warning} className="context-warning">
        <AlertTriangle size={15} aria-hidden="true" />{warning}
      </p>)}
      {warnings?.length > 0 && tokens > automaticTokens && <p>Auto would use {tokenCount(automaticTokens)} tokens.</p>}
    </div>
  );
}

const globalProfile = { mode: "global" };

export function GlobalContextSize({ settings, activeModel, onChange }) {
  const [models, setModels] = useState(null);
  const [selected, setSelected] = useState("");
  const [lastModel] = useState(() => localStorage.getItem("selectedLlmModel"));
  const [listError, setListError] = useState("");
  useEffect(() => {
    let active = true;
    listLlmModels().then(items => {
      if (!active) return;
      setModels(items.filter(m => !m.isProjector && !m.missing && !["image", "speech"].includes(m.detectedKind)));
    }).catch(err => { if (active) setListError(err.message); });
    return () => { active = false; };
  }, []);

  const model = models?.find(m => m.filename === selected)
    || models?.find(m => m.filename === activeModel)
    || models?.find(m => m.filename === lastModel)
    || models?.find(m => m.profileMode === "global") || models?.[0];
  const value = settings.contextSize ?? 0;
  const contextSize = contextTokens(value);
  const { preview, error, pending } = useLaunchPreview(model?.filename, { ...settings, contextSize },
    contextSize === null ? null : globalProfile);
  return <>
    <ContextSize value={value} onChange={onChange} suggested={preview?.contextPlan?.automaticTokens} />
    <p className="row-item-meta">Auto uses the model and available memory. History, reasoning and replies share this space.</p>
    {models?.length === 0 && <p className="row-item-meta">Add a GGUF text model to preview memory use.</p>}
    {model && <>
      <label className="context-model">
        Estimate for
        <span className="settings-select-wrap">
          <select className="settings-select" value={model.filename} title={modelDisplayName(model.filename)}
            onChange={e => setSelected(e.target.value)}>
            {models.map(m => <option key={m.filename} value={m.filename}>{modelDisplayName(m.filename)}</option>)}
          </select>
          <ChevronDown size={14} className="settings-select-chevron" aria-hidden="true" />
        </span>
      </label>
      {model.profileMode === "auto" && <p className="row-item-meta">
        This model uses Automatic. Choose Global settings in Model properties to apply these values.
      </p>}
      {model.profileMode === "custom" && <p className="row-item-meta">
        This estimate uses global settings. The model’s Custom overrides may change it.
      </p>}
      <ContextEstimate plan={preview?.contextPlan} pending={pending} />
    </>}
    {(listError || error) && <p className="row-item-meta">Preview unavailable. {listError || error}</p>}
  </>;
}
