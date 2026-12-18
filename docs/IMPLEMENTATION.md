# EOS Forge implementation (v0.1)

Dokumenty powiązane: [indeks dokumentacji](README.md), [architektura i diagramy](ARCHITECTURE.md), [szybki start](GETTING_STARTED.md), [ABI](ABI.md), [licencje](LICENSES.md).

## Architecture

EOS Forge is split into two layers, as required by `README.md`:

1. **C3 core** (`src/*.c3`) compiled to WebAssembly with Emscripten. It owns:
   - JSON configuration parsing and validation;
   - the machine registry and lifecycle (`NEW → READY → RUNNING → PAUSED → STOPPED`);
   - a small backend vtable abstraction;
   - a bounded event queue;
   - display/input calls that are forwarded to the attached backend.
2. **JavaScript host** (`js/*.js`). It loads the WASM core, adapts browser/Node
   filesystem and DOM APIs, and installs a backend. It does
   not implement CPU emulation itself.

The QEMU WASM backend delegates to the upstream project
[`ktock/qemu-wasm`](https://github.com/ktock/qemu-wasm) compiled to WebAssembly.
QEMU artifacts are **not committed** to this repository; they are produced by
`scripts/fetch-qemu-assets.sh` or built locally with Emscripten. See
`THIRD_PARTY_LICENSES.md` for GPLv2 distribution obligations.

## What works

- `eos.load({ config, engine })` loads a JSON config, validates it in C3,
  creates a machine and returns the host `vm` object.
- `vm.event(name, callback)`, `vm.mount("display", canvas)`, `vm.run()`,
  `pause()`, `resume()`, `stop()` and `destroy()` are implemented.
- Config validation covers version, name, backend, power-of-two memory,
  display mode, boot order, media types and required QEMU BIOS paths.
- Events are serialized by the core as `type|code|message` and delivered to
  named JS callbacks (`ready`, `warning`, `error`, `state`, `boot`, `display`,
  `input`, `backend`, `serial`).
- The QEMU WASM backend boots real guest images, attaches serial output to
  `serial` events and wires keyboard input through the core.
- The JS host reads the guest's filesystem with `vm.fs.read()` and
  `vm.fs.readText()`; the C3 validator accepts `filesystem.basefs`/`baseurl`
  or `proxy_url` configs.
- `firmware: "bios"` selects the SeaBIOS path. `firmware: "uefi"` requires
  `ovmf_code` and `ovmf_vars` paths.
- A real boot-sector guest is written in NASM (`tests/fixtures/boot.asm`) and
  assembled into `boot.flp` by `tests/fixtures/build-boot-floppy.sh`. It is used
  by both the Node integration test and the browser example.
- The `null` backend is a noop lifecycle/test backend; it does not virtualize
  hardware and requires no external artifacts.

## Build and test

Requirements: C3C 0.8.6, Emscripten (`emcc`), Node.js 18+, Bash, Docker (for
building QEMU WASM artifacts). Emscripten is sourced from
`/home/iskra/emsdk/emsdk_env.sh` when present.

```bash
npm install        # not required: there are no npm runtime dependencies
npm run qemu-assets  # builds QEMU WASM artifacts (requires Docker + network)
npm run build      # builds build/eos-forge.wasm and build/eos-forge.cjs
npm test           # Node integration tests
npm run debug      # rebuilds WASM, checks fixture, starts HTTP server
```

Useful individual commands:

```bash
c3c build eos-forge
bash scripts/build.sh
bash scripts/fetch-qemu-assets.sh   # build QEMU WASM into vendor/qemu_wasm/
node --test tests/host.test.mjs
```

`tests/fixtures/boot.flp` is generated from NASM source and is intentionally
gitignored. Run `npm run fixture`, `npm test` or `npm run debug` to recreate it.

Browser example: serve the repository root over HTTP and open
`examples/basic/index.html`. The convenience script rebuilds the WASM core,
checks the boot fixture and starts the server:

```bash
./debug-start.sh
# or: npm run debug
# open http://127.0.0.1:8080/examples/basic/index.html
```

Useful environment variables: `PORT`, `HOST`, `SKIP_BUILD=1`, `OPEN_BROWSER=0`.

## Layout

| Path | Purpose |
| --- | --- |
| `src/` | C3 core and exported C ABI |
| `eos.js` | Root re-export so `import { eos } from './eos.js'` works |
| `js/eos.js` | JavaScript host API matching the README |
| `js/qemu-backend.js` | QEMU WASM vtable adapter |
| `js/qemu-wasm-module.js` | QEMU WASM module loader |
| `vendor/qemu_wasm/` | QEMU WASM artifacts (not committed; fetched via `npm run qemu-assets`) |
| `examples/basic/` | runnable browser demo with backend `null` |
| `examples/qemu-wasm/` | browser demo with QEMU WASM backend (requires `npm run qemu-assets`) |
| `tests/` | Host tests and NASM guest fixture (`boot.asm` → `boot.flp`) |
| `scripts/` | reproducible build, asset fetch and test scripts |
| `docs/ABI.md` | stable WASM ABI and config schema |
| `docs/LICENSES.md` | third-party license notices |

## Limitations

- The `null` backend is a lifecycle/test backend only; it does not virtualize
  hardware. Real virtualization requires `backend: "qemu_wasm"` and QEMU WASM
  artifacts built with `npm run qemu-assets`.
- Guest operating system images are not redistributed. The example configs in
  `examples/*/config.json` expect user-supplied ISO files under `images/`.
- QEMU WASM targets x86_64 guests only.
- UEFI/OVMF boot requires `ovmf_code` and `ovmf_vars` paths pointing to
  `vendor/qemu_wasm/pc-bios/`.
- Networking, audio, VirtIO GPU and save/restore are not exposed by the host
  API yet. Serial output, VGA display and keyboard/mouse basics are.
- The C3 core is a small fixed-size engine (8 machines, 4 backends, 128 queued
  events) designed for the WASM host ABI, not a general-purpose OS kernel.
