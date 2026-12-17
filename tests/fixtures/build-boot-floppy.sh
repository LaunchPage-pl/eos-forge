#!/usr/bin/env bash
# Assemble boot.asm into a real 1.44 MiB floppy image used by the host tests
# and the browser example.
set -euo pipefail

DIR="$(cd "$(dirname "$0")" && pwd)"
OUT="$DIR/boot.flp"
BIN="$(mktemp /tmp/opencode/eos-forge-boot.XXXXXX.bin)"
trap 'rm -f "$BIN"' EXIT

if ! command -v nasm >/dev/null 2>&1; then
	echo "error: nasm not found (install NASM to build the boot fixture)" >&2
	exit 1
fi

nasm -f bin "$DIR/boot.asm" -o "$BIN"
SIZE="$(wc -c < "$BIN")"
if [[ "$SIZE" != 512 ]]; then
	echo "error: boot sector is $SIZE bytes, expected 512" >&2
	exit 1
fi

# 1440 KiB = 2880 sectors of 512 bytes. Write the boot sector first, then
# leave the rest of the floppy zero-filled.
dd if=/dev/zero of="$OUT" bs=512 count=2880 status=none
dd if="$BIN" of="$OUT" bs=512 count=1 conv=notrunc status=none

echo "assembled $DIR/boot.asm -> $OUT"
