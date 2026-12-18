#!/usr/bin/env bash
# Fetch or build QEMU WASM artifacts for EOS Forge.
#
# QEMU WASM is built from https://github.com/ktock/qemu-wasm
# (pinned commit below). The build requires Emscripten, glib, zlib and
# libffi compiled to wasm. The simplest reproducible path is the upstream
# Dockerfile; this script documents both the Docker and local emcc paths.
#
# Artifacts are NOT committed to the repository. Run this script after
# cloning the repo to produce vendor/qemu_wasm/ contents:
#   qemu-system-x86_64.wasm   QEMU emulator (x86_64-softmmu, wasm32)
#   qemu-system-x86_64.js     Emscripten glue JS
#   qemu-system-x86_64.worker.js  Web Worker glue (for threads)
#   qemu-system-x86_64.data   Preloaded files (BIOS, VGA, disk images)
#   load.js                   file_packager output
#
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT"

# Pinned upstream commit/branch of ktock/qemu-wasm (default branch is master).
QEMU_WASM_COMMIT="${QEMU_WASM_COMMIT:-master}"
QEMU_WASM_REPO="${QEMU_WASM_REPO:-https://github.com/ktock/qemu-wasm.git}"

VENDOR="$ROOT/vendor/qemu_wasm"
mkdir -p "$VENDOR"

echo "== QEMU WASM artifact staging =="
echo "Repo:    $QEMU_WASM_REPO"
echo "Commit:  $QEMU_WASM_COMMIT"
echo "Target:  $VENDOR"
echo

# Check for Emscripten.
if ! command -v emcc >/dev/null 2>&1; then
	for emsdk_env in "${EMSDK:-}/emsdk_env.sh" "$HOME/emsdk/emsdk_env.sh" "/home/iskra/emsdk/emsdk_env.sh"; do
		if [[ -f "$emsdk_env" ]]; then
			echo "note: emcc not on PATH; trying $emsdk_env" >&2
			# shellcheck disable=SC1091
			source "$emsdk_env" >/dev/null 2>&1 || true
			break
		fi
	done
fi

if command -v emcc >/dev/null 2>&1; then
	echo "emcc found: $(emcc --version | head -1)"
else
	echo "error: emcc not found — cannot build QEMU WASM." >&2
	echo "Install emsdk (https://emscripten.org/docs/getting_started/downloads.html) and ensure emcc is on PATH." >&2
	echo "On WSL/Linux you can also set EMSDK=/path/to/emsdk before running this script." >&2
	exit 1
fi

# If we already have artifacts, skip.
if [[ -f "$VENDOR/qemu-system-x86_64.wasm" && -f "$VENDOR/qemu-system-x86_64.js" ]]; then
	echo "QEMU WASM artifacts already present in $VENDOR"
	exit 0
fi

echo "Building QEMU WASM from $QEMU_WASM_REPO@$QEMU_WASM_COMMIT ..."
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT

git clone --quiet --depth 1 --branch "$QEMU_WASM_COMMIT" "$QEMU_WASM_REPO" "$TMP/qemu-wasm"

# Source and build with emscripten (following upstream README).
cd "$TMP/qemu-wasm"

EXTRA_CFLAGS="-O3 -g -Wno-error=unused-command-line-argument -matomics -mbulk-memory -DNDEBUG -DG_DISABLE_ASSERT -D_GNU_SOURCE -sASYNCIFY=1 -pthread -sPROXY_TO_PTHREAD=1 -sFORCE_FILESYSTEM -sALLOW_TABLE_GROWTH -sTOTAL_MEMORY=2300MB -sWASM_BIGINT -sMALLOC=mimalloc -sEXPORT_ES6=1"

emconfigure ./configure --static --target-list=x86_64-softmmu --cpu=wasm32 --cross-prefix= \
	--without-default-features --enable-system --with-coroutine=fiber --enable-virtfs \
	--extra-cflags="$EXTRA_CFLAGS" --extra-cxxflags="$EXTRA_CFLAGS" \
	--extra-ldflags="-sEXPORTED_RUNTIME_METHODS=getTempRet0,setTempRet0,addFunction,removeFunction,TTY,FS"

JOBS="$(nproc 2>/dev/null || sysctl -n hw.ncpu 2>/dev/null || echo 4)"
emmake make -j"$JOBS" qemu-system-x86_64

# Copy artifacts.
cp -v qemu-system-x86_64 "$VENDOR/qemu-system-x86_64.wasm" 2>/dev/null || true
cp -v qemu-system-x86_64.js "$VENDOR/qemu-system-x86_64.js" 2>/dev/null || true
cp -v qemu-system-x86_64.worker.js "$VENDOR/qemu-system-x86_64.worker.js" 2>/dev/null || true
cp -v qemu-system-x86_64.data "$VENDOR/qemu-system-x86_64.data" 2>/dev/null || true

echo "QEMU WASM build complete. Artifacts staged in $VENDOR"
echo "Note: you must also provide PC BIOS files (bios-256k.bin, vgabios-stdvga.bin,"
echo "OVMF_CODE.fd, OVMF_VARS.fd) in vendor/qemu_wasm/pc-bios/ for UEFI boot."
