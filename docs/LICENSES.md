# Licenses and third-party notices

## EOS Forge

The repository's own license is in the root `LICENSE` file. This document
covers only third-party artifacts that are vendored or downloaded by scripts.

## QEMU WASM (x86_64 backend)

EOS Forge uses [`ktock/qemu-wasm`](https://github.com/ktock/qemu-wasm)
compiled to WebAssembly for x86_64 guest virtualization. QEMU is licensed
under the GNU General Public License version 2 (GPLv2).

QEMU artifacts (`qemu-system-x86_64.wasm`, `.js`, `.worker.js`, `.data` and
pc-bios firmware) are **not committed** to this repository. They are produced
by `scripts/fetch-qemu-assets.sh` (requires Docker + network) or built locally
with Emscripten.

- Main license: GNU GPLv2 — see upstream `ktock/qemu-wasm`.
- QEMU includes Berkeley SoftFloat, zstd and other third-party components;
  their notices are in the upstream QEMU source.

No QEMU binary or source tree is added by EOS Forge itself.

## Build-time tooling

`scripts/fetch-qemu-assets.sh` uses `esbuild` 0.28.2 (MIT License) only as a
build tool; esbuild is not redistributed in this repository.

## Guest images

Guest operating systems and installation media are **not** included. The
`examples/*/config.json` configs refer to user-supplied ISO files under
`images/`.

The tiny test floppy in `tests/fixtures/boot.flp` is assembled from
`tests/fixtures/boot.asm` (NASM) and contains only a real-mode boot sector
written for this project; it contains no third-party code.
