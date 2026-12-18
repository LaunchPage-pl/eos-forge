#!/usr/bin/env bash
# Fetch/build QEMU WASM artifacts for EOS Forge (x86_64 guest).
#
# Supported (recommended): Docker Desktop / Docker Engine.
# This follows the official ktock/qemu-wasm build flow:
#   https://github.com/ktock/qemu-wasm
#
# Artifacts are NOT committed. Output goes to vendor/qemu_wasm/:
#   qemu-system-x86_64.wasm
#   qemu-system-x86_64.js
#   qemu-system-x86_64.worker.js (when produced)
#
# Usage:
#   bash scripts/fetch-qemu-assets.sh
#   QEMU_WASM_COMMIT=<commit-or-branch> bash scripts/fetch-qemu-assets.sh
#
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT"

QEMU_WASM_REPO="${QEMU_WASM_REPO:-https://github.com/ktock/qemu-wasm.git}"
QEMU_WASM_COMMIT="${QEMU_WASM_COMMIT:-master}"

VENDOR="$ROOT/vendor/qemu_wasm"
mkdir -p "$VENDOR"

echo "== QEMU WASM artifact staging =="
echo "Repo:    $QEMU_WASM_REPO"
echo "Commit:  $QEMU_WASM_COMMIT"
echo "Target:  $VENDOR"
echo

fetch_pc_bios() {
	local base="https://raw.githubusercontent.com/ktock/qemu-wasm/${QEMU_WASM_COMMIT}/pc-bios"
	local dest="$VENDOR/pc-bios"
	mkdir -p "$dest"
	echo "Fetching pc-bios assets ..."
	local f
	for f in bios-256k.bin vgabios-stdvga.bin kvmvapic.bin linuxboot_dma.bin efi-e1000.rom; do
		if [[ -f "$dest/$f" ]]; then
			continue
		fi
		echo "  - $f"
		curl -fsSL -o "$dest/$f" "$base/$f"
	done
}

FORCE="${FORCE:-0}"
if [[ "$FORCE" != "1" && -f "$VENDOR/qemu-system-x86_64.wasm" && -f "$VENDOR/qemu-system-x86_64.js" ]]; then
	echo "QEMU WASM artifacts already present in $VENDOR"
	echo "Delete them or set FORCE=1 to force a rebuild."
	fetch_pc_bios
	echo "Done."
	exit 0
fi

if ! command -v docker >/dev/null 2>&1; then
	echo "error: docker not found." >&2
	echo "Building qemu-wasm requires Docker (it provides the wasm deps like glib/pixman)." >&2
	echo "Install Docker Desktop (Windows/macOS) or Docker Engine (Linux), then re-run:" >&2
	echo "  bash scripts/fetch-qemu-assets.sh" >&2
	exit 1
fi

JOBS="${JOBS:-$(nproc 2>/dev/null || sysctl -n hw.ncpu 2>/dev/null || echo 4)}"
TMP="$(mktemp -d)"
cleanup() {
	docker rm -f build-qemu-wasm >/dev/null 2>&1 || true
	# Docker/meson may create root-owned files in the mounted source tree; clean via container.
	if [[ -d "$TMP/qemu-wasm" ]] && command -v docker >/dev/null 2>&1; then
		docker run --rm -v "$TMP/qemu-wasm":/qemu alpine sh -c 'rm -rf /qemu/* /qemu/.[!.]* /qemu/..?* 2>/dev/null || true' >/dev/null 2>&1 \
			|| docker run --rm -v "$TMP/qemu-wasm":/qemu eos-forge-qemu-wasm-build sh -c 'rm -rf /qemu/* /qemu/.[!.]* /qemu/..?* 2>/dev/null || true' >/dev/null 2>&1 \
			|| true
	fi
	chmod -R u+rwX "$TMP" >/dev/null 2>&1 || true
	rm -rf "$TMP" >/dev/null 2>&1 || true
}
trap cleanup EXIT

echo "Cloning $QEMU_WASM_REPO@$QEMU_WASM_COMMIT ..."
git clone --quiet --depth 1 --branch "$QEMU_WASM_COMMIT" "$QEMU_WASM_REPO" "$TMP/qemu-wasm"

# Patch upstream Dockerfile for moved/unstable zlib URL (zlib.net removes old releases).
# Use the stable GitHub release mirror / fossils path.
if grep -q 'https://zlib.net/zlib-$ZLIB_VERSION.tar.xz' "$TMP/qemu-wasm/Dockerfile"; then
	echo "Patching Dockerfile zlib URL to stable mirror ..."
	sed -i 's|https://zlib.net/zlib-$ZLIB_VERSION.tar.xz|https://github.com/madler/zlib/releases/download/v$ZLIB_VERSION/zlib-$ZLIB_VERSION.tar.xz|g' "$TMP/qemu-wasm/Dockerfile"
fi

echo "Building Docker image (qemu-wasm deps) ..."
docker build -t eos-forge-qemu-wasm-build - < "$TMP/qemu-wasm/Dockerfile"

echo "Starting build container ..."
docker rm -f build-qemu-wasm >/dev/null 2>&1 || true
# Mount as rw: meson may need to initialize subprojects (e.g. dtc) in the source tree.
docker run --rm -d --name build-qemu-wasm -v "$TMP/qemu-wasm":/qemu eos-forge-qemu-wasm-build >/dev/null

echo "Configuring + building qemu-system-x86_64 (this takes a while) ..."
EXTRA_CFLAGS="-O3 -g -Wno-error=unused-command-line-argument -matomics -mbulk-memory -DNDEBUG -DG_DISABLE_ASSERT -D_GNU_SOURCE -sASYNCIFY=1 -pthread -sPROXY_TO_PTHREAD=1 -sFORCE_FILESYSTEM -sALLOW_TABLE_GROWTH -sTOTAL_MEMORY=2300MB -sWASM_BIGINT -sMALLOC=mimalloc --js-library=/build/node_modules/xterm-pty/emscripten-pty.js -sEXPORT_ES6=1 -sASYNCIFY_IMPORTS=ffi_call_js"
docker exec build-qemu-wasm emconfigure /qemu/configure --static --target-list=x86_64-softmmu --cpu=wasm32 --cross-prefix= \
	--without-default-features --enable-system --with-coroutine=fiber --enable-virtfs \
	--extra-cflags="$EXTRA_CFLAGS" --extra-cxxflags="$EXTRA_CFLAGS" \
	--extra-ldflags="-sEXPORTED_RUNTIME_METHODS=getTempRet0,setTempRet0,addFunction,removeFunction,TTY,FS"

docker exec build-qemu-wasm emmake make -j"$JOBS" qemu-system-x86_64

echo "Copying artifacts ..."
# Emscripten output names can vary by version/options; copy what exists.
docker cp build-qemu-wasm:/build/qemu-system-x86_64.wasm "$VENDOR/qemu-system-x86_64.wasm"
docker cp build-qemu-wasm:/build/qemu-system-x86_64 "$VENDOR/qemu-system-x86_64.js" 2>/dev/null || \
	docker cp build-qemu-wasm:/build/qemu-system-x86_64.js "$VENDOR/qemu-system-x86_64.js"
docker cp build-qemu-wasm:/build/qemu-system-x86_64.worker.js "$VENDOR/qemu-system-x86_64.worker.js" 2>/dev/null || true

fetch_pc_bios

echo
echo "QEMU WASM build complete. Artifacts staged in $VENDOR"
ls -lh "$VENDOR"/qemu-system-x86_64.* 2>/dev/null || true
echo
echo "Note: booting real guests also needs BIOS/pc-bios assets and a guest image."
echo "See https://github.com/ktock/qemu-wasm for packaging (file_packager / pc-bios)."
