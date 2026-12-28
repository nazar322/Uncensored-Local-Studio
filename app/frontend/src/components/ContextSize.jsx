import React, { useEffect, useId, useRef, useState } from "react";
import { AlertTriangle, ChevronDown } from "lucide-react";
import { launchSettings, listLlmModels, modelDisplayName, previewLlm } from "../services/api";
import { CONTEXT_PRESETS, MIN_CONTEXT, MAX_CONTEXT, contextChoice, contextTokens, tokenCount } from "../utils/contextSize";
import { RESPONSE_PRESETS, responseLimit } from "../utils/responseTokens";
import "../styles/context-size.css";

function TokenPicker({ value, onChange, globalValue, suggested, choice, tokens, response = false }) {
  const id = useId();
  const input = useRef(null);
  const focusManual = useRef(false);
  const inherited = globalValue !== undefined;
  const manual = choice === "custom";
  const presets = response ? RESPONSE_PRESETS : CONTEXT_PRESETS;
  const initialTokens = (tokens ?? globalValue) || suggested || (response ? "" : presets[0].tokens);

  useEffect(() => {
    if (manual && focusManual.current) {
      input.current?.focus();
      input.current?.select();
      focusManual.current = false;
    }
  }, [manual]);

  const option = (key, label, caption, next) => (
    <label key={key} className="context-option" title={typeof next === "number" && next > 0 ? `${tokenCount(next)} tokens` : undefined}>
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
          <span className="row-item-title" id={id}>{response ? "Max response tokens" : "Context size"}</span>
          {inherited ? (
            <label className="context-inherit">
              <input type="radio" name={id} checked={choice === "global"} onChange={() => onChange(undefined)} />
              Use global ({globalValue ? tokenCount(globalValue) : "Auto"})
            </label>
          ) : tokens > 0 && <strong>{tokenCount(tokens)} tokens</strong>}
        </div>
        <div className={response ? "context-options response-options" : "context-options"}>
          {response ? option("unlimited", "Unlimited", "No additional token limit", null)
            : option("auto", "Auto", "By model", 0)}
          {presets.map(({ tokens: count, label }) => option(label, label, tokenCount(count) + (response ? " tokens" : ""), count))}
          {option("custom", "Custom", "Enter value", String(initialTokens))}
        </div>
      </div>
      {manual && <div className="context-manual">
        <label htmlFor={id + "-tokens"}>{response ? "Response tokens" : "Context tokens"}</label>
        <input id={id + "-tokens"} ref={input} type={response ? "text" : "number"} inputMode="numeric"
          {...(!response && { min: MIN_CONTEXT, max: MAX_CONTEXT, step: 1 })} value={value} aria-invalid={tokens === null}
          aria-describedby={id + "-range"} onChange={e => onChange(e.target.value)} />
        <span id={id + "-range"} role={tokens === null ? "alert" : undefined}>
          {response ? (tokens === null && "Enter a positive whole number of tokens.")
            : tokens === null ? `Enter a whole number from ${tokenCount(MIN_CONTEXT)} to ${tokenCount(MAX_CONTEXT)}.`
            : `${tokenCount(MIN_CONTEXT)}–${tokenCount(MAX_CONTEXT)} tokens`}
        </span>
      </div>}
    </div>
  );
}

export function ContextSize(props) {
  return <TokenPicker {...props} choice={contextChoice(props.value)} tokens={contextTokens(props.value)} />;
}

export function MaxResponseTokens({ settings, contextSize, onChange }) {
  const tokens = responseLimit(settings);
  const choice = settings.responseTokenMode === "preset"
    ? RESPONSE_PRESETS.find(p => p.tokens === tokens)?.label : settings.responseTokenMode;
  return <>
    <TokenPicker response value={settings.maxTokens} tokens={tokens} choice={choice} onChange={value => onChange({
      responseTokenMode: value === null ? "unlimited" : typeof value === "string" ? "custom" : "preset",
      maxTokens: value,
    })} />
    <p className="row-item-meta">Unlimited lets the model finish naturally within the remaining context. Limits include thinking and the final answer.</p>
    {contextSize > 0 && tokens >= contextSize && <p className="context-warning" role="status">
      <AlertTriangle size={15} aria-hidden="true" />
      The context holds {tokenCount(contextSize)} tokens in total. Only the space left after the prompt is available for the reply.
    </p>}
  </>;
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
        <div><dt>{plan.slots > 1 ? "Total context" : "Planned context"}</dt><dd>{tokenCount(tokens)} tokens</dd></div>
        <div><dt>Native limit</dt><dd>{nativeTokens ? tokenCount(nativeTokens) : "Unknown"}</dd></div>
        <div><dt>Est. KV cache</dt><dd>{cache ? memory(cache.kvCacheBytes) : "Unknown"}</dd></div>
        {cache?.recurrentLayers > 0 && <div><dt>Recurrent state</dt>
          <dd>{cache.recurrentBytes == null ? "Unknown" : memory(cache.recurrentBytes)}</dd></div>}
      </dl>
      {plan.slots > 1 && <p>{plan.unified
        ? `${plan.slots} slots share a unified cache of ${tokenCount(plan.slotTokens)} tokens.`
        : `${plan.slots} parallel slots · ${tokenCount(plan.slotTokens)} tokens per request, including the reply.`}</p>}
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
        Automatic uses the global slot count and chooses the context and hardware settings for this model.
      </p>}
      {model.profileMode === "custom" && <p className="row-item-meta">
        This estimate uses global settings. The model’s Custom overrides may change it.
      </p>}
      <ContextEstimate plan={preview?.contextPlan} pending={pending} />
    </>}
    {(listError || error) && <p className="row-item-meta">Preview unavailable. {listError || error}</p>}
  </>;
}
