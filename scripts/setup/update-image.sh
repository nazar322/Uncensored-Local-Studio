#!/usr/bin/env bash
# Called by linux.sh and mac.sh. Updates installed image engines (CPU, Vulkan or Metal) that are
# older than the release pinned in setup.sh, because existing installs never re-run setup.
# Never blocks launch: failures only warn and the installed engine keeps working.

[[ "${ULS_SKIP_IMAGE_UPDATE:-}" != 1 ]] || exit 0
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT_DIR="$(dirname "$(dirname "$SCRIPT_DIR")")"
ENGINE_ROOT="$ROOT_DIR/app/backend/linux"

REQUIRED="$(sed -n 's/^SD_RELEASE="\([^"]*\)"$/\1/p' "$SCRIPT_DIR/setup.sh" | head -n 1)"
[[ -n "$REQUIRED" ]] || exit 0
engines=(cpu vulkan)
if [[ "$(uname -s)" == Darwin ]]; then
  [[ "$(sw_vers -productVersion | cut -d. -f1)" -ge 26 ]] || exit 0
  ENGINE_ROOT="$ROOT_DIR/app/backend/mac"
  engines=(metal)
fi

STALE=""
for id in "${engines[@]}"; do
  [[ -f "$ENGINE_ROOT/$id/.keep-version" ]] && continue
  if [[ "$id" == metal ]]; then
    [[ -x "$ENGINE_ROOT/metal/sd" || -x "$ENGINE_ROOT/sd" ]] || continue
  else
    [[ -x "$ENGINE_ROOT/$id/sd-server-$id" ]] || continue
  fi
  installed="$(cat "$ENGINE_ROOT/$id/.backend-version" 2>/dev/null || true)"
  skipped="$(cat "$ENGINE_ROOT/.$id-update-skipped" 2>/dev/null || true)"
  if [[ "$installed" != "$REQUIRED" && "$installed" != source-* && "$skipped" != "$REQUIRED" ]]; then
    STALE="$id"
    break
  fi
done
[[ -n "$STALE" ]] || exit 0

echo ""
echo "  Updating the image engine to $REQUIRED..."
if bash "$SCRIPT_DIR/setup.sh" --image-engine-only; then
  echo "  Image engine is up to date."
else
  echo "  [WARN] Could not update the image engine (offline?). Continuing with the installed version." >&2
fi
exit 0
