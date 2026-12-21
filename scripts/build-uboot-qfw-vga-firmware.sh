#!/usr/bin/env bash
# Build the canvas-capable U-Boot QFW EFI Shell ROM for EOS Forge.
#
# Unlike scripts/build-uboot-qfw-firmware.sh (which patches the 146-byte
# CONFIG_BOOTCOMMAND slot in the stock serial ROM), this wrapper rebuilds
# U-Boot v2024.10 from source with the boot command compiled in:
#   - CONFIG_VIDEO_BOCHS=y, 1024x768x32; CONFIG_VIDEO_VESA disabled
#   - bochs.c resets the VGA attribute-controller flip-flop before enabling
#     the display (QEMU otherwise stays in GMODE_BLANK and never resizes)
#   - CONFIG_BOOTCOMMAND sets stdout/stderr to vidconsole,serial and boots
#     the EFI Shell loaded from fw_cfg with `qfw load` + `bootefi`
#   - reproducible timestamp pinned to the U-Boot commit
#
# The serial-only ROM and u-boot-x86_64-qfwprobe.rom are not modified.
# The EFI payload kernel (shellx64-bzimage.bin) is shared with the QFW probe
# and must already exist from scripts/build-uboot-qfw-firmware.sh.
#
# Outputs:
#   vendor/qemu_wasm/firmware/u-boot-x86_64-qfwvga.rom
#   vendor/qemu_wasm/firmware/u-boot-x86_64-qfwvga.meta.json
#
# Usage:
#   bash scripts/build-uboot-qfw-vga-firmware.sh
#
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT"

FW_DIR="$ROOT/vendor/qemu_wasm/firmware"
ROM_NAME="u-boot-x86_64-qfwvga.rom"
KERNEL="$FW_DIR/shellx64-bzimage.bin"
KERNEL_META="$FW_DIR/shellx64-bzimage.meta.json"
BOOT_CMD="setenv stdout vidconsole,serial; setenv stderr vidconsole,serial; setenv bootargs; echo QFW_BOOT; qfw cpus; qfw load 0x1000000 0x2000000; bootefi 0x1000400:11c000"

if [[ ! -f "$KERNEL" ]]; then
	echo "error: missing $KERNEL" >&2
	echo "Run scripts/build-uboot-qfw-firmware.sh first to create shellx64-bzimage.bin." >&2
	exit 1
fi

if [[ -f "$KERNEL_META" ]] && command -v python3 >/dev/null 2>&1; then
	python3 - "$KERNEL" "$KERNEL_META" <<'PY'
import hashlib, json, pathlib, sys
kernel = pathlib.Path(sys.argv[1]).read_bytes()
meta = json.loads(pathlib.Path(sys.argv[2]).read_text(encoding='utf-8'))
actual = hashlib.sha256(kernel).hexdigest()
if actual != meta.get('sha256'):
    raise SystemExit(f"error: shellx64-bzimage.bin sha256 {actual} does not match {meta.get('sha256')}")
print(f"Kernel OK: {actual}")
PY
fi

FORCE="${FORCE:-1}" \
U_BOOT_ARTIFACT="$ROM_NAME" \
U_BOOT_BOOTCMD="$BOOT_CMD" \
U_BOOT_VIDEO_BOCHS=1 \
U_BOOT_BOCHS_X=1024 \
U_BOOT_BOCHS_Y=768 \
U_BOOT_REPRODUCIBLE=1 \
	bash "$ROOT/scripts/build-u-boot-firmware.sh"

echo
echo "Canvas EFI Shell ROM ready: $FW_DIR/$ROM_NAME"
