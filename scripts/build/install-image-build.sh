#!/usr/bin/env bash
# Run in a stable-diffusion.cpp build directory, after a successful CMake build.
set -euo pipefail

root="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
id="$1"
release="$2"
platform=linux
[[ "$id" != metal ]] || platform=mac
node="$root/app/tools/node-$platform/bin/node"
if [[ ! -x "$node" ]]; then node="$(command -v node)" || { echo "Node.js is needed to verify this build." >&2; exit 1; }; fi
[[ -x bin/sd-server ]] || { echo "Missing bin/sd-server" >&2; exit 1; }

base="$root/app/backend/$platform"
mkdir -p "$base"
stage="$(mktemp -d "$base/.$id-new-XXXXXX")"
trap 'rm -rf "$stage"' EXIT
if [[ "$id" == metal ]]; then
  cp bin/sd-server "$stage/sd"
else
  cp bin/sd-server "$stage/sd-server-$id"
  cp bin/sd-server "$stage/sd-$id"
  if [[ -f bin/sd-cli ]]; then
    cp bin/sd-cli "$stage/sd-cli-$id"
  elif [[ -f bin/sd ]]; then
    cp bin/sd "$stage/sd-cli-$id"
  fi
fi

# Dereference versioned library links so the install can live on exFAT.
while IFS= read -r -d '' lib; do
  cp -L "$lib" "$stage/"
done < <(find . \( -type f -o -type l \) \( -name "*.so" -o -name "*.so.*" -o -name "*.dylib" -o -name "*.metallib" \) -print0)
"$node" "$root/scripts/server/image-engine.cjs" install "$id" "$stage" "source-$release"
