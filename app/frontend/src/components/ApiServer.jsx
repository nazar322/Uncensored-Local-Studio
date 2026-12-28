import { useEffect, useState } from "react";
import { ArrowUpRight, Box, Check, ChevronDown, Copy, KeyRound, Play, Plus, Square } from "lucide-react";
import { apiServerRequest, startLlm } from "../services/api";
import ApiMonitor, { LoggingSettings } from "./ApiMonitor";
import ModelProperties from "./ModelProperties";
import "../styles/api-server.css";

const LOCAL = "127.0.0.1";
const endpoints = [
  ["POST", "/chat/completions"],
  ["POST", "/completions"],
  ["GET", "/models"],
];

function CopyButton({ value, label, showText = false }) {
  const [feedback, setFeedback] = useState("");
  useEffect(() => {
    if (!feedback) return;
    const timeout = setTimeout(() => setFeedback(""), 2000);
    return () => clearTimeout(timeout);
  }, [feedback]);

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(value);
      setFeedback("Copied");
    } catch {
      setFeedback("Copy failed");
    }
  };
  return (
    <button type="button" className={showText || feedback ? "btn" : "icon-btn"} disabled={!value}
      onClick={copy} title={label} aria-label={feedback || label} aria-live="polite">
      {feedback === "Copied" ? <Check size={16} /> : <Copy size={16} />}
      {feedback || (showText && "Copy")}
    </button>
  );
}

export default function ApiServer({ openTextModels, showConfirm, textSettings, telemetry }) {
  const [status, setStatus] = useState(null);
  const [draft, setDraft] = useState({});
  const [busy, setBusy] = useState("");
  const [error, setError] = useState("");
  const [offline, setOffline] = useState("");
  const [name, setName] = useState("");
  const [secret, setSecret] = useState("");
  const [editModel, setEditModel] = useState(null);

  useEffect(() => {
    if (busy) return;
    let cancelled = false;
    let timer;
    async function refresh() {
      try {
        const next = await apiServerRequest();
        if (cancelled) return;
        setStatus(next);
        setOffline("");
        if (next.running) setDraft({});
      } catch (err) {
        if (!cancelled) setOffline(err.message);
      }
      if (!cancelled) timer = setTimeout(refresh, 3000);
    }
    refresh();
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [busy]);

  const running = status?.running;
  const studioHost = status?.studioHost ?? LOCAL;
  const host = draft.host ?? status?.host;
  const port = draft.port ?? status?.port;
  const valid = /^\d+$/.test(port) && Number(port) >= 1024 && Number(port) <= 65535;
  // A wildcard such as 0.0.0.0 is not a destination for remote clients.
  const clientHost = host === studioHost && host !== LOCAL ? window.location.hostname : host;
  const base = valid ? `http://${clientHost}:${Number(port)}/v1` : "";
  const network = host !== LOCAL && (host !== studioHost || !status?.studioLocal);
  const needsKey = network && !status?.keys.length;
  const locked = Boolean(busy || offline);
  const state = !running ? "Stopped" : status.model ? "Running" : "Waiting for model";

  async function update(action, body = {}) {
    setBusy(action);
    setError("");
    try {
      const { secret: issued, ...next } = await apiServerRequest(action, body);
      setStatus(next);
      if (action === "start" || action === "stop") setDraft({});
      if (issued) {
        setSecret(issued);
        setName("");
      }
      return true;
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy("");
    }
  }

  async function savedModel(reload) {
    setEditModel(null);
    if (!reload) return;
    setBusy("reload");
    setError("");
    try {
      await startLlm(editModel.filename, textSettings);
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy("");
    }
  }

  async function revoke(key) {
    const last = running && status.keys.length === 1;
    const confirmed = await showConfirm({
      title: `Revoke “${key.name}”?`,
      message: last
        ? "Revoking the last key will also stop the API server. Your chat model will stay loaded."
        : "Apps using this key will lose access. You can create a new key later.",
      confirmLabel: last ? "Revoke and stop" : "Revoke",
      danger: true,
    });
    if (confirmed) {
      setSecret("");
      update("revoke", { id: key.id });
    }
  }

  return (
    <div className="page api-page">
      <div className="page-scroll">
        <div className="page-column">
          <header className="page-header">
            <div>
              <h1 className="page-title">API Server</h1>
              <p className="page-subtitle">Use your chat model in OpenAI-compatible apps.</p>
            </div>
            {status && (
              <div className="api-actions">
                <span className="api-state" role="status">
                  <span className={`status-indicator ${offline || !running ? "offline" : !status.model ? "busy" : ""}`} />
                  {offline ? "Disconnected" : state}
                </span>
                <button type="button" className={`btn ${running ? "" : "btn-primary"}`}
                  disabled={locked || (!running && (!valid || needsKey))}
                  onClick={() => running ? update("stop") : update("start", { host, port: Number(port) })}>
                  {running ? <Square size={13} fill="currentColor" /> : <Play size={14} fill="currentColor" />}
                  {busy === "stop" ? "Stopping…" : busy === "start" ? "Starting…" : running ? "Stop server" : "Start server"}
                </button>
              </div>
            )}
          </header>
          {(offline || error) && <p role="alert" className="api-notice">{offline || error}</p>}
          {!status && !offline && <p className="row-item-meta" role="status">Checking server…</p>}
          {status && <>
            <div className="row-list">
              <div className="row-item api-model">
                <Box size={20} aria-hidden="true" />
                <div className="row-item-main">
                  <div className="row-item-title">{status.model ? "Model ID"
                    : status.optimizing ? "Optimizing model…" : status.loading ? "Loading model…" : "No text model loaded"}</div>
                  {status.model
                    ? <code className="api-value">{status.model}</code>
                    : <p className="row-item-meta">The API uses the text model loaded in Models.</p>}
                </div>
                {status.model
                  ? <CopyButton value={status.model} label="Copy model ID" />
                  : <button type="button" className="btn" onClick={openTextModels}>Text models <ArrowUpRight size={15} /></button>}
              </div>
              <div className="row-item api-network">
                <label className="field">
                  <span className="field-label">Access</span>
                  <span className="settings-select-wrap">
                    <select className="settings-select" value={host} disabled={locked || running}
                      onChange={e => { setDraft({ ...draft, host: e.target.value }); setError(""); }}>
                      {studioHost !== LOCAL && <option value={studioHost}>Same as studio ({studioHost})</option>}
                      <option value={LOCAL}>This computer only</option>
                      {status.addresses.map(({ address, name }) => (
                        <option key={address} value={address}>LAN · {name} ({address})</option>
                      ))}
                      {studioHost === LOCAL && !status.addresses.length && <option disabled>No private LAN address available</option>}
                      {host !== LOCAL && host !== studioHost && !status.addresses.some(i => i.address === host) &&
                        <option disabled value={host}>{host} unavailable</option>}
                    </select>
                    <ChevronDown size={15} className="settings-select-chevron" aria-hidden="true" />
                  </span>
                </label>
                <label className="field">
                  <span className="field-label">Port</span>
                  <input className="settings-input" type="text" inputMode="numeric" value={port} disabled={locked || running}
                    aria-invalid={!valid} onChange={e => { setDraft({ ...draft, port: e.target.value }); setError(""); }} />
                </label>
                {!valid && <p className="api-notice" role="alert">Enter a port between 1024 and 65535.</p>}
                {network && <p className="row-item-meta" role="status">
                  {needsKey && <strong>Create an API key below to enable network access. </strong>}
                  {host === studioHost && "Restrict access to the dashboard. Anyone who can open it can create API keys. "}
                  HTTP sends keys and messages without encryption.
                </p>}
              </div>
            </div>

            <ApiMonitor runtime={status.runtime} telemetry={telemetry} locked={locked}
              editing={busy === "reload"} onEdit={() => setEditModel(status.runtime)} />
            {status.logging && <LoggingSettings settings={status.logging} liveLevel={status.runtime?.verbosity}
              locked={locked} save={values => update("logging", values)} />}
            <h2 className="page-section-label">Endpoints</h2>
            <div className="row-list">
              <div className="row-item">
                <div className="row-item-main">
                  <div className="field-label">Base URL</div>
                  <code className="api-value api-base">{base || "Enter a valid port"}</code>
                </div>
                <CopyButton value={base} label="Copy base URL" showText />
              </div>
              {endpoints.map(([method, path]) => (
                <div key={path} className="row-item api-endpoint">
                  <span className="tag">{method}</span>
                  <code className="api-value row-item-main">/v1{path}</code>
                  <CopyButton value={base && base + path} label={`Copy full /v1${path} URL`} />
                </div>
              ))}
            </div>

            <h2 className="page-section-label">API keys</h2>
            <div className="row-list">
              {secret ? (
                <div className="row-item api-secret" role="status">
                  <div className="row-item-main">
                    <div className="field-label">Save this key now. It will only appear once.</div>
                    <code className="api-value">{secret}</code>
                  </div>
                  <div className="row-item-actions">
                    <CopyButton value={secret} label="Copy API key" showText />
                    <button type="button" className="btn" onClick={() => setSecret("")}>Done</button>
                  </div>
                </div>
              ) : (
                <form className="row-item api-create" onSubmit={e => { e.preventDefault(); update("keys", { name }); }}>
                  <input className="settings-input" aria-label="Key name" placeholder="Key name, e.g. Desktop app"
                    maxLength={64} required value={name} onChange={e => setName(e.target.value)} disabled={locked} />
                  <button className="btn" disabled={locked || !name.trim()}><Plus size={16} />Create key</button>
                </form>
              )}
              {status.keys.map(key => (
                <div className="row-item" key={key.id}>
                  <KeyRound size={17} aria-hidden="true" />
                  <div className="row-item-main row-item-title">{key.name} <code className="api-value">••••{key.suffix}</code></div>
                  <button type="button" className="btn btn-danger" disabled={locked} aria-label={`Revoke ${key.name}`}
                    onClick={() => revoke(key)}>Revoke</button>
                </div>
              ))}
            </div>
            <p className="row-item-meta api-key-hint">
              {status.keys.length
                ? "Every request to this port requires a key in the Authorization header (Bearer)."
                : network ? "Network access requires an API key."
                : "Local apps can connect without a key. Creating a key will require one for every request to this port."}
            </p>
          </>}
        </div>
      </div>
      {editModel && <ModelProperties model={editModel} globals={textSettings}
        onClose={() => setEditModel(null)} onSaved={savedModel} />}
    </div>
  );
}
