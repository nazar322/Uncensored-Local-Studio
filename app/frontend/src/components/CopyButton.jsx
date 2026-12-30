import { useEffect, useState } from "react";
import { Check, Copy } from "lucide-react";

export default function CopyButton({ value, label, showText = false }) {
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
