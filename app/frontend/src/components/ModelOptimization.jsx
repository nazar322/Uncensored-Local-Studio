import React, { useEffect, useState } from "react";
import { Check, ChevronLeft, ChevronRight, Gauge, Loader2 } from "lucide-react";
import ModelDialog from "./ModelDialog";
import { cancelLlmOptimization, getLlmOptimization, modelDisplayName, optimizeLlm } from "../services/api";

const gib = n => n ? `${(n / 1024).toFixed(1)} GiB` : "—";
const rate = n => n ? n.toFixed(1) : "—";
const seconds = ms => ms ? `${(ms / 1000).toFixed(2)} s` : "—";

function repeatTime(row) {
  if (row?.runs.length !== 2) return null;
  const [first, second] = row.runs[1].samples;
  return (first.durationMs + second.durationMs) / 2;
}

function Trial({ row, winner, defaultEngram, onReview }) {
  const config = row.profile?.overrides;
  const run = row.runs.at(-1);
  const sizes = run?.samples[0];
  return (
    <details className="opt-trial" data-best={winner}>
      <summary>
        <span>{winner ? <Check size={14} aria-label="Recommended" /> :
          <ChevronRight className="opt-arrow" size={14} aria-hidden="true" />}{row.label}</span>
        {row.error ? <span className="opt-excluded">Excluded</span> : <>
          <span>{rate(row.promptTps)}</span>
          <span>{rate(row.generationTps)}</span>
          <span>{seconds(row.durationMs)}</span>
        </>}
      </summary>
      {row.error && <p>{row.error}</p>}
      {config && <p>
        {config.gpuLayers < 0 ? "Auto GPU layers" : `${config.gpuLayers} GPU layers`} · {config.threads} threads
        {" · "}Batch {config.batchSize} / {config.ubatchSize} · KV {config.cacheTypeK} / {config.cacheTypeV}
        {(row.engramOnDemand ?? (config.lazyMode === "on" || (config.lazyMode === "auto" && defaultEngram))) && " · Engram on demand"}
      </p>}
      {row.profile?.extraArgs && <code>{row.profile.extraArgs}</code>}
      {sizes && <>
        <p>Peak system memory · RAM {gib(row.peakRamMiB)} · VRAM {gib(row.peakVramMiB)}</p>
        <p>{sizes.promptTokens} prompt + {sizes.generatedTokens} generated tokens · {row.runs.length * 2} samples</p>
        {repeatTime(row) && <p>Recheck after restart · {seconds(repeatTime(row))}</p>}
        {config.cacheTypeK === "q4_0" && <p>Lower KV precision can affect output quality.</p>}
        {onReview && !winner && !row.error && <button type="button" className="model-dialog-link"
          onClick={() => onReview(row.profile)}>Review these settings</button>}
      </>}
    </details>
  );
}

export default function ModelOptimization({ filename, globals, draft, preview, info, onBack }) {
  const [job, setJob] = useState(info.lastOptimization || null);
  const [pending, setPending] = useState(true);
  const [error, setError] = useState("");
  const [other, setOther] = useState(false);
  const [retry, setRetry] = useState(0);
  const running = job?.status === "running";
  const winner = job?.results.find(r => r.id === job.winnerId);
  const challenger = job?.results.find(r => r.id !== "baseline" && !r.error && repeatTime(r));
  const confirmGain = winner?.id === "baseline" && challenger
    ? (1 - repeatTime(challenger) / repeatTime(winner)) * 100 : null;
  const busy = pending || running;
  const back = () => onBack();

  // A model reload or a closed browser tab does not lose a running job.
  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    let timer;
    const poll = async () => {
      try {
        const { job: current } = await getLlmOptimization(signal);
        if (signal.aborted) return;
        const active = current?.status === "running";
        const same = current?.model === filename;
        setOther(active && !same);
        if (same && (active || running || current.status === "completed")) setJob(current);
        else if (running) throw new Error("The optimization session ended. Check the local server.");
        setError("");
        if (active) timer = setTimeout(poll, 1000);
      } catch (err) {
        if (signal.aborted) return;
        setError(err.message);
        if (running) timer = setTimeout(poll, 2500);
      } finally {
        if (!signal.aborted) setPending(false);
      }
    };
    poll();
    return () => { controller.abort(); clearTimeout(timer); };
  }, [filename, running, retry]);

  const perform = async cancel => {
    setPending(true);
    setError("");
    try {
      const response = cancel
        ? await cancelLlmOptimization(job.id)
        : await optimizeLlm(filename, globals, draft);
      setJob(response.job);
      setRetry(value => value + 1);
    } catch (err) {
      setError(err.message);
    } finally {
      setPending(false);
    }
  };

  return (
    <ModelDialog title="Optimize performance" subtitle={modelDisplayName(filename)}
      busy={busy && !error} onClose={back} footer={<>
        <button type="button" className="model-dialog-link" disabled={busy && !error} onClick={back}>
          <ChevronLeft size={15} />Back
        </button>
        {running ? (
          <button type="button" className="btn" onClick={() => perform(true)}
            disabled={pending || job.cancelling || job.phase === "Restoring model"}>
            {job.cancelling ? "Cancelling…" : "Cancel test"}
          </button>
        ) : <>
          <button type="button" className={winner ? "btn" : "btn btn-primary"} disabled={pending || other || !preview}
            onClick={() => perform(false)}><Gauge size={15} />{job ? "Run again" : "Run tests"}</button>
          {winner && <button type="button" className="btn btn-primary" disabled={pending || other}
            onClick={() => onBack(winner.profile)}>Review settings</button>}
        </>}
      </>}>
      {!running && preview && <div className="opt-intro">
        <details open={!winner}>
          <summary>Test up to 6 configurations · {preview.backendKey.toUpperCase()} · {preview.contextSize.toLocaleString()} context</summary>
          <p className="model-hint">
            ULS compares GPU layers, CPU threads, batch sizes and KV cache precision using a built-in prompt.
            {preview.engramOnDemand && " Engram stays on demand from disk."}
            {" "}You can review the recommendation before saving.
          </p>
        </details>
        <p className="model-hint">Chat pauses for several minutes during the test.
          {info.running && " Your current model will reload afterwards."}</p>
      </div>}
      {running && <div className="opt-progress" role="status">
        <div><Loader2 size={16} className="models-spin" />
          <strong>{job.cancelling && job.phase !== "Restoring model" ? "Stopping test" :
            [job.confirming && job.current ? "Recheck" : "", job.current, job.phase].filter(Boolean).join(" · ")}</strong>
          <span>{Math.min(job.finished + 1, job.total)} / {job.total}</span>
        </div>
        <progress max={job.total} value={job.finished} aria-label="Completed tests" />
        <p className="model-hint">System RAM {gib(job.memory?.ramMiB)} / {gib(job.ramMiB)} · VRAM {gib(job.memory?.vramMiB)}</p>
      </div>}
      {winner && <div className="opt-winner">
        <h3>{winner.id === "baseline" ? "Keep the baseline settings" :
          job.timeSavedPct == null ? `Recommended · ${winner.label}` : `${winner.label} · ${job.timeSavedPct.toFixed(1)}% less time`}</h3>
        <p>{winner.id === "baseline" ? "A change requires at least 3% less time overall and on recheck." :
          `${rate(winner.generationTps)} tokens/s generated · ${rate(winner.promptTps)} tokens/s processed`}</p>
        {confirmGain !== null && <p>{challenger.label} used {Math.abs(confirmGain).toFixed(1)}% {confirmGain >= 0 ? "less" : "more"} time on recheck.</p>}
        <p>Peak system memory · RAM {gib(winner.peakRamMiB)} · VRAM {gib(winner.peakVramMiB)}</p>
        {winner.profile.overrides.cacheTypeK === "q4_0" &&
          <p>Q4 cache uses less memory. Lower precision can affect output quality.</p>}
      </div>}
      {job?.results.length > 0 && <section className="opt-results">
        <h3>{running ? "Measurements" : new Date(job.startedAt).toLocaleString()} · {job.backend.toUpperCase()} · {job.contextSize.toLocaleString()} context</h3>
        <div className="opt-head" aria-hidden="true">
          <span>Configuration</span><span>Prompt</span><span>Generate</span><span>Time</span>
        </div>
        {job.results.map(row => <Trial key={row.id} row={row} winner={row.id === job.winnerId}
          defaultEngram={preview?.engramOnDemand} onReview={winner && !busy && !other ? onBack : null} />)}
        <p className="model-hint">Median tokens/s and inference time. Loading and warm-up are excluded. Select a row for settings and memory use.</p>
      </section>}
      {other && <p role="alert">Another model is being optimized.</p>}
      {job?.status === "cancelled" && <p role="status">Test cancelled. Your saved settings are unchanged.</p>}
      {[job?.error, job?.restoreError, error].filter(Boolean).map((msg, i) => <p key={i} role="alert">{msg}</p>)}
    </ModelDialog>
  );
}
