#!/usr/bin/env bash
# Build Das U-Boot qemu-x86_64 bare-mode ROM for EOS Forge.
#
# Produces a ROM-style firmware image loadable by QEMU via `-bios`.
# This is the lightweight UEFI-capable candidate (U-Boot EFI loader), not OVMF.
#
# Output:
#   vendor/qemu_wasm/firmware/u-boot-x86_64.rom
#   vendor/qemu_wasm/firmware/u-boot-x86_64.meta.json
#
# Usage:
#   bash scripts/build-u-boot-firmware.sh
#   U_BOOT_REF=v2024.10 FORCE=1 bash scripts/build-u-boot-firmware.sh
#
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT"

# Official U-Boot mirror on GitHub (source.denx.de is the canonical upstream
# but is unreliable from some networks; override with U_BOOT_REPO if needed).
U_BOOT_REPO="${U_BOOT_REPO:-https://github.com/u-boot/u-boot.git}"
U_BOOT_REF="${U_BOOT_REF:-v2024.10}"
U_BOOT_COMMIT="${U_BOOT_COMMIT:-}" # optional exact commit override
# Optional explicit boot command. Useful for automated EFI application tests,
# e.g. load from a FAT image and run an EFI binary with bootefi.
U_BOOT_BOOTCMD="${U_BOOT_BOOTCMD:-}"
# qemu-x86_64_defconfig is the default. U-Boot documents 32-bit x86 mode as
# the recommended, more complete mode, so U_BOOT_CONFIG allows building the
# alternate qemu-x86_defconfig without editing this script.
U_BOOT_CONFIG="${U_BOOT_CONFIG:-qemu-x86_64_defconfig}"
U_BOOT_ARTIFACT="${U_BOOT_ARTIFACT:-u-boot-x86_64.rom}"
FORCE="${FORCE:-0}"

OUT_DIR="$ROOT/vendor/qemu_wasm/firmware"
OUT_ROM="$OUT_DIR/$U_BOOT_ARTIFACT"
OUT_META="${OUT_ROM%.rom}.meta.json"

if [[ "$FORCE" != "1" && -f "$OUT_ROM" ]]; then
	echo "U-Boot ROM already exists: $OUT_ROM"
	echo "Set FORCE=1 to rebuild."
	exit 0
fi

DOCKER="${DOCKER:-}"
if [[ -z "$DOCKER" ]]; then
	if command -v docker >/dev/null 2>&1 && docker version >/dev/null 2>&1; then
		DOCKER="docker"
	elif command -v docker.exe >/dev/null 2>&1 && docker.exe version >/dev/null 2>&1; then
		DOCKER="docker.exe"
	else
		echo "error: Docker is required for the isolated U-Boot build." >&2
		exit 1
	fi
fi

mkdir -p "$OUT_DIR"

TMP="$(mktemp -d /tmp/eos-u-boot.XXXXXX)"
cleanup() {
	rm -rf "$TMP" >/dev/null 2>&1 || true
}
trap cleanup EXIT

echo "== U-Boot firmware build =="
echo "Repo: $U_BOOT_REPO"
echo "Ref:  $U_BOOT_REF"
echo "Out:  $OUT_ROM"
echo

echo "Cloning U-Boot..."
git clone --quiet --depth 1 --branch "$U_BOOT_REF" "$U_BOOT_REPO" "$TMP/u-boot"
if [[ -n "$U_BOOT_COMMIT" ]]; then
	git -C "$TMP/u-boot" fetch --quiet --depth 1 origin "$U_BOOT_COMMIT"
	git -C "$TMP/u-boot" checkout --quiet --detach "$U_BOOT_COMMIT"
fi
ACTUAL_COMMIT="$(git -C "$TMP/u-boot" rev-parse HEAD)"
ACTUAL_DESC="$(git -C "$TMP/u-boot" describe --always --tags --dirty 2>/dev/null || echo "$ACTUAL_COMMIT")"
echo "Commit: $ACTUAL_COMMIT ($ACTUAL_DESC)"

# Docker volume paths: docker.exe on Windows needs Windows paths.
SRC_DIR="$TMP/u-boot"
if [[ "$DOCKER" == *.exe ]] && command -v wslpath >/dev/null 2>&1; then
	SRC_DIR="$(wslpath -w "$TMP/u-boot")"
fi

# scripts/config --set-str routes the value through sed's replacement, where
# '&' expands to the whole match. Escape sed metacharacters here (outside the
# single-quoted docker shell payload) so commands like 'load ... && bootefi'
# are stored literally. The escaped value is passed to the container as-is.
ESCAPED_BOOTCMD=""
if [[ -n "$U_BOOT_BOOTCMD" ]]; then
	ESCAPED_BOOTCMD="$(printf '%s' "$U_BOOT_BOOTCMD" | sed -e 's/[\\&]/\\&/g')"
fi

echo "Building in Docker..."
"$DOCKER" run --rm \
	-e "U_BOOT_BOOTCMD=$U_BOOT_BOOTCMD" \
	-e "U_BOOT_CONFIG=$U_BOOT_CONFIG" \
	-e "ESCAPED_BOOTCMD=$ESCAPED_BOOTCMD" \
	-v "$SRC_DIR:/src" -w /src ubuntu:24.04 bash -lc '
	set -euo pipefail
	export DEBIAN_FRONTEND=noninteractive
	apt-get update >/dev/null
	apt-get install -y --no-install-recommends \
		build-essential bc bison flex python3 python3-dev python3-setuptools \
		libssl-dev libgnutls28-dev uuid-dev pkg-config git ca-certificates make swig >/dev/null
	make "$U_BOOT_CONFIG"
	# The selected QEMU defconfig enables EFI loader support in modern U-Boot.
	# Keep config explicit/visible for audit.
	./scripts/config --enable CONFIG_EFI_LOADER || true
	./scripts/config --enable CONFIG_CMD_BOOTEFI || true
	./scripts/config --enable CONFIG_CMD_BOOTEFI_HELLO || true
	# The SPL 8 KiB simple-malloc arena is exhausted by VESA video setup in
	# qemu-wasm ("alloc_simple() alloc space exhausted"). Let U-Boot proper
	# initialise the video device itself and give both stages more early heap.
	./scripts/config --disable CONFIG_SPL_VIDEO || true
	./scripts/config --set-val CONFIG_SPL_SYS_MALLOC_F_LEN 0x10000 || true
	./scripts/config --set-val CONFIG_SYS_MALLOC_F_LEN 0x10000 || true
	# qemu-wasm hangs in `virtio scan` with the legacy PCI transport. Use
	# modern VirtIO only; the QEMU side still presents virtio-blk-pci.
	./scripts/config --disable CONFIG_VIRTIO_PCI_LEGACY || true
	./scripts/config --enable CONFIG_VIRTIO_PCI || true
	if [[ -n "${U_BOOT_BOOTCMD:-}" ]]; then
		./scripts/config --set-str CONFIG_BOOTCOMMAND "$ESCAPED_BOOTCMD"
	fi
	make olddefconfig
	make -j"$(nproc)"
	test -f u-boot.rom
'

cp "$TMP/u-boot/u-boot.rom" "$OUT_ROM"
SIZE="$(wc -c < "$OUT_ROM" | tr -d ' ')"
SHA256="$(sha256sum "$OUT_ROM" | awk '{print $1}')"

cat > "$OUT_META" <<META
{
  "artifact": "$U_BOOT_ARTIFACT",
  "source_repo": "$U_BOOT_REPO",
  "source_ref": "$U_BOOT_REF",
  "source_commit": "$ACTUAL_COMMIT",
  "source_describe": "$ACTUAL_DESC",
  "config": "$U_BOOT_CONFIG",
  "boot_command": $(python3 -c 'import json,sys; print(json.dumps(sys.argv[1]))' "$U_BOOT_BOOTCMD"),
  "build_env": "docker ubuntu:24.04",
  "size_bytes": $SIZE,
  "sha256": "$SHA256",
  "license": "GPL-2.0+ (U-Boot; see upstream Licenses/)",
  "notes": "Bare-mode x86 ROM for QEMU (-bios). EFI loader enabled via $U_BOOT_CONFIG; verify GOP/EFI runtime behavior on target qemu-wasm build."
}
META

echo
echo "Built: $OUT_ROM"
echo "Size:  $SIZE"
echo "SHA256:$SHA256"
echo "Meta:  $OUT_META"
