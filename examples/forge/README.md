# Forge SDK examples

Two static pages that use the **public Forge SDK** instead of the internal host
API:

| Page | Loader | Shows |
| --- | --- | --- |
| `index.html` | `import Forge from '/forge.js'` (ES module) | `Forge.create`, lifecycle controls, events, real canvas framebuffer via `display.mount`, filesystem capability limits |
| `classic.html` | `<script src="/forge.global.js">` → `window.Forge` | The same SDK from a classic script without `type="module"` |

Both use the canonical absolute paths `/forge.js`, `/forge.global.js` and
`/systems/linux.json`, so they work from any page served at the site root.

A third page, `uboot-qfw-probe.html`, is a serial-only diagnostic for the QFW
EFI Shell path (`systems/efi-shell-uboot-qfw-probe.json`, no canvas). It exposes
`window.__snap()` and `window.__send(text, delayMs)` for paced serial input.

`efi-shell-canvas-vga.html` is the canvas variant: it loads
`systems/efi-shell-canvas-vga.json`, mounts `<canvas id="screen">`, and boots
the Bochs VBE 1024x768x32 U-Boot QFW ROM produced by
`scripts/build-uboot-qfw-vga-firmware.sh`. Click the canvas and type at the
`Shell>` prompt; SDL2 delivers keyboard events from `#screen` to the guest, so
no serial-input helper is involved. The serial log below the canvas is
diagnostic only.

## Run locally

```bash
npm run build:dist   # builds dist/ including these examples
npm run serve:dist   # serves dist/ with COOP/COEP + WASM MIME type
# open http://127.0.0.1:8080/examples/forge/
```

`npm run qemu-assets` must have produced `vendor/qemu_wasm/` at least once;
otherwise `linux.json` is staged as a template and no guest can boot.

## Use from an external website

Publish `dist/` as `https://forge.launchpage.pl/`, then embed Forge on any
other HTTPS origin:

```html
<script type="module">
  import Forge from "https://forge.launchpage.pl/forge.js";
  const vm = await Forge.create({
    system: "https://forge.launchpage.pl/systems/linux.json"
  });
  // Mount a <canvas> before start() for the real VGA framebuffer.
  vm.display.mount(document.querySelector("#screen"));
  await vm.start();
</script>
```

For classic scripts use `https://forge.launchpage.pl/forge.global.js`. The
embedding page must send `Cross-Origin-Opener-Policy: same-origin` and
`Cross-Origin-Embedder-Policy: require-corp` for QEMU's pthread/`SharedArrayBuffer`
build, and the static host must send CORS/CORP headers (see `dist/_headers`).
