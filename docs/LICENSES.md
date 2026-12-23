# Licenses and third-party notices

## Canonical notice

The complete, canonical notice for every Forge / EOS Forge distribution is
[`THIRD-PARTY.md`](../THIRD-PARTY.md). It is copied verbatim into
`dist/THIRD-PARTY.md` and must accompany any published binary distribution.
The older root `THIRD_PARTY_LICENSES.md` is now only a compatibility pointer.

## Summary

- **Forge SDK and EOS Forge core:** GNU GPL-3.0 (root [`LICENSE`](../LICENSE),
  copied to `dist/LICENSE.txt`).
- **QEMU / ktock/qemu-wasm:** GPLv2 with per-file exceptions and bundled
  components under other licenses. It is a *separate component* and is **not**
  relicensed under GPLv3. GPLv2-only code and GPLv3 are not compatible for a
  single derivative work; the identified conflict and the separation boundary
  are documented in [`THIRD-PARTY.md`](../THIRD-PARTY.md).
- **Pinned QEMU build commit:** `0ef7b4e2814b231705d8371dd7997f5b72e70baf`
  (`scripts/fetch-qemu-assets.sh`). Anyone distributing the QEMU WASM binaries
  must also provide the corresponding source and build instructions (GPLv2 §3).
- **Emscripten glue:** MIT License (upstream headers are kept in `eos.js`,
  `qemu.js`, `qemu.worker.js`).
- **Firmware (`pc-bios/`):** SeaBIOS/VGABIOS and ROMs keep their own upstream
  licenses; they are not GPLv3 relicensed.
- **U-Boot firmware:** `vendor/qemu_wasm/firmware/u-boot-x86_64.rom` and the QFW
  / QFW-VBE variants (`u-boot-x86_64-qfwprobe.rom`,
  `u-boot-x86_64-qfwvga.rom`) are Das U-Boot `v2024.10` under **GPL-2.0+**, built
  by the `scripts/build-u-boot-*.sh` scripts. Source/commit/hash are recorded in
  the adjacent `*.meta.json` files. These are separate firmware components,
  not relicensed under GPLv3; see [`FIRMWARE.md`](FIRMWARE.md).
- **Forge Inspector native probe** (`scripts/qemu-inspector/*`) is part of the
  Forge SDK sources (GPL-3.0), compiled into QEMU only for a probe-enabled
  build. `vendor/qemu_wasm/inspector-provenance.json` records the QEMU commit,
  defines, byte sizes and hashes; see
  [`native-probe-abi.md`](native-probe-abi.md).
- **UEFI Shell asset:** `shellx64.efi` (default) or `shellia32.efi`
  (`EFI_SHELL_ARCH=ia32`), both from pbatard/UEFI-Shell `26H2` with pinned
  SHA256 values, are embedded in the test FAT images by
  `scripts/build-efi-shell-image.sh` and keep their upstream EDK2/UEFI Shell
  license notices.
- **Generated guest assets (`bzImage`, `rootfs.bin`):** produced by the upstream
  `examples/x86_64/image` recipe via `npm run qemu-assets`; Linux and BusyBox
  are GPL components and their sources must be obtained through that recipe.
- **Forge does not distribute** Windows installation media, FreeBSD images or
  any third-party ISO/IMG download URL. The matching `systems/*.json` files
  are unbootable templates (`name` ends with `-template`, no boot source; copy
  one, add your own media and remove the suffix to make it bootable).
- **Build-time tools** (C3C, Emscripten, Docker, NASM, Python) are not
  redistributed in `dist/` and keep their own licenses.

The tiny test floppy in `tests/fixtures/boot.flp` is assembled from
`tests/fixtures/boot.asm` (NASM) and contains only a real-mode boot sector
written for this project; it contains no third-party code.
