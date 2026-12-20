#!/usr/bin/env bash
# Build the U-Boot QFW EFI Shell artifacts for EOS Forge.
#
# The storage-free boot path uses QEMU fw_cfg instead of a disk: a fake Linux
# bzImage carries shellx64.efi after its 1024-byte setup header, QEMU exposes
# the payload as FW_CFG_KERNEL_DATA, and U-Boot copies it to RAM with `qfw load`
# before starting it with `bootefi`.
#
# Inputs (produced by scripts/build-u-boot-firmware.sh and
# scripts/build-efi-shell-image.sh):
#   vendor/qemu_wasm/firmware/u-boot-x86_64.rom
#   vendor/qemu_wasm/firmware/shellx64.efi
#
# Outputs:
#   vendor/qemu_wasm/firmware/u-boot-x86_64-qfwprobe.rom
#   vendor/qemu_wasm/firmware/u-boot-x86_64-qfwprobe.meta.json
#   vendor/qemu_wasm/firmware/shellx64-bzimage.bin
#   vendor/qemu_wasm/firmware/shellx64-bzimage.meta.json
#
# The generated files are deterministic for the pinned inputs. Both inputs are
# verified by SHA256 before patching, so a different build fails loudly instead
# of silently producing an untested ROM.
#
# Usage:
#   bash scripts/build-uboot-qfw-firmware.sh
#
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT"

if ! command -v python3 >/dev/null 2>&1; then
	echo "error: python3 is required to build the QFW firmware artifacts" >&2
	exit 1
fi

FW_DIR="$ROOT/vendor/qemu_wasm/firmware"
BASE_ROM="${BASE_ROM:-$FW_DIR/u-boot-x86_64.rom}"
SHELL_EFI="${SHELL_EFI:-$FW_DIR/shellx64.efi}"
OUT_ROM="${OUT_ROM:-$FW_DIR/u-boot-x86_64-qfwprobe.rom}"
OUT_KERNEL="${OUT_KERNEL:-$FW_DIR/shellx64-bzimage.bin}"

for input in "$BASE_ROM" "$SHELL_EFI"; do
	if [[ ! -f "$input" ]]; then
		echo "error: missing input $input" >&2
		echo "Run scripts/build-u-boot-firmware.sh and scripts/build-efi-shell-image.sh first." >&2
		exit 1
	fi
done

mkdir -p "$FW_DIR"

python3 - "$BASE_ROM" "$SHELL_EFI" "$OUT_ROM" "$OUT_KERNEL" <<'PY'
import hashlib
import json
import pathlib
import sys

base_rom_path, shell_path, out_rom_path, out_kernel_path = map(pathlib.Path, sys.argv[1:5])

BASE_ROM_SHA256 = "1f63ce8fd2dab5ef4aa9b92b6ddb4638724a0ece190c53576bf2082a2e693afe"
SHELL_SHA256 = "4922d9885ac92d8ab58e5da4eb8ad6cbfbe651ea9cdc03a1ba67355e5ede83b1"

OLD_CMD = (
    b"setenv stdout serial,vidconsole; setenv stderr serial,vidconsole; "
    b"virtio scan; load virtio 0:0 0x1000000 EFI/BOOT/BOOTX64.EFI && bootefi 0x1000000"
)
NEW_CMD = (
    b"setenv stdout serial; setenv stderr serial; setenv bootargs; echo QFW_BOOT; "
    b"qfw cpus; qfw load 0x1000000 0x2000000; bootefi 0x1000400:11c000"
)
CONSOLE_KEYS = (
    (b"stdout=serial,vidconsole", b"stdout=serial"),
    (b"stderr=serial,vidconsole", b"stderr=serial"),
)
SETUP_SIZE = 1024


def sha256(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def write_json(path: pathlib.Path, data: dict) -> None:
    path.write_text(json.dumps(data, indent=2) + "\n", encoding="utf-8", newline="\n")


def patch_in_place(buf: bytearray, text: str, needle: bytes, replacement: bytes) -> int:
    if len(replacement) > len(needle):
        raise SystemExit(
            f"replacement is {len(replacement)} bytes, longer than {len(needle)}-byte slot"
        )
    needle_text = needle.decode("latin-1")
    count = 0
    start = 0
    while True:
        index = text.find(needle_text, start)
        if index < 0:
            return count
        buf[index:index + len(needle)] = replacement + b"\x00" * (len(needle) - len(replacement))
        count += 1
        start = index + len(needle)


base_rom = base_rom_path.read_bytes()
if sha256(base_rom) != BASE_ROM_SHA256:
    raise SystemExit(
        f"unexpected base ROM SHA256 {sha256(base_rom)}; expected {BASE_ROM_SHA256}. "
        "Rebuild the stock U-Boot ROM with scripts/build-u-boot-firmware.sh first."
    )

shell = shell_path.read_bytes()
if sha256(shell) != SHELL_SHA256:
    raise SystemExit(
        f"unexpected shellx64.efi SHA256 {sha256(shell)}; expected {SHELL_SHA256}."
    )

rom = bytearray(base_rom)
rom_text = rom.decode("latin-1")
command_patches = patch_in_place(rom, rom_text, OLD_CMD, NEW_CMD)
if command_patches == 0:
    raise SystemExit("boot command not found in the base ROM")
for old_value, new_value in CONSOLE_KEYS:
    patch_in_place(rom, rom_text, old_value, new_value)

rom_bytes = bytes(rom)
out_rom_path.write_bytes(rom_bytes)
rom_sha = sha256(rom_bytes)
write_json(out_rom_path.with_name(out_rom_path.stem + ".meta.json"), {
    "artifact": out_rom_path.name,
    "base_artifact": base_rom_path.name,
    "base_sha256": BASE_ROM_SHA256,
    "source_ref": "v2024.10",
    "source_commit": "f919c3a889f0ec7d63a48b5d0ed064386b0980bd",
    "size_bytes": len(rom_bytes),
    "sha256": rom_sha,
    "boot_command": NEW_CMD.decode("ascii"),
    "command_patches": command_patches,
    "console": "serial only (stdout=serial, stderr=serial)",
    "notes": (
        "Stock U-Boot v2024.10 qemu-x86_64 ROM with only CONFIG_BOOTCOMMAND and the "
        "default console variables patched. The boot command clears bootargs, loads the "
        "EFI Shell from QEMU fw_cfg and starts it from RAM; no block device is used."
    ),
    "license": "GPL-2.0+ (U-Boot; see upstream Licenses/)",
})

kernel = bytearray(SETUP_SIZE + len(shell))
kernel[0x202:0x206] = b"HdrS"
kernel[0x1F1] = 1                      # setup_sects: (1 + 1) * 512 = 1024 bytes
kernel[0x206:0x208] = b"\x00\x02"       # boot protocol 2.00
kernel[0x211] = 0x01                    # LOADED_HIGH
kernel[0x1FE:0x200] = b"\x55\xaa"       # boot signature
kernel[SETUP_SIZE:] = shell
kernel_bytes = bytes(kernel)
out_kernel_path.write_bytes(kernel_bytes)
kernel_sha = sha256(kernel_bytes)
write_json(out_kernel_path.with_name(out_kernel_path.stem + ".meta.json"), {
    "artifact": out_kernel_path.name,
    "format": "fake Linux x86 bzImage (1024-byte setup area + EFI application payload)",
    "payload": shell_path.name,
    "payload_sha256": SHELL_SHA256,
    "setup_bytes": SETUP_SIZE,
    "size_bytes": len(kernel_bytes),
    "sha256": kernel_sha,
    "notes": (
        "QEMU exposes the bytes after the setup area as FW_CFG_KERNEL_DATA. U-Boot "
        "qfw load copies them to 0x1000400 and bootefi starts the real EFI Shell."
    ),
    "license": "Payload is pbatard/UEFI-Shell 26H2 (see upstream license notice)",
})

print(f"ROM:    {out_rom_path} ({len(rom_bytes)} bytes) sha256={rom_sha}")
print(f"Kernel: {out_kernel_path} ({len(kernel_bytes)} bytes) sha256={kernel_sha}")
PY
