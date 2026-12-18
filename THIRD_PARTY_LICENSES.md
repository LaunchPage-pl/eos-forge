# Third-Party Licenses — EOS Forge

This document covers third-party artifacts used by EOS Forge, including the new
QEMU WASM backend. The repository's own license is in the root `LICENSE` file.

## QEMU (x86_64 WASM backend)

EOS Forge integrates [QEMU](https://www.qemu.org/) compiled to WebAssembly via
[ktock/qemu-wasm](https://github.com/ktock/qemu-wasm) as a separate backend
(`vendor/qemu_wasm/`). QEMU artifacts are **not committed** to this repository;
they are produced by `scripts/fetch-qemu-assets.sh` or built locally with
Emscripten.

### Upstream QEMU
- Project: https://github.com/qemu/qemu
- License: GNU General Public License v2 (GPLv2), with individual components
  potentially under other licenses (LGPL, BSD, MIT, etc.)
- Source: `scripts/fetch-qemu-assets.sh` clones
  `https://github.com/ktock/qemu-wasm` at a pinned commit.
- Corresponding source is available from the upstream repositories listed above.
- When distributing EOS Forge with QEMU WASM binaries, you must also provide
  the QEMU source code and build instructions as required by GPLv2.

### ktock/qemu-wasm patches
- Repository: https://github.com/ktock/qemu-wasm
- These are patches to upstream QEMU to enable Emscripten/WASM builds.
- License: GPLv2 (same as upstream QEMU) plus any per-file exceptions.

### Emscripten toolchain (build-time only)
- Project: https://emscripten.org/
- License: MIT License
- Used to compile QEMU to WebAssembly; not redistributed in this repository.

## v86_64 (existing backend, unchanged)

EOS Forge continues to reuse [`portlandhodl/v86_64`](https://github.com/portlandhodl/v86_64)
at commit `c394574477b57eadfc859f593b4aecb08fa37cb6`.

- Main license: Simplified BSD License — `vendor/v86_64/LICENSE`.
- Floppy controller portions derived from QEMU: MIT License —
  `vendor/v86_64/LICENSE.MIT`.
- Provenance and hashes: `vendor/v86_64/NOTICE`.

## Build-time tooling

- `esbuild` 0.28.2 (MIT License) — used to bundle v86_64 JS. Build tool only.
- Emscripten `emcc` 6.0.12 (MIT License) — used to build QEMU WASM. Build tool
  only; not redistributed.

## Guest images

Guest operating systems and installation media are **not** included. The
`examples/*/config.json` configs refer to user-supplied files under `images/`.

## Distribution obligations

If you distribute EOS Forge binaries that include QEMU WASM (`.wasm`, `.js`,
`.data` artifacts), you must:

1. Preserve all upstream copyright notices.
2. Include this `THIRD_PARTY_LICENSES.md` file.
3. Provide the corresponding QEMU source code (or a written offer to provide it
   for at least three years) as required by GPLv2 section 3.
4. Provide build instructions for reproducing the QEMU WASM binaries
   (`scripts/fetch-qemu-assets.sh` documents the process).
5. Keep EOS Forge's own code architecturally separate from QEMU; the QEMU
   backend adapter lives in `js/qemu-backend.js` and contains no emulator logic.

Private/self-hosted use does not eliminate GPL distribution obligations if the
software is made available to external users.
