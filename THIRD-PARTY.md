# Third-party components and licensing

This file accompanies the static Forge distribution (`dist/`) and the source
repository. The Forge SDK and EOS Forge core are licensed under **GNU GPL-3.0**
(see [`LICENSE`](LICENSE)). Third-party components keep their own licenses.

## 1. QEMU WebAssembly (separate component)

- Project: [QEMU](https://www.qemu.org/) — <https://github.com/qemu/qemu>
- WASM build/patches: [ktock/qemu-wasm](https://github.com/ktock/qemu-wasm)
- Pinned build commit: `0ef7b4e2814b231705d8371dd7997f5b72e70baf`
  (configured in `scripts/fetch-qemu-assets.sh`; override with
  `QEMU_WASM_COMMIT` for local experiments).
- Distributed files: `machine/qemu.wasm`, `machine/qemu.js`,
  `machine/qemu.worker.js` and the ROMs in `machine/pc-bios/`.
- License: **GNU GPLv2** for QEMU itself, with per-file exceptions and bundled
  components under other licenses (LGPL, BSD, MIT, SoftFloat license, etc.).
  The exact notices are in the upstream QEMU source tree. QEMU is **not**
  relicensed under GPL-3.0 by this project.

### Source code availability

QEMU binaries are generated, not committed to the source repository. Anyone
receiving a Forge distribution that contains QEMU WASM binaries must also
receive the corresponding source, as required by GPLv2 section 3:

1. Clone the pinned patch/build repository:
   ```bash
   git clone https://github.com/ktock/qemu-wasm.git
   cd qemu-wasm && git checkout 0ef7b4e2814b231705d8371dd7997f5b72e70baf
   ```
2. The repository records the upstream QEMU revision used by its build; fetch
   that QEMU source from <https://github.com/qemu/qemu> as well.
3. Reproduce the binaries with `scripts/fetch-qemu-assets.sh` (Docker +
   network). The script documents the exact configure flags and Docker image
   used for the x86_64 Emscripten build. It also applies small patches to
   `ui/sdl2.c` (software renderer and nonzero SDL window sizes), `ui/console.c`
   (export an RGBA framebuffer that the SDK blits from JavaScript on animation
   frames) and Emscripten's `library_html5.js` (resolve SDL2's `#canvas`
   target to `Module.canvas`) for the canvas backend; the complete patched
   sources are generated in that script.
4. Upstream copyright and license notices must be preserved in the
   distribution. Do not strip headers from `qemu.js`, `qemu.worker.js` or
   firmware ROMs.

If you publish the binaries, include the source or a GPLv2-compliant written
offer for at least three years. Private use does not remove these obligations
once the software is made available to external users.

### Identified license conflict

EOS Forge is GPL-3.0; QEMU is GPLv2 (or later for some files, but the WASM
build must be treated as GPLv2-only where per-file exceptions say so). GPLv2 and
GPLv3 are **not compatible** for forming a single combined derivative work, and
this project does not claim otherwise. Forge keeps QEMU as an independently
distributed component:

- `js/qemu-backend.js` is a thin vtable adapter; it contains no QEMU code.
- `js/qemu-wasm-module.js` supplies host-side glue and configuration only.
- QEMU's own source, binaries and notices remain under their upstream license.
- The public Forge SDK API is independent of QEMU internals.

If a downstream distributor wants to link the components into one work, it
must resolve the license conflict separately (for example by using a QEMU
build whose code is available under a GPLv3-compatible license). Do not simply
relabel QEMU artifacts as GPLv3.

## 2. Emscripten and xterm-pty (build/runtime glue)

- [Emscripten](https://emscripten.org/) — MIT License. Used to compile the
  EOS Forge core and QEMU to WebAssembly. Generated glue files
  (`machine/eos.js`, `machine/qemu.js`, `machine/qemu.worker.js`) retain their
  upstream Emscripten copyright headers.
- [xterm-pty](https://github.com/mame/xterm-pty) — MIT License. The upstream
  QEMU WASM build uses its Emscripten PTY library. Forge supplies a minimal
  host-side PTY shim; no xterm-pty code is copied into this repository.
- [SDL2](https://www.libsdl.org/) — zlib License. Emscripten's SDL2 port is
  linked into the QEMU WASM build when `QEMU_WASM_SDL=1` (the default) to
  provide the real `<canvas>` framebuffer and guest input. It is compiled from
  the port fetched by Emscripten, not copied into this repository; upstream
  copyright and license notices remain in that source.

## 3. Firmware and generated guest assets

- `machine/pc-bios/bios-256k.bin`, `vgabios-stdvga.bin`, `kvmvapic.bin`,
  `linuxboot_dma.bin`, `efi-e1000.rom` come from the pinned `ktock/qemu-wasm`
  `pc-bios` directory. SeaBIOS/VGABIOS and ROMs keep their upstream licenses
  (for example LGPLv3 for SeaBIOS/VGABIOS); they are not GPLv3 relicensed.
- **Das U-Boot** (`vendor/qemu_wasm/firmware/u-boot-x86_64.rom`, optionally
  copied to `machine/firmware/` in a distribution): [U-Boot](https://www.denx.de/wiki/U-Boot),
  **GPL-2.0+** (see upstream `Licenses/`). The ROM is built from source by
  `scripts/build-u-boot-firmware.sh` from the pinned tag `v2024.10`
  (commit recorded in `u-boot-x86_64.meta.json`). It is a separately
  distributed firmware component and is **not** relicensed under GPL-3.0.
  Anyone distributing the binary must provide the corresponding source or a
  GPLv2-compliant written offer, as required by GPLv2 section 3. The build
  recipe (repository, ref, commit, config and SHA256) is recorded in
  `docs/FIRMWARE.md` and the adjacent `*.meta.json`.
- **UEFI Shell** (`shellx64.efi` by default; `shellia32.efi` with
  `EFI_SHELL_ARCH=ia32`, embedded in `efi-shell-disk.img` and
  `efi-superfloppy.img`): [pbatard/UEFI-Shell](https://github.com/pbatard/UEFI-Shell),
  release `26H2`. x64 SHA256
  `4922d9885ac92d8ab58e5da4eb8ad6cbfbe651ea9cdc03a1ba67355e5ede83b1`;
  IA32 SHA256
  `b19f3b8425e4b2f6f935d7fd659f552da93137a2d0def8f0c866eb15be84c968`.
  `scripts/build-efi-shell-image.sh` pins the exact download and verifies the
  hash. The binary keeps its upstream EDK2 / UEFI Shell license notices and is
  a separately distributed firmware asset (not GPLv3 relicensed).
- `machine/guest/bzImage` and `machine/guest/rootfs.bin` are generated by the
  upstream `examples/x86_64/image` build recipe via
  `scripts/fetch-qemu-assets.sh`. They contain a Linux kernel and BusyBox,
  which are GPL-licensed components; obtain their sources through the upstream
  build recipe when distributing these images.
- Forge does **not** distribute Windows installation media, FreeBSD images,
  or any third-party ISO/IMG download URL. The corresponding files under
  `systems/` are unbootable templates: their `name` ends with `-template` and
  they declare no boot source (copy one, add your own media and remove the
  suffix to create a bootable manifest). `"template": true` is not used in
  `forge-manifest/v1`.

## 4. Build-time tools (not redistributed)

C3C, Emscripten (`emcc`), Docker, NASM and Python are build/development tools.
They are not part of the static distribution. Their licenses remain with their
respective projects.
