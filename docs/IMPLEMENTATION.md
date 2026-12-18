# EOS Forge implementation (v0.1)

Dokumenty powiązane: [indeks dokumentacji](README.md), [architektura i diagramy](ARCHITECTURE.md), [szybki start](GETTING_STARTED.md), [ABI](ABI.md), [licencje](LICENSES.md).

## Architecture

EOS Forge is split into two layers:

1. **C3 core** (`src/*.c3`) compiled to WebAssembly with Emscripten. It owns:
   - JSON configuration parsing and validation;
   - the machine registry and lifecycle (`NEW → READY → RUNNING → PAUSED → STOPPED`);
   - a small backend vtable abstraction (QEMU WASM is its only implementation);
   - a bounded event queue;
   - display/input calls that are forwarded to the attached backend.
2. **JavaScript host** (`js/*.js`). It loads the WASM core, adapts browser/Node
   filesystem APIs, installs the QEMU backend and drives it. It does not
   implement CPU emulation itself.

The backend delegates to the upstream project
[`ktock/qemu-wasm`](https://github.com/ktock/qemu-wasm) compiled to WebAssembly.
QEMU artifacts are **not committed** to this repository; they are produced by
`scripts/fetch-qemu-assets.sh`. See `THIRD_PARTY_LICENSES.md` for GPLv2
distribution obligations.

## What works

- `eos.load({ config, engine })` loads a JSON config, validates it in C3,
  creates a machine and returns the host `vm` object.
- `vm.event(name, callback)`, `vm.run()`, `pause()`, `resume()`, `stop()` and
  `destroy()` are implemented. `vm.mount("display")` remains as a compatibility
  no-op; the browser example does not use a canvas.
- Config validation covers version, name, power-of-two memory, display mode,
  boot order, media types, required QEMU artifact paths and rejects unknown
  keys. There is no `backend` setting — QEMU WASM is always selected.
- Events are serialized by the core as `type|code|message` and delivered to
  named JS callbacks (`ready`, `warning`, `error`, `state`, `boot`, `display`,
  `input`, `backend`, `serial`).
- The QEMU WASM backend boots the generated guest assets and forwards the
  headless console to `serial` events. `examples/basic/index.html` renders
  those bytes into a `<pre>` terminal.
- `qemu-wasm-module.js` fetches guest files, writes them into the Emscripten FS
  in `preRun` and passes `/pack/...` paths to QEMU. A minimal `Module.pty`
  shim replaces the upstream xterm-pty integration.
- The JS host reads injected guest files with `vm.fs.read()` and
  `vm.fs.readText()`. The C3 validator still accepts `filesystem.basefs`/`baseurl`
  and `proxy_url` keys, but the QEMU backend loads media from resolved URLs.
- `firmware: "bios"` selects the SeaBIOS path. `firmware: "uefi"` requires
  `ovmf_code` and `ovmf_vars` paths (not used by the bundled example).
- Host integration tests use `tests/fixtures/mock-qemu-module.mjs` to exercise
  the full ABI lifecycle in Node without booting QEMU (no threads / SAB).

## Build and test

Requirements: C3C 0.8.6, Emscripten (`emcc`), Node.js 18+, Bash, Docker (for
building QEMU WASM artifacts). Emscripten is sourced from
`/home/iskra/emsdk/emsdk_env.sh` when present.

```bash
npm install        # not required: there are no npm runtime dependencies
npm run qemu-assets  # builds QEMU WASM artifacts (requires Docker + network)
npm run build      # builds build/eos-forge.wasm and build/eos-forge.cjs
npm test           # Node integration tests
npm run debug      # WSL/Git Bash: rebuild + start Windows-facing HTTP server
npm run debug:win  # PowerShell on Windows: start server and open the example
```

Useful individual commands:

```bash
c3c build eos-forge
bash scripts/build.sh
bash scripts/fetch-qemu-assets.sh   # build QEMU WASM into vendor/qemu_wasm/
node --test tests/host.test.mjs
```

Browser example: serve the repository root over HTTP and open
`examples/basic/index.html`. Use `scripts/serve.py`, not a plain static server:
it sends `Cross-Origin-Opener-Policy: same-origin` and
`Cross-Origin-Embedder-Policy: require-corp`, which are required for the
`SharedArrayBuffer` used by QEMU's pthread build.

```bash
./debug-start.sh
# or: npm run debug
# open http://127.0.0.1:8080/examples/basic/index.html
```

Useful environment variables: `PORT`, `HOST`, `SKIP_BUILD=1`, `OPEN_BROWSER=0`.
On Windows run `debug-start.ps1` / `npm run debug:win`; the WSL path is used only
for compilation, while the server must run on the Windows side so the browser
can reach it. See [GETTING_STARTED.md](GETTING_STARTED.md).

## Layout

| Path | Purpose |
| --- | --- |
| `src/` | C3 core and exported C ABI |
| `eos.js` | Root re-export so `import { eos } from './eos.js'` works |
| `js/eos.js` | JavaScript host API matching the README |
| `js/qemu-backend.js` | QEMU WASM vtable adapter |
| `js/qemu-wasm-module.js` | QEMU WASM module loader, FS injection and serial shim |
| `vendor/qemu_wasm/` | QEMU WASM artifacts (not committed; fetched via `npm run qemu-assets`) |
| `vendor/qemu_wasm/guest/` | Generated `bzImage` + `rootfs.bin` used by `examples/basic` |
| `examples/basic/` | Only example: headless serial terminal |
| `tests/` | Host tests and mock QEMU module (legacy NASM fixture remains for tooling checks) |
| `scripts/` | reproducible build, asset fetch, test and COOP/COEP dev server |
| `docs/ABI.md` | stable WASM ABI and config schema |
| `docs/LICENSES.md` | third-party license notices |

## Limitations

- Real virtualization requires QEMU WASM artifacts built with `npm run qemu-assets`.
- Guest fixtures are generated by the asset script and are not committed; they
  must be present under `vendor/qemu_wasm/guest/`.
- QEMU WASM targets x86_64 guests only and runs headless (`-nographic`); there
  is no framebuffer/canvas output in the example.
- UEFI/OVMF boot requires `ovmf_code` and `ovmf_vars` paths pointing to
  `vendor/qemu_wasm/pc-bios/` (not used by the bundled example).
- Networking, audio, VirtIO GPU and save/restore are not exposed by the host
  API yet.
- The C3 core is a small fixed-size engine (8 machines, 4 backends, 128 queued
  events) designed for the WASM host ABI, not a general-purpose OS kernel.
