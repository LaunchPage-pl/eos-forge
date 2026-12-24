#!/usr/bin/env bash
# Build all firmware artifacts shipped by the Forge distribution.
#
# Order matters:
#   1. stock U-Boot ROM (u-boot-x86_64.rom)
#   2. UEFI Shell (shellx64.efi) + FAT disk images
#   3. QFW probe ROM + fake bzImage carrying the Shell payload
#   4. QFW Linux zboot ROM (when guest bzImage is staged by qemu-assets)
#
# The scripts verify pinned hashes and skip already-built inputs. The root
# guest/QEMU WASM assets are built separately by scripts/fetch-qemu-assets.sh.
#
# Outputs (vendor/qemu_wasm/firmware/):
#   u-boot-x86_64.rom / .meta.json
#   shellx64.efi
#   efi-shell-disk.img / .meta.json
#   efi-superfloppy.img / .meta.json
#   u-boot-x86_64-qfwprobe.rom / .meta.json
#   shellx64-bzimage.bin / .meta.json
#   u-boot-x86_64-qfwlinux.rom / .meta.json
#
# Usage:
#   npm run firmware
#   bash scripts/build-firmware.sh
#
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT"

echo "== 1/4 stock U-Boot ROM =="
# The stock ROM must be built with the boot command embedded in the pinned
# upstream artifact (scripts/build-uboot-qfw-firmware.sh and the tests verify
# its SHA256). The legacy build recorded a timestamp string in the image, so
# pin SOURCE_DATE_EPOCH to that build time to make the output bit-identical.
U_BOOT_REPRODUCIBLE="${U_BOOT_REPRODUCIBLE:-1}" \
U_BOOT_SOURCE_DATE_EPOCH="${U_BOOT_SOURCE_DATE_EPOCH:-1797714433}" \
U_BOOT_BOOTCMD="${U_BOOT_BOOTCMD:-setenv stdout serial,vidconsole; setenv stderr serial,vidconsole; virtio scan; load virtio 0:0 0x1000000 EFI/BOOT/BOOTX64.EFI && bootefi 0x1000000}" \
	bash scripts/build-u-boot-firmware.sh

echo "== 2/4 EFI Shell and FAT images =="
bash scripts/build-efi-shell-image.sh

echo "== 3/4 QFW EFI Shell probe ROM and bzImage payload =="
bash scripts/build-uboot-qfw-firmware.sh

echo "== 4/4 QFW Linux zboot ROM =="
if [[ -f "$ROOT/vendor/qemu_wasm/guest/bzImage" ]]; then
	bash scripts/build-uboot-qfw-linux-firmware.sh
else
	echo "Skipping qfwlinux ROM: vendor/qemu_wasm/guest/bzImage is missing (run npm run qemu-assets first)."
fi

echo
echo "Firmware artifacts ready in vendor/qemu_wasm/firmware/"
