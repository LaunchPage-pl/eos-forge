# Licenses and third-party notices

## EOS Forge

The repository's own license is in the root `LICENSE` file. This document
covers only third-party artifacts that are vendored or downloaded by scripts.

## v86_64 (x86_64 backend)

EOS Forge reuses [`portlandhodl/v86_64`](https://github.com/portlandhodl/v86_64)
at commit `c394574477b57eadfc859f593b4aecb08fa37cb6`.

- Main license: Simplified BSD License — `vendor/v86_64/LICENSE`.
- Floppy controller portions derived from QEMU: MIT License —
  `vendor/v86_64/LICENSE.MIT`.
- Provenance and hashes of the vendored WASM/BIOS/JS artifacts:
  `vendor/v86_64/NOTICE`.
- The WASM image also contains Berkeley SoftFloat and zstd decompression code;
  their upstream notices are described in the v86_64 README "License" section.

No QEMU binary, QEMU source tree or QEMU-derived frontend is added by EOS
Forge. The MIT license file is retained because v86_64 itself includes QEMU-
derived floppy code.

## Build-time tooling

`scripts/fetch-v86-assets.sh` uses `esbuild` 0.28.2 (MIT License) only to bundle
the pinned v86_64 JavaScript source into `vendor/v86_64/libv86.mjs`. esbuild is
a build tool and is not redistributed in this repository.

## Guest images

Guest operating systems and installation media are **not** included. The
`examples/*/config.json` configs refer to user-supplied ISO files under
`images/`.
The tiny test floppy in `tests/fixtures/boot.flp` is assembled from
`tests/fixtures/boot.asm` (NASM) and contains only a real-mode boot sector
written for this project; it contains no third-party code. The RCSM64 demo
floppy `build/rcsm.flp` is assembled from `lib/rcsm.c3l/guest/*.asm` and
`efi64.inc` (NASM). It contains the project's BIOS boot sector, long-mode shim,
spoofed EFI 2.x tables and 64-bit payload; no third-party boot image is bundled.
The GUID constants in the C3 model originate from TianoCore EDK II headers
(BSD-2-Clause-Patent), but only 128-bit values were copied, not EDK II code.
