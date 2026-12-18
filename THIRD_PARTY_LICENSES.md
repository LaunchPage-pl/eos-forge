# Third-party licenses (compatibility notice)

The canonical, complete third-party notice for Forge / EOS Forge is
[`THIRD-PARTY.md`](THIRD-PARTY.md). It covers:

- QEMU / QEMU WASM (GPLv2, separate component, not relicensed as GPLv3);
- the identified GPLv2/GPLv3 compatibility conflict and how Forge keeps the
  components separate;
- QEMU source availability and the exact pinned upstream commit;
- firmware/SeaBIOS and generated guest asset licenses;
- Emscripten and other build-time tools.

This file is kept only as a compatibility pointer for existing links. New
documentation and deployments should use `THIRD-PARTY.md`. The static
distribution copies the canonical notice to `dist/THIRD-PARTY.md`.
