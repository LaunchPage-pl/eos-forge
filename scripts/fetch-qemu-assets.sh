#!/usr/bin/env bash
# Fetch/build QEMU WASM artifacts for EOS Forge (x86_64 guest).
#
# Supported (recommended): Docker Desktop / Docker Engine.
# This follows the official ktock/qemu-wasm build flow:
#   https://github.com/ktock/qemu-wasm
#
# Artifacts are NOT committed. Output goes to vendor/qemu_wasm/:
#   qemu-system-x86_64.wasm / .js / .worker.js
#   pc-bios/*               (SeaBIOS + VGA BIOS)
#   guest/bzImage, guest/rootfs.bin (small BusyBox Linux used by examples/basic)
#
# Usage:
#   bash scripts/fetch-qemu-assets.sh
#   QEMU_WASM_COMMIT=<commit-or-branch> FORCE=1 bash scripts/fetch-qemu-assets.sh
#
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT"

QEMU_WASM_REPO="${QEMU_WASM_REPO:-https://github.com/ktock/qemu-wasm.git}"
# Pinned so that a published Forge build can be reproduced exactly.
QEMU_WASM_COMMIT="${QEMU_WASM_COMMIT:-0ef7b4e2814b231705d8371dd7997f5b72e70baf}"
VENDOR="$ROOT/vendor/qemu_wasm"
GUEST="$VENDOR/guest"

mkdir -p "$VENDOR" "$GUEST"

echo "== QEMU WASM artifact staging =="
echo "Repo:    $QEMU_WASM_REPO"
echo "Commit:  $QEMU_WASM_COMMIT"
echo "Target:  $VENDOR"
echo

fetch_pc_bios() {
	local base="https://raw.githubusercontent.com/ktock/qemu-wasm/${QEMU_WASM_COMMIT}/pc-bios"
	local dest="$VENDOR/pc-bios"
	mkdir -p "$dest"
	echo "== pc-bios =="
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
NEED_QEMU_BUILD=0
if [[ "$FORCE" == "1" || ! -f "$VENDOR/qemu-system-x86_64.wasm" || ! -f "$VENDOR/qemu-system-x86_64.js" ]]; then
	NEED_QEMU_BUILD=1
fi
NEED_GUEST=0
if [[ ! -f "$GUEST/bzImage" || ! -f "$GUEST/rootfs.bin" ]]; then
	NEED_GUEST=1
fi

if [[ "$NEED_QEMU_BUILD" == "0" && "$NEED_GUEST" == "0" ]]; then
	echo "QEMU artifacts and guest fixtures are already present."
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
SRC="$TMP/qemu-wasm"
cleanup() {
	docker rm -f build-qemu-wasm >/dev/null 2>&1 || true
	# Docker/meson may create root-owned files in the mounted source tree; clean via container.
	if [[ -d "$SRC" ]] && command -v docker >/dev/null 2>&1; then
		docker run --rm -v "$SRC":/qemu alpine sh -c 'rm -rf /qemu/* /qemu/.[!.]* /qemu/..?* 2>/dev/null || true' >/dev/null 2>&1 \
			|| docker run --rm -v "$SRC":/qemu eos-forge-qemu-wasm-build sh -c 'rm -rf /qemu/* /qemu/.[!.]* /qemu/..?* 2>/dev/null || true' >/dev/null 2>&1 \
			|| true
	fi
	chmod -R u+rwX "$TMP" >/dev/null 2>&1 || true
	rm -rf "$TMP" >/dev/null 2>&1 || true
}
trap cleanup EXIT

echo "Cloning $QEMU_WASM_REPO@$QEMU_WASM_COMMIT ..."
# `--branch` only accepts refs; pinned SHAs need an explicit fetch.
git clone --quiet --depth 1 "$QEMU_WASM_REPO" "$SRC"
if [[ "$QEMU_WASM_COMMIT" != "master" && "$QEMU_WASM_COMMIT" != "main" ]]; then
	git -C "$SRC" fetch --quiet --depth 1 origin "$QEMU_WASM_COMMIT"
	git -C "$SRC" checkout --quiet --detach FETCH_HEAD
fi

if [[ "$NEED_QEMU_BUILD" == "1" ]]; then
	# Patch upstream Dockerfile for moved/unstable zlib URL (zlib.net removes old releases).
	# Use the stable GitHub release mirror / fossils path.
	if grep -q 'https://zlib.net/zlib-$ZLIB_VERSION.tar.xz' "$SRC/Dockerfile"; then
		echo "Patching Dockerfile zlib URL to stable mirror ..."
		sed -i 's|https://zlib.net/zlib-$ZLIB_VERSION.tar.xz|https://github.com/madler/zlib/releases/download/v$ZLIB_VERSION/zlib-$ZLIB_VERSION.tar.xz|g' "$SRC/Dockerfile"
	fi

	echo "Building Docker image (qemu-wasm deps) ..."
	docker build -t eos-forge-qemu-wasm-build - < "$SRC/Dockerfile"

	echo "Starting build container ..."
	docker rm -f build-qemu-wasm >/dev/null 2>&1 || true
	# Mount as rw: meson may need to initialize subprojects (e.g. dtc) in the source tree.
	docker run --rm -d --name build-qemu-wasm -v "$SRC":/qemu eos-forge-qemu-wasm-build >/dev/null

	echo "Configuring + building qemu-system-x86_64 (this takes a while) ..."
	EXTRA_CFLAGS="-O3 -g -Wno-error=unused-command-line-argument -matomics -mbulk-memory -DNDEBUG -DG_DISABLE_ASSERT -D_GNU_SOURCE -sASYNCIFY=1 -pthread -sPROXY_TO_PTHREAD=1 -sFORCE_FILESYSTEM -sALLOW_TABLE_GROWTH -sTOTAL_MEMORY=2300MB -sWASM_BIGINT -sMALLOC=mimalloc --js-library=/build/node_modules/xterm-pty/emscripten-pty.js -sEXPORT_ES6=1 -sASYNCIFY_IMPORTS=ffi_call_js"
	# Keep flags identical to upstream's x86_64 example. Extra flags such as
	# --with-coroutine=fiber change timer/coroutine behaviour and prevent the
	# guest kernel from completing PIT/TSC calibration.
	docker exec build-qemu-wasm emconfigure /qemu/configure --static --target-list=x86_64-softmmu --cpu=wasm32 --cross-prefix= \
		--without-default-features --enable-system \
		--extra-cflags="$EXTRA_CFLAGS" --extra-cxxflags="$EXTRA_CFLAGS" \
		--extra-ldflags="-sEXPORTED_RUNTIME_METHODS=getTempRet0,setTempRet0,addFunction,removeFunction,TTY,FS"

	docker exec build-qemu-wasm emmake make -j"$JOBS" qemu-system-x86_64

	echo "Copying artifacts ..."
	# Emscripten output names can vary by version/options; copy what exists.
	docker cp build-qemu-wasm:/build/qemu-system-x86_64.wasm "$VENDOR/qemu-system-x86_64.wasm"
	docker cp build-qemu-wasm:/build/qemu-system-x86_64 "$VENDOR/qemu-system-x86_64.js" 2>/dev/null || \
		docker cp build-qemu-wasm:/build/qemu-system-x86_64.js "$VENDOR/qemu-system-x86_64.js"
	docker cp build-qemu-wasm:/build/qemu-system-x86_64.worker.js "$VENDOR/qemu-system-x86_64.worker.js" 2>/dev/null || true
else
	echo "QEMU artifacts already present; skipping emulator build."
fi

if [[ "$NEED_GUEST" == "1" ]]; then
	echo "== guest fixtures =="
	echo "Building small BusyBox Linux image (bzImage + rootfs.bin) ..."
	GUEST_TMP="$TMP/guest"
	mkdir -p "$GUEST_TMP"
	docker build --output=type=local,dest="$GUEST_TMP" "$SRC/examples/x86_64/image"
	cp "$GUEST_TMP/bzImage" "$GUEST/bzImage"
	cp "$GUEST_TMP/rootfs.bin" "$GUEST/rootfs.bin"
fi

fetch_pc_bios

echo
echo "QEMU WASM staging complete:"
ls -lh "$VENDOR"/qemu-system-x86_64.* "$VENDOR"/pc-bios/bios-256k.bin "$VENDOR"/pc-bios/vgabios-stdvga.bin "$GUEST"/* 2>/dev/null || true
