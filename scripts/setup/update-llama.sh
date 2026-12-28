#!/usr/bin/env bash
# Called by mac.sh and linux.sh on every launch. Re-runs setup-llama.sh when an installed
# llama.cpp backend is older than the release pinned in setup-llama.sh, so existing installs
# pick up backend fixes without a full repair. Never blocks launch: failures only warn.

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT_DIR="$(dirname "$(dirname "$SCRIPT_DIR")")"
read -r REQUIRED TARGET < <(bash "$SCRIPT_DIR/setup-llama.sh" --print-target) || exit 0
LLM_ROOT="$ROOT_DIR/app/llm-backend/$TARGET"
[[ -n "$REQUIRED" && -n "$TARGET" && -d "$LLM_ROOT" ]] || exit 0

STALE=""
while IFS= read -r server; do
  dir="$(dirname "$server")"
  installed="$(cat "$dir/.llama-release" 2>/dev/null || true)"
  if [[ "$installed" != "$REQUIRED" ]]; then
    STALE="$dir (${installed:-unknown})"
    break
  fi
done < <(find "$LLM_ROOT" -maxdepth 2 -name llama-server -type f 2>/dev/null)

if [[ -z "$STALE" ]]; then
  # A matching server release can still lack the separately shipped CUDA libraries.
  if [[ "$TARGET" == linux && -x "$LLM_ROOT/cuda/llama-server" ]]; then
    bash "$SCRIPT_DIR/ensure-llama-cuda.sh" || echo "   !!   CUDA runtime repair failed. Continuing with the other text backends." >&2
  fi
  exit 0
fi

echo ""
echo "  Updating the llama.cpp text backend to $REQUIRED (installed: $STALE)..."
if bash "$SCRIPT_DIR/setup-llama.sh"; then
  echo "  llama.cpp text backend updated."
else
  echo "  [WARN] Could not update the llama.cpp backend (offline?). Continuing with the installed version." >&2
fi
exit 0
