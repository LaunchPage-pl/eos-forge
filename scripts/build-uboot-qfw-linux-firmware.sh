#!/usr/bin/env bash
# Build the U-Boot QFW Linux (x86 zboot) ROM for EOS Forge.
#
# Boots the existing reference Linux guest under UEFI without rebuilding the
# kernel: QEMU publishes the -kernel bzImage (setup + payload) and the -append
# cmdline through fw_cfg; U-Boot copies both with `qfw load` (which also sets
# bootargs from the cmdline) and starts the legacy x86 boot protocol with the
# native `zboot` command. The reference bzImage has no CONFIG_EFI_STUB, so
# bootefi is not used here.
#
# The build also patches qemu-x86_i440fx.dts PIRQ routing (U_BOOT_PIRQ_VIRTIO=1)
# to add the guest virtio-blk-pci slot 00:04.0 INTA -> PIRQD. The reference
# kernel has CONFIG_ACPI=n and no PCI MSI, so without that $PIR entry the PIIX
# INTERRUPT_LINE register is 0 and virtio_blk probe fails with -ENOSPC.
#
# BOOTCOMMAND notes:
#   - `setenv bootargs` clears the environment before qfw load; qfw load then
#     restores bootargs from QEMU's -append (do not clear it afterwards).
#   - qfw load sets `filesize` to the payload without the setup header, so the
#     full bzImage size is passed to zboot explicitly.
#
# Input:
#   vendor/qemu_wasm/guest/bzImage (pinned SHA256 and size below)
#
# Outputs:
#   vendor/qemu_wasm/firmware/u-boot-x86_64-qfwlinux.rom
#   vendor/qemu_wasm/firmware/u-boot-x86_64-qfwlinux.meta.json
#
# The existing U-Boot ROMs (u-boot-x86_64.rom, u-boot-x86_64-qfwprobe.rom,
# u-boot-x86_64-qfwvga.rom) and the BIOS Linux manifest are not modified.
#
# Usage:
#   bash scripts/build-uboot-qfw-linux-firmware.sh
#
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT"

FW_DIR="$ROOT/vendor/qemu_wasm/firmware"
ROM_NAME="u-boot-x86_64-qfwlinux.rom"
KERNEL="$ROOT/vendor/qemu_wasm/guest/bzImage"

# Pinned reference guest kernel (GUEST_REVISION=linux-ps2-atkbd-fbcon-v2,
# 6.1.0 with ATKBD/INPUT/EVDEV and simplefb/fbcon). A different kernel fails
# loudly instead of booting with a stale size in BOOTCOMMAND.
KERNEL_BYTES_EXPECTED=3391616
KERNEL_SHA256_EXPECTED="8c69737516203bf6d0d58ed326719b5d3974edab2d23866550ed4250781ca5c6"

if [[ ! -f "$KERNEL" ]]; then
	echo "error: missing $KERNEL" >&2
	echo "Run scripts/fetch-qemu-assets.sh first to build the reference Linux guest." >&2
	exit 1
fi

if ! command -v python3 >/dev/null 2>&1; then
	echo "error: python3 is required to verify the reference bzImage" >&2
	exit 1
fi

python3 - "$KERNEL" "$KERNEL_BYTES_EXPECTED" "$KERNEL_SHA256_EXPECTED" <<'PY'
import hashlib, pathlib, sys
kernel = pathlib.Path(sys.argv[1]).read_bytes()
want_size = int(sys.argv[2])
want_sha = sys.argv[3]
actual_sha = hashlib.sha256(kernel).hexdigest()
if len(kernel) != want_size or actual_sha != want_sha:
    raise SystemExit(
        f"error: {sys.argv[1]} is {len(kernel)} bytes sha256 {actual_sha}; "
        f"expected {want_size} bytes sha256 {want_sha}"
    )
print(f"Kernel OK: {len(kernel)} bytes {actual_sha}")
PY

KERNEL_SIZE_HEX="$(printf '0x%x' "$KERNEL_BYTES_EXPECTED")"
BOOT_CMD="setenv stdout vidconsole,serial; setenv stderr vidconsole,serial; setenv bootargs; echo QFW_BOOT; qfw cpus; qfw load 0x1000000 0x2000000; zboot 0x1000000 $KERNEL_SIZE_HEX"

FORCE="${FORCE:-1}" \
U_BOOT_ARTIFACT="$ROM_NAME" \
U_BOOT_BOOTCMD="$BOOT_CMD" \
U_BOOT_VIDEO_BOCHS=1 \
U_BOOT_BOCHS_X=1024 \
U_BOOT_BOCHS_Y=768 \
U_BOOT_SCREEN_INFO=1 \
U_BOOT_PIRQ_VIRTIO=1 \
U_BOOT_REPRODUCIBLE=1 \
	bash "$ROOT/scripts/build-u-boot-firmware.sh"

echo
echo "QFW Linux zboot ROM ready: $FW_DIR/$ROM_NAME"
