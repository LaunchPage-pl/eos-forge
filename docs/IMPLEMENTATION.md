# EOS Forge implementation (v0.1)

Related documents: [documentation index](README.md), [public SDK documentation](index.html), [static deployment](DEPLOYMENT.md), [architecture and diagrams](ARCHITECTURE.md), [getting started](GETTING_STARTED.md), [ABI](ABI.md), [licenses](LICENSES.md).

## Architecture

Forge has three layers:

1. **Public Forge SDK** — one dependency-free source file `js/forge-runtime.js`
   generates the published entry points: `forge.js` (canonical ES module, also
   sets `window.Forge`), `forge.global.js` (classic script) and `forge.esm.js`
   (alias). The SDK validates untrusted `forge-system/v1` JSON, bounds every
   download and exposes only the documented `Forge.create()` / `vm.*` API. All
   engine paths are forced to Forge's own `/machine/` origin.
2. **C3 core** (`src/*.c3`) compiled to WebAssembly with Emscripten. It owns:
   - JSON configuration parsing and validation;
   - the machine registry and lifecycle (`NEW → READY → RUNNING → PAUSED → STOPPED`);
   - a small backend vtable abstraction (QEMU WASM is its only implementation);
   - a bounded event queue;
   - display/input calls that are forwarded to the attached backend.
3. **JavaScript host** (`js/*.js`). It loads the WASM core, adapts browser/Node
   filesystem APIs, installs the QEMU backend and drives it. It does not
   implement CPU emulation itself.

The backend delegates to the upstream project
[`ktock/qemu-wasm`](https://github.com/ktock/qemu-wasm) compiled to WebAssembly
(pinned build commit `0ef7b4e2814b231705d8371dd7997f5b72e70baf`). QEMU artifacts
are **not committed** to this repository; they are produced by
`scripts/fetch-qemu-assets.sh`. See [`THIRD-PARTY.md`](../THIRD-PARTY.md) for
GPLv2 distribution obligations and the GPLv2/GPLv3 compatibility conflict.

## What works

- `Forge.create({ system })` downloads and strictly validates a
  `/systems/*.json` file, then returns a VM wrapper with `start()`, `pause()`,
  `resume()`, `stop()`, `destroy()`, `on()`, `off()`, `state()`, `display` and
  `fs`. Templates (`"template": true`) are rejected with a clear error.
- `eos.load({ configText, engine, glue, qemu })` accepts inline config text, so
  the SDK never trusts runtime paths supplied by third-party system JSON. The
  internal C3 config may omit `qemu_wasm`/`qemu_js`: host-supplied `/machine/`
  paths win (the keys are still validated as strings when present).
- `vm.event(name, callback)`, `vm.run()`, `pause()`, `resume()`, `stop()` and
  `destroy()` are implemented in the host API. `vm.mount("display")` remains as
  a compatibility call; the public SDK renders a real serial console view.
- Config validation covers version, name, power-of-two memory, display mode,
  boot order, media types and unknown keys. There is no top-level `backend`
  setting — QEMU WASM is always selected. The public schema accepts `uefi`
  with `uefi.rom` (Das U-Boot) or an OVMF pflash pair, and rejects unknown keys
  and unsafe resource URLs outright.
- Events are serialized by the core as `type|code|message` and delivered to
  named JS callbacks (`ready`, `warning`, `error`, `state`, `boot`, `display`,
  `input`, `backend`, `serial`).
- The QEMU WASM backend boots the generated guest assets and forwards the
  headless console to `serial` events. Both `examples/basic/index.html` and
  `vm.display.mount()` in the SDK render those bytes into a `<pre>` terminal.
- `qemu-wasm-module.js` fetches guest files, writes them into the Emscripten FS
  in `preRun` and passes `/pack/...` paths to QEMU. A minimal `Module.pty` shim
  replaces the upstream xterm-pty integration. The pthread worker URL is
  supplied by the SDK and cannot be overridden by system JSON.
- Resource downloads are bounded: system JSON 256 KiB, firmware 16 MiB,
  kernel/initrd 64 MiB, media 512 MiB, 30-second timeout, HTTPS-only URLs
  (loopback HTTP allowed for local development).
- `firmware: "bios"` selects the SeaBIOS path. `firmware: "uefi"` is accepted by
  the C3 validator and the public Forge schema. With `uefi.rom` it loads Das
  U-Boot, the default UEFI firmware for EFI Shell; an OVMF pflash pair remains
  an alternative compatibility path. An interactive EFI Shell prompt and a real
  command are **not yet confirmed**; see [FIRMWARE.md](FIRMWARE.md).
- Tests use `tests/fixtures/mock-qemu-module.mjs` and small in-process servers
  to exercise the full ABI and SDK lifecycle in Node without booting QEMU (no
  threads / SAB).

## Filesystem reality

- The host reads **runtime-staged** files with `vm.fs.read()` and
  `vm.fs.readText()` (kernel, initrd, BIOS, media injected into the Emscripten
  virtual filesystem). The public SDK exposes them as
  `vm.fs.readStagedAsset()`.
- The C3 validator still accepts `filesystem.basefs`/`baseurl` and `proxy_url`,
  but **no 9p/virtfs bridge is implemented** by the QEMU adapter. The public
  SDK's `vm.fs.readdir()` and `vm.fs.getFile()` are therefore real API methods
  that always reject with `ForgeUnsupportedError`; they never return faked
  guest files.

## Build and test

Requirements: C3C 0.8.6, Emscripten (`emcc`), Node.js 18+, Bash, Docker (for
building QEMU WASM artifacts). Emscripten is sourced from
`/home/iskra/emsdk/emsdk_env.sh` when present.

```bash
npm install          # not required: there are no npm runtime dependencies
npm run qemu-assets  # builds QEMU WASM artifacts (requires Docker + network)
npm run build        # builds build/eos-forge.wasm and build/eos-forge.cjs
npm run build:dist   # reproducible static site in dist/
npm test             # C3 build + host tests + dist build + SDK tests
npm run serve:dist   # local static server with correct COOP/COEP + WASM MIME
npm run debug        # WSL/Git Bash: rebuild + start Windows-facing HTTP server
npm run debug:win    # PowerShell on Windows: start server and open the example
```

Useful individual commands:

```bash
c3c build eos-forge
bash scripts/build.sh
bash scripts/fetch-qemu-assets.sh   # build QEMU WASM into vendor/qemu_wasm/
node --test tests/host.test.mjs
SKIP_BUILD=1 bash scripts/build-dist.sh && node --test tests/forge.test.mjs
```

Browser example: serve the repository root over HTTP and open
`examples/basic/index.html`. Use `scripts/serve.py`, not a plain static server:
it sends `Cross-Origin-Opener-Policy: same-origin` and
`Cross-Origin-Embedder-Policy: require-corp`, which are required for the
`SharedArrayBuffer` used by QEMU's pthread build. The same headers are needed on
any third-party page that embeds Forge.

```bash
./debug-start.sh
# or: npm run debug
# open http://127.0.0.1:8080/examples/basic/index.html
```

Useful environment variables: `PORT`, `HOST`, `SKIP_BUILD=1`, `OPEN_BROWSER=0`,
`QEMU_WASM_COMMIT`. On Windows run `debug-start.ps1` / `npm run debug:win`; the
WSL path is used only for compilation, while the server must run on the Windows
side so the browser can reach it. See [GETTING_STARTED.md](GETTING_STARTED.md).

## Layout

| Path | Purpose |
| --- | --- |
| `src/` | C3 core and exported C ABI |
| `eos.js` | Root re-export so `import { eos } from './eos.js'` works |
| `js/eos.js` | JavaScript host API matching the README |
| `js/qemu-backend.js` | QEMU WASM vtable adapter |
| `js/qemu-wasm-module.js` | QEMU WASM module loader, FS injection and serial shim |
| `js/forge-runtime.js` | Single source for all public SDK entry points |
| `scripts/build-sdk.mjs` | Generates `forge.js`, `forge.global.js`, `forge.esm.js` |
| `scripts/build-dist.sh` | Stages the complete static `dist/` site |
| `systems/schema.json` | Canonical `forge-system/v1` JSON schema |
| `systems/{linux,freebsd,windows}.json` | Public systems (last two are templates) |
| `docs/index.html`, `docs/DEPLOYMENT.md` | Public SDK docs and hosting guide |
| `THIRD-PARTY.md` | Canonical licensing and source-availability notice |
| `vendor/qemu_wasm/` | QEMU WASM artifacts (not committed; fetched via `npm run qemu-assets`) |
| `vendor/qemu_wasm/guest/` | Generated `bzImage` + `rootfs.bin` used by `examples/basic` |
| `examples/basic/` | Only example: headless serial terminal |
| `tests/` | Host/SDK tests and mock QEMU module (legacy NASM fixture remains for tooling checks) |
| `scripts/` | reproducible build, asset fetch, test and COOP/COEP dev server |
| `docs/ABI.md` | stable WASM ABI and config schemas |

## Limitations

- Real virtualization requires QEMU WASM artifacts built with `npm run qemu-assets`.
- Guest fixtures are generated by the asset script and are not committed; they
  must be present under `vendor/qemu_wasm/guest/`.
- QEMU WASM targets x86_64 guests only and runs headless (`-nographic`): no
  framebuffer/canvas, keyboard or mouse input in this version.
- There is no generic guest filesystem access and no 9p bridge. `readdir()` and
  `getFile()` always reject with `ForgeUnsupportedError`.
- Das U-Boot UEFI boot is the default path for EFI Shell (`uefi.rom`); OVMF
  pflash is an alternative. Neither path has a confirmed interactive EFI Shell
  prompt or real command yet; see [FIRMWARE.md](FIRMWARE.md).
- Networking, audio, VirtIO GPU and save/restore are not exposed by the host
  API yet.
- The C3 core is a small fixed-size engine (8 machines, 4 backends, 128 queued
  events) designed for the WASM host ABI, not a general-purpose OS kernel.
- Firefox and Safari are not verified for the public SDK in v1.
