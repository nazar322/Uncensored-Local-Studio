import React, { useEffect, useId, useRef } from "react";
import { X } from "lucide-react";
import "../styles/model-dialog.css";

export default function ModelDialog({ title, subtitle, busy, onClose, children, footer }) {
  const ref = useRef(null);
  const titleId = useId();
  useEffect(() => {
    const dialog = ref.current;
    dialog.showModal();
    return () => dialog.close();
  }, []);

  return (
    <dialog ref={ref} className="model-dialog" aria-labelledby={titleId}
      onCancel={event => { event.preventDefault(); if (!busy) onClose(); }}>
      <header>
        <div>
          <h2 id={titleId}>{title}</h2>
          <p>{subtitle}</p>
        </div>
        <button type="button" className="icon-btn" aria-label="Close" onClick={onClose} disabled={busy}>
          <X size={18} />
        </button>
      </header>
      <div className="model-dialog-content">{children}</div>
      <footer>{footer}</footer>
    </dialog>
  );
}
