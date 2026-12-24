# Deploying Forge as a static site

Forge is a static distribution. The server only serves bytes; every VM runs in
the visitor's browser. No backend, database, session service or server-side
virtualization is required.

## Build

```bash
npm run qemu-assets   # one time: builds QEMU WASM + generated Linux guest (Docker + network)
npm run firmware      # one time: U-Boot ROMs, EFI Shell + FAT images (Docker + network)
npm run build:dist    # reproducible core + SDK build into dist/
```

`scripts/build-dist.sh` writes:

```text
dist/
├── forge.js              canonical ES module -> default export + window.Forge
├── forge.global.js        classic script -> window.Forge
├── forge.esm.js           compatibility alias of forge.js
├── devtools.js            static DevTools bootstrap (no build step)
├── machine/
│   ├── eos.wasm           EOS Forge core (GPL-3.0)
│   ├── eos.js / eos.cjs   Emscripten glue for the core
│   ├── eos-host.js        existing js/eos.js host API
│   ├── qemu.wasm          QEMU WebAssembly (GPLv2, separate component)
│   ├── qemu.js            QEMU glue, ES module
│   ├── qemu.worker.js     Emscripten pthread worker
│   ├── qemu-backend.js / qemu-wasm-module.js
│   ├── pc-bios/           SeaBIOS / VGABIOS ROMs
│   ├── firmware/          U-Boot ROMs and EFI Shell assets (when built)
│   ├── inspector-provenance.json  optional native probe build record
│   └── guest/             generated bzImage + rootfs.bin
├── systems/               manifest.schema.json (public vNext) + schema.json (legacy) + manifests
├── docs/index.html        English documentation
├── examples/forge/        canvas Linux demo
├── LICENSE.txt            GPL-3.0
├── THIRD-PARTY.md         QEMU licensing and source availability
├── _headers               Netlify / Cloudflare Pages
└── .htaccess              Apache
```

If QEMU assets are missing, the build still succeeds but stages
`machine/MISSING-ASSETS.md` and adds a note to `systems/linux.json`; the file
stays a valid `forge-manifest/v1` manifest, but the deployment cannot boot a
guest until `npm run qemu-assets` is run and `dist/` is rebuilt.

## Host requirements

1. **HTTPS.** Browsers block cross-origin WebAssembly/fetch on plain HTTP
   except loopback development.
2. **MIME types.** `.wasm` must be `application/wasm`, `.js` must be
   `application/javascript` or `text/javascript`. `dist/_headers` and
   `dist/.htaccess` provide these; nginx users can add:
   ```nginx
   types { application/wasm wasm; }
   location / { add_header Access-Control-Allow-Origin "*" always;
                add_header Cross-Origin-Resource-Policy "cross-origin" always; }
   ```
3. **CORS for external websites.** The SDK is loaded from
   `https://forge.launchpage.pl`, while the embedding page may be on any
   origin. Every static asset needs `Access-Control-Allow-Origin: *` and
   `Cross-Origin-Resource-Policy: cross-origin`.
4. **Cross-origin isolation.** QEMU's pthread build uses
   `SharedArrayBuffer`. The page that embeds Forge must send
   `Cross-Origin-Opener-Policy: same-origin` and
   `Cross-Origin-Embedder-Policy: require-corp`. Forge's static host config
   includes these headers for its own docs, but the *embedding site* must set
   them on its own pages. Without them QEMU will fail to instantiate.
5. **Canvas display.** Provide a `<canvas>` in the embedding page and call
   `vm.display.mount(canvas)` before `vm.start()`. QEMU's SDL2 backend renders
   the real VGA framebuffer into that canvas and receives keyboard/mouse focus
   from it. Passing a non-canvas element keeps the text-only serial console.
   The published `machine/qemu.wasm` is built with `QEMU_WASM_SDL=1`; a local
   `QEMU_WASM_SDL=0` build is headless and cannot render a canvas. Delivery of a
   keystroke all the way into the guest PS/2 driver is **not yet verified**
   end-to-end; see [INSPECTOR.md](INSPECTOR.md).
6. **No rewrite rules.** Keep `/forge.js`, `/machine/`, `/systems/` and
   `/docs/` at the root. Do not add authentication to static assets.

Local preview with the correct headers:

```bash
npm run serve:dist   # python3 scripts/serve.py --directory dist --port 8080 --bind 127.0.0.1
# open http://127.0.0.1:8080/docs/index.html
```

`scripts/serve.py` sends CORS, CORP, COOP, COEP and the WASM MIME type.

## External consumers

```html
<!-- recommended: canonical ES module URL; also assigns window.Forge -->
<script type="module">
  import Forge from "https://forge.launchpage.pl/forge.js";
  const vm = await Forge.create({ manifest: "/systems/linux.json" });
  await vm.start();
</script>
```

```html
<!-- classic script variant for pages without ES module support -->
<script src="https://forge.launchpage.pl/forge.global.js"></script>
<script>
  Forge.create({ manifest: "https://forge.launchpage.pl/systems/linux.json" })
       .then(vm => vm.start());
</script>
```

A single JS file cannot be both a classic script and a native ES module with a
default export, so `/forge.js` is a real ES module and `/forge.global.js` is the
classic-script variant. `/forge.esm.js` is a compatibility alias of `/forge.js`.
The legacy `/forge.legacy.js` (built from `js/forge-runtime.js`) remains the
separate `forge-system/v1` compatibility entry point.

A leading `/systems/...` path in `Forge.create({ manifest })` resolves against the
SDK origin (`https://forge.launchpage.pl`), not the embedding page. Use a full
URL for a manifest hosted on another origin.

Manifest JSON files on third-party origins must also be served with CORS.
Relative asset URLs inside a manifest resolve against that manifest's URL, so
an external site can point to its own disk images. Runtime engine and WASM URLs
are always taken from Forge's `/machine/` directory and cannot be overridden by
the manifest.

## Security model

- Manifest JSON is untrusted: strict allowlisted `forge-manifest/v1` schema,
  URL scheme/host checks, 256 KiB size limit and explicit JSON parse errors.
- Guest resources are bounded (16 MiB firmware, 64 MiB kernel/initrd,
  512 MiB media) and fetched with a 30-second timeout.
- No remote executable JavaScript is read from manifest JSON. QEMU glue is a
  static asset controlled by Forge, not by a configuration file.
- Any download failure is reported as a typed `ForgeResourceError`.

## Licensing on the deployment

Keep `LICENSE.txt` and `THIRD-PARTY.md` next to the assets. QEMU binaries and
firmware are GPLv2 (with per-file exceptions) and are **not** relicensed under
Forge's GPL-3.0. See [THIRD-PARTY.md](../THIRD-PARTY.md) for source
availability and the identified license conflict.
