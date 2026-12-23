# Forge SDK example (vNext)

This folder contains the single supported public-SDK demo page.

| File | How it loads | What it shows |
| --- | --- | --- |
| `index.html` | `import Forge from '/forge.js'` (ES module, loads `vnext.js` worker manager) | `Forge.create({ manifest })`, default `runtime: "vnext"`, Web Worker + OffscreenCanvas, lifecycle controls, `vm.serial.send()`, catch-all `vm.on("", cb)` |

`index.html` loads the public vnext manifest `/systems/linux.json`
(`schema: "forge-manifest/v1"`, no `engine` field) and shows the reference Linux
guest on the canvas. It does **not** use `system`, `template`, `qemuModule`,
`engineFactory`, or internal `src/*`/host APIs, so the same flow works from the
`dist/` output.

QA hooks on the URL:

- `?headless=1` — do not mount the canvas; `vm.start()` emits a `"no display found"` warning and continues.
- `?badruntime=1` — pass `runtime: "legacy"`; `Forge.create` rejects with a clear unsupported-runtime error.
- `?autostart=1` — click Start automatically.

**Verification status:** `/forge.js` imports `vnext.js`, which manages the Web
Worker and transfers the canvas to it via `OffscreenCanvas`. `vnext.worker.js`
keeps a neutral stub on the canvas until the guest initializes its display
(`display.guest-ready` stops the stub). Real QEMU/WASM execution inside the
vnext worker and full SDL/PS/2 keyboard input to the guest are **not yet wired
or verified**. `vm.serial.send()` is the serial/PTY channel, not keyboard input.
Do not treat typing at the prompt as a proven capability; see
`docs/INSPECTOR.md`.

## Running locally

```bash
npm run qemu-assets   # one time: QEMU WASM + guest (Docker + network)
npm run build:dist
npm run serve:dist    # http://127.0.0.1:8080, with COOP/COEP + WASM MIME headers
```

Then open `http://127.0.0.1:8080/examples/forge/`.
