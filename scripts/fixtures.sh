#!/usr/bin/env bash
# Assemble NASM guest fixtures used by the examples.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT"

echo "== NASM boot fixture =="
bash tests/fixtures/build-boot-floppy.sh
