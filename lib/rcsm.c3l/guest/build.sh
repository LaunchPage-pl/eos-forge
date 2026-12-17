#!/usr/bin/env bash
# Assemble the BIOS -> RCSM64 (long mode) -> UEFI-style OS guest into a real
# 1.44 MiB floppy. Sources live in lib/rcsm.c3l/guest/; the artifact goes to
# build/, like the C3/WASM core. Nothing is written back into lib/.
set -euo pipefail

DIR="$(cd "$(dirname "$0")" && pwd)"
ROOT="$(cd "$DIR/../../.." && pwd)"
OUT="$ROOT/build/rcsm.flp"
TMP="$(mktemp -d /tmp/opencode/eos-forge-rcsm.XXXXXX)"
trap 'rm -rf "$TMP"' EXIT

if ! command -v nasm >/dev/null 2>&1; then
	echo "error: nasm not found (install NASM to build the RCSM64 guest)" >&2
	exit 1
fi

nasm -I "$DIR" -f bin "$DIR/boot.asm" -o "$TMP/boot.bin"
nasm -I "$DIR" -f bin "$DIR/shim.asm" -o "$TMP/shim.bin"
nasm -I "$DIR" -f bin "$DIR/os.asm" -o "$TMP/os.bin"

BOOT_SIZE="$(wc -c < "$TMP/boot.bin")"
SHIM_SIZE="$(wc -c < "$TMP/shim.bin")"
OS_SIZE="$(wc -c < "$TMP/os.bin")"
[[ "$BOOT_SIZE" == 512 ]] || { echo "error: RCSM boot sector is $BOOT_SIZE bytes" >&2; exit 1; }
(( SHIM_SIZE <= 8192 )) || { echo "error: RCSM64 shim exceeds 16 sectors" >&2; exit 1; }
(( OS_SIZE <= 2048 )) || { echo "error: RCSM64 OS payload exceeds 4 sectors" >&2; exit 1; }

mkdir -p "$ROOT/build"
# Sector 1 = boot, sectors 2..17 = shim, sectors 19..22 = 64-bit payload.
dd if=/dev/zero of="$OUT" bs=512 count=2880 status=none
dd if="$TMP/boot.bin" of="$OUT" bs=512 seek=0 count=1 conv=notrunc status=none
dd if="$TMP/shim.bin" of="$OUT" bs=512 seek=1 conv=notrunc status=none
dd if="$TMP/os.bin" of="$OUT" bs=512 seek=18 conv=notrunc status=none

echo "assembled $DIR/{boot,shim,os}.asm -> $OUT"
