#!/usr/bin/env bash
#
# Uncensored AI Studio - Compile backends from source
# For Linux systems with GLIBC < 2.38 or macOS systems that need a local Metal build.
#

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT_DIR="$(dirname "$(dirname "$SCRIPT_DIR")")"
APP_DIR="$ROOT_DIR/app"
PLATFORM="$(uname -s)"
if [ "$PLATFORM" = "Darwin" ]; then
    BACKEND_DIR="$APP_DIR/backend/mac"
else
    BACKEND_DIR="$APP_DIR/backend/linux"
fi
BUILD_DIR="$APP_DIR/tools/build-sd"
JOBS="$(getconf _NPROCESSORS_ONLN 2>/dev/null || sysctl -n hw.ncpu 2>/dev/null || echo 4)"

# Pinned release tag
PINNED_TAG="master-1352-400a530"

echo "=== Uncensored AI Studio - Build from Source ==="
echo "Target directories:"
echo "  CPU Backend   -> $BACKEND_DIR/cpu"
echo "  Vulkan Backend -> $BACKEND_DIR/vulkan"
echo ""

# 1. Clone stable-diffusion.cpp
if [ ! -d "$BUILD_DIR" ]; then
    echo "Cloning stable-diffusion.cpp..."
    git clone https://github.com/leejet/stable-diffusion.cpp.git "$BUILD_DIR"
else
    echo "Using existing stable-diffusion.cpp directory."
fi

cd "$BUILD_DIR"
echo "Checking out pinned tag $PINNED_TAG..."
git fetch origin
git checkout -f "$PINNED_TAG"
git submodule update --init --recursive

if [ "$PLATFORM" = "Darwin" ]; then
    echo ""
    echo "=== Building macOS Metal Backend ==="
    rm -rf build-metal && mkdir build-metal && cd build-metal
    cmake .. -DSD_METAL=ON -DSD_BUILD_SHARED_LIBS=ON -DCMAKE_BUILD_TYPE=Release
    cmake --build . --config Release -j"$JOBS"

    bash "$SCRIPT_DIR/install-image-build.sh" metal "$PINNED_TAG"
    echo "=== macOS Metal build completed successfully! ==="
    exit 0
fi

# 2. Build CPU Backend
echo ""
echo "=== Building CPU Backend ==="
rm -rf build-cpu && mkdir build-cpu && cd build-cpu
cmake .. -DSD_BUILD_SHARED_LIBS=ON -DCMAKE_BUILD_TYPE=Release
cmake --build . --config Release -j"$JOBS"

bash "$SCRIPT_DIR/install-image-build.sh" cpu "$PINNED_TAG"

# 3. Build Vulkan Backend
cd "$BUILD_DIR"
echo ""
echo "=== Building Vulkan Backend ==="
if rm -rf build-vulkan && mkdir build-vulkan && cd build-vulkan && \
   cmake .. -DSD_VULKAN=ON -DSD_BUILD_SHARED_LIBS=ON -DCMAKE_BUILD_TYPE=Release && \
   cmake --build . --config Release -j"$JOBS"; then

    bash "$SCRIPT_DIR/install-image-build.sh" vulkan "$PINNED_TAG" || echo "WARNING: Vulkan verification failed. Keeping the installed backend."
else
    echo "WARNING: Vulkan backend build failed. Bypassing Vulkan backend compilation..."
fi
cd "$BUILD_DIR"
echo ""
echo "=== Building CUDA Backend ==="
rm -rf build-cuda && mkdir build-cuda && cd build-cuda
cmake .. -DSD_CUDA=ON -DSD_BUILD_SHARED_LIBS=ON -DCMAKE_BUILD_TYPE=Release -DGGML_CUDA_FORCE_MMQ=ON
cmake --build . --config Release -j"$JOBS"

bash "$SCRIPT_DIR/install-image-build.sh" cuda "$PINNED_TAG"

echo ""
echo "=== Build from source completed successfully! ==="
