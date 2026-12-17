#!/usr/bin/env bash
# Assemble every NASM guest fixture used by the examples and the host tests.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT"

echo "== NASM boot fixture =="
bash tests/fixtures/build-boot-floppy.sh

echo "== NASM RCSM64 guest (BIOS -> long mode -> EFI-style services) =="
bash lib/rcsm.c3l/guest/build.sh
