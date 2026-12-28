#!/usr/bin/env bash
# The Linux CUDA plugin loads dynamically. llama-server can start and report
# no devices even when only the plugin's CUDA runtime dependencies are missing.
set -euo pipefail

[[ "$(uname -s)" == Linux && "$(uname -m)" == x86_64 ]] || exit 0
ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
CUDA_DIR="$ROOT_DIR/app/llm-backend/linux/cuda"
[[ -f "$CUDA_DIR/libggml-cuda.so" && -f "$CUDA_DIR/.llama-release" ]] || exit 0
release="$(<"$CUDA_DIR/.llama-release")"
[[ "$release" =~ ^b[0-9]+$ ]] || exit 0

libs=(libcudart.so.12 libcublas.so.12 libcublasLt.so.12)
needs_runtime() {
  if command -v ldd >/dev/null 2>&1; then
    local deps
    deps="$(LC_ALL=C LD_LIBRARY_PATH="$CUDA_DIR${LD_LIBRARY_PATH:+:$LD_LIBRARY_PATH}" ldd "$CUDA_DIR/libggml-cuda.so" 2>&1 || true)"
    grep -Eq 'lib(cudart|cublas|cublasLt)\.so\.12[[:space:]]+=>[[:space:]]+not found' <<< "$deps"
  else
    local lib
    for lib in "${libs[@]}"; do
      [[ -s "$CUDA_DIR/$lib" ]] || return 0
    done
    return 1
  fi
}

needs_runtime || exit 0
asset="cudart-llama-$release-bin-ubuntu-cuda-12.8-x64.tar.gz"
echo "   >>   Missing CUDA 12 libraries for llama.cpp. Downloading $asset"
stage="$(mktemp -d "$CUDA_DIR/.cudart.XXXXXXXX")"
trap 'rm -rf -- "$stage"' EXIT
curl -fSL --retry 2 --connect-timeout 15 --progress-bar \
  "https://github.com/ggml-org/llama.cpp/releases/download/$release/$asset" -o "$stage/runtime.tar.gz"
if [[ "$release" == b13415 ]]; then
  echo "f0dd82ea23ea30bd306b63d9737d957851c75e9a22cff3e6cfe749eec460f34f  $stage/runtime.tar.gz" | sha256sum -c -
fi
tar -xzf "$stage/runtime.tar.gz" --strip-components=1 --no-same-owner -C "$stage"
for lib in "${libs[@]}"; do
  if [[ ! -f "$stage/$lib" || ! -s "$stage/$lib" || -L "$stage/$lib" ]]; then
    echo "   !!   Missing $lib in $asset" >&2
    exit 1
  fi
done
for lib in "${libs[@]}"; do
  mv -f -- "$stage/$lib" "$CUDA_DIR/$lib"
done
if needs_runtime; then
  echo "   !!   Check unresolved dependencies with ldd '$CUDA_DIR/libggml-cuda.so'." >&2
  exit 1
fi
echo "   OK   Installed the llama.cpp CUDA runtime ($release)."
