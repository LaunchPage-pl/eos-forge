# Forge SDK example

This folder contains the single supported public-SDK demo page.

| File | How it loads | What it shows |
| --- | --- | --- |
| `index.html` | `import Forge from '/forge.js'` (ES module) | `Forge.create()`, lifecycle controls, a real canvas framebuffer, and a serial-output log for diagnostics |

`index.html` loads the public system definition `/systems/efi-shell-canvas-vga.json`.
It does **not** import `src/*` or the dev host API, so the same flow works from
the `dist/` output.

The demo boots a Das U-Boot QFW firmware with a Bochs VBE 1024x768x32 framebuffer
(built by `scripts/build-uboot-qfw-vga-firmware.sh`) and renders the guest
framebuffer into `<canvas id="screen">`. The log below the canvas mirrors serial
output for diagnostics only. Das U-Boot is the default UEFI backend for EFI
Shell; OVMF pflash is an alternative compatibility path.

**Verification status:** the QFW *serial* path is confirmed to reach a real
`Shell>` prompt (see `systems/efi-shell-uboot-qfw-probe.json` and
`docs/FIRMWARE.md`). For this canvas/VBE variant, keyboard input from
`#screen` through SDL2 to the guest PS/2 driver is **not yet verified** — the
page states the intended input path, but no full end-to-end test has confirmed
it. Do not treat typing at the prompt as a proven capability; see
`docs/INSPECTOR.md` for the diagnostics used to investigate it.

## Running locally

```bash
npm run qemu-assets   # one time: QEMU WASM + guest (Docker + network)
npm run build:dist
npm run serve:dist    # http://127.0.0.1:8080, with COOP/COEP + WASM MIME headers
```

Then open `http://127.0.0.1:8080/examples/forge/`. For the headless development
example with a plain serial console, see `examples/basic/index.html`.
