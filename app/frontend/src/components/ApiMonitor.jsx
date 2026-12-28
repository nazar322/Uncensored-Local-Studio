import { useEffect, useState } from "react";
import { ChevronDown, ChevronRight, Download, SlidersHorizontal } from "lucide-react";
import { apiServerRequest } from "../services/api";

const outputs = [["console", "Console"], ["file", "File"], ["both", "Console + file"]];
const levels = [[1, "Errors"], [2, "Warnings"], [3, "Info"], [4, "Trace"], [5, "Debug"]];
const num = value => value == null ? "—" : value.toLocaleString("en-US", { maximumFractionDigits: 1 });

function duration(ms) {
  if (ms == null) return "—";
  if (ms < 1000) return Math.round(ms) + " ms";
  if (ms < 60000) return (ms / 1000).toFixed(1) + " s";
  return Math.floor(ms / 60000) + "m " + Math.floor(ms % 60000 / 1000) + "s";
}

export function LoggingSettings({ settings, liveLevel, locked, save }) {
  const [draft, setDraft] = useState({});
  const [saved, setSaved] = useState(false);
  const values = { api: settings.api, llama: settings.llama, verbosity: settings.verbosity, ...draft };
  const changed = Object.keys(values).some(key => values[key] !== settings[key]);
  const select = (key, label, options) => (
    <label className="field">
      <span className="field-label">{label}</span>
      <span className="settings-select-wrap">
        <select className="settings-select" value={values[key]} disabled={locked}
          onChange={e => {
            setSaved(false);
            setDraft({ ...draft, [key]: key === "verbosity" ? Number(e.target.value) : e.target.value });
          }}>
          {options.map(([value, name]) => <option key={value} value={value}>{name}</option>)}
        </select>
        <ChevronDown size={15} className="settings-select-chevron" aria-hidden="true" />
      </span>
    </label>
  );
  const files = [values.api !== "console" && "app/logs/api-server.log",
    values.llama !== "console" && "app/logs/llama-server.log"].filter(Boolean);
  return <>
    <h2 className="page-section-label">Logging</h2>
    <div className="row-list">
      <div className="row-item api-log-controls">
        {select("api", "API requests", outputs)}
        {select("llama", "llama-server", outputs)}
        {select("verbosity", "llama.cpp level", levels)}
        <button type="button" className="btn" disabled={locked || (!changed && !settings.warnings.length)}
          onClick={async () => {
            if (await save(values)) { setDraft({}); setSaved(true); }
          }}>Save logging</button>
        <div className="api-log-help row-item-meta">
          {saved && !changed && <strong role="status">Settings saved. </strong>}
          {files.length ? <>Writes asynchronously to <code>{files.join(" and ")}</code>. Each log keeps one 10 MiB backup.</>
            : "Console output writes no log files."}
          {" "}Output changes immediately on save. Levels apply on model load.
          {liveLevel != null && liveLevel !== values.verbosity &&
            <p>Running at {levels.find(([id]) => id === liveLevel)?.[1]}. Reload the model to change the level.</p>}
          {Math.max(liveLevel ?? 0, values.verbosity) >= 4 &&
            <p>Trace and debug output from llama.cpp may include private content. Use these levels briefly.</p>}
          {settings.warnings.map(text => <p className="api-notice" role="alert" key={text}>{text}</p>)}
        </div>
      </div>
    </div>
  </>;
}

function RequestRow({ row, now }) {
  const details = [
    [new Date(row.startedAt).toLocaleTimeString(), "start"],
    [row.stream == null ? null : row.stream ? "Stream" : "JSON", ""],
    [row.uploadMs ? duration(row.uploadMs) : null, "upload"],
    [row.inputTokens, "input tokens"], [row.outputTokens, "output tokens"],
    [row.promptMs == null ? null : duration(row.promptMs), "prompt processing"],
    [row.generationMs == null ? null : duration(row.generationMs), "generation"],
    [row.tokensPerSecond, "tokens/s"],
    [row.peakQueueBeforeHeaders, "peak queued before headers"], [row.peakQueue, "peak queued overall"],
  ].filter(([value]) => value != null);
  return <details className="api-request" data-error={Boolean(row.error)}>
    <summary className="api-request-grid">
      <span className="api-request-name"><ChevronRight size={14} aria-hidden="true" />#{row.id} {row.method} {row.path}</span>
      <span>{row.error ? `${row.status ?? ""} Failed` : row.durationMs == null ? row.phase : row.status}</span>
      <span>{duration(row.headersMs)}</span>
      <span>{duration(row.firstTokenMs)}</span>
      <span>{duration(row.durationMs ?? Math.max(0, now - row.startedAt))}</span>
    </summary>
    <div className="api-request-detail">
      {row.error && <p className="api-notice">{row.error}</p>}
      <span>{details.map(([value, label]) => [value, label].join(" ").trim()).join(" · ")}</span>
    </div>
  </details>;
}

export default function ApiMonitor({ runtime, telemetry, locked, onEdit, editing }) {
  const [sample, setSample] = useState(null);
  const [error, setError] = useState("");
  const [failedOnly, setFailedOnly] = useState(false);
  const [exporting, setExporting] = useState(false);
  const [exportError, setExportError] = useState("");
  async function exportReport() {
    setExporting(true);
    setExportError("");
    try {
      const report = await apiServerRequest("report");
      const blob = new Blob([JSON.stringify(report, null, 2)], { type: "application/json" });
      const link = document.createElement("a");
      link.href = URL.createObjectURL(blob);
      link.download = `uls-api-${new Date(report.now).toISOString().replace(/[:.]/g, "-")}.json`;
      link.click();
      setTimeout(() => URL.revokeObjectURL(link.href), 1000);
    } catch (err) {
      setExportError(err.message);
    } finally {
      setExporting(false);
    }
  }
  useEffect(() => {
    let cancelled = false, timer;
    async function refresh() {
      try {
        const data = await apiServerRequest("monitor");
        if (cancelled) return;
        setSample(data);
        setError("");
      } catch (err) {
        if (!cancelled) { setSample(null); setError(err.message); }
      }
      if (!cancelled) timer = setTimeout(refresh, 2000);
    }
    refresh();
    return () => { cancelled = true; clearTimeout(timer); };
  }, [runtime?.filename]);

  const queue = runtime && sample?.queue;
  const slots = queue?.slots?.filter(s => s.busy);
  const rows = sample ? [...sample.active, ...sample.recent].filter(row => !failedOnly || row.error) : [];
  const placement = runtime?.placement;
  const stats = [
    ["Busy slots", runtime ? num(queue?.processing) + " / " + runtime.slots : "—"],
    ["Queued", num(queue?.queued)],
    ["API in flight", num(sample?.inFlight)],
    ["Tokens per slot", runtime?.shared ? "Shared" : num(runtime?.context)],
  ];
  return <>
    <div className="api-caption">
      <h2 className="page-section-label">Model activity</h2>
      {runtime && <button type="button" className="btn" disabled={locked} onClick={onEdit}
        title="Choose Custom in Model properties to change parallel slots">
        <SlidersHorizontal size={14} />{editing ? "Reloading…" : "Parallel slots"}</button>}
    </div>
    <div className="row-list api-monitor">
      <dl className="api-stats">{stats.map(([label, value]) => <div key={label} data-queue={label === "Queued" && value > 0}>
        <dt>{label}</dt><dd>{value}</dd>
      </div>)}</dl>
      {error && <div className="row-item api-notice" role="alert">{error}</div>}
      {runtime && <div className="row-item api-resources">
        <div>
          <strong>{runtime.backend}</strong>
          {runtime.fallback && <span className="api-notice"> · Fallback after a failed load. Check llama-server logs.</span>}
          {placement?.offloaded != null && <span> · {placement.offloaded}/{placement.totalLayers} layers on GPU</span>}
          {placement?.fullLayers != null && <span> · {placement.fullLayers} full layers on GPU</span>}
          {runtime.shared && <span> · {num(runtime.context)} shared tokens</span>}
        </div>
        {telemetry?.ram_total_gb > 0 && <div>CPU {num(telemetry.cpu_usage)}% · RAM {num(telemetry.ram_used_gb)} / {num(telemetry.ram_total_gb)} GiB</div>}
        {telemetry?.gpus?.map((gpu, index) => <div key={index}>{gpu.name}
          {gpu.utilization_gpu != null && <> · GPU {num(gpu.utilization_gpu)}%</>}
          {" · "}VRAM {num(gpu.vram_used_gb)} / {num(gpu.vram_total_gb)} GiB
        </div>)}
        {queue && (queue.promptRate > 0 || queue.outputRate > 0) && <div>
          Reported rates · Prompt {num(queue.promptRate)} tok/s · Generation {num(queue.outputRate)} tok/s
        </div>}
        {sample && !error && queue?.queued == null && <p>Queue depth unavailable from llama.cpp.</p>}
        {queue && !queue.slots && <p>Slot details unavailable from llama.cpp.</p>}
      </div>}
      {slots?.map(s => <div key={s.id} className="row-item api-slot">
        <span className="tag">Slot {s.id}</span>
        <strong>{s.decoded > 0 ? "Generating" : s.decoded === 0 ? "Processing prompt" : "Active"}</strong>
        <span>Processed {num(s.processed)} · Cached {num(s.cached)} · Generated {num(s.decoded)}</span>
      </div>)}
      <div className="row-item api-help row-item-meta">
        {runtime
          ? "Slots include studio chats. The queue counts requests waiting at llama.cpp. API in flight includes waiting and streaming clients."
          : "Load a model to see slot usage and the llama.cpp queue."}
      </div>
    </div>
    <div className="api-caption">
      <h2 className="page-section-label">API requests</h2>
      <label><input type="checkbox" checked={failedOnly} onChange={e => setFailedOnly(e.target.checked)} /> Failures only</label>
    </div>
    <div className="row-list api-request-list">
      {rows.length ? <div className="api-request-scroll" tabIndex={0} role="region" aria-label="Recent requests">
        <div className="api-request-grid api-request-heading">
          <span>Request</span><span>Status</span><span>Headers</span><span>First token</span><span>Elapsed</span>
        </div>
        {rows.map(row => <RequestRow key={row.id} row={row} now={sample.now} />)}
      </div> : <div className="row-item row-item-meta">{error ? "History unavailable." : !sample ? "Checking requests…" :
        failedOnly ? "No failed requests." : "No requests yet. Client requests will appear here."}</div>}
    </div>
    <div className="api-export">
      <p className="api-help row-item-meta">
        First token applies to streams. Export includes all recent requests and slow request samples, without keys or messages.
      </p>
      <button className="btn" type="button" disabled={locked || exporting} onClick={exportReport}>
        <Download size={14} />{exporting ? "Exporting…" : "Export diagnostics"}
      </button>
    </div>
    {exportError && <p className="api-notice" role="alert">{exportError}</p>}
  </>;
}
