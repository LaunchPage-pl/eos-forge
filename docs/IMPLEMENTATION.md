# EOS Forge implementation (v0.1)

Dokumenty powiązane: [indeks dokumentacji](README.md), [architektura i diagramy](ARCHITECTURE.md), [szybki start](GETTING_STARTED.md), [ABI](ABI.md), [RCSM](RCSM.md), [licencje](LICENSES.md).

## Architecture

EOS Forge is split into two layers, as required by `README.md`:

1. **C3 core** (`src/*.c3`) compiled to WebAssembly with Emscripten. It owns:
   - JSON configuration parsing and validation;
   - the machine registry and lifecycle (`NEW → READY → RUNNING → PAUSED → STOPPED`);
   - a small backend vtable abstraction;
   - a bounded event queue;
   - display/input calls that are forwarded to the attached backend.
2. **JavaScript host** (`js/*.js`). It loads the WASM core, adapts browser/Node
   filesystem and DOM APIs, and installs the real **v86_64** backend. It does
   not implement CPU emulation.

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
  display mode, boot order, media types and required x86_64 BIOS paths.
- Events are serialized by the core as `type|code|message` and delivered to
  named JS callbacks (`ready`, `warning`, `error`, `state`, `boot`, `display`,
  `input`, `backend`, `serial`).
- The v86_64 backend boots real guest images, attaches serial output to
  `serial` events and wires keyboard input through the core.
- The JS host reads the guest's 9p filesystem with `vm.fs.read()` and
  `vm.fs.readText()`; the C3 validator accepts `filesystem.basefs`/`baseurl`
  or `proxy_url` configs.
- `firmware: "bios"` selects the SeaBIOS path. `firmware: "uefi"` is rejected
  explicitly because the vendored build ships no `OVMF.fd`; this is our
  validation boundary, not a statement quoted from the v86_64 README.
- `lib/rcsm.c3l/guest/` implements the real reverse-CSM chain in the guest:
  BIOS boot sector → shim that enters 64-bit long mode → 64-bit payload that
  calls a spoofed EFI 2.x table at `0x20000` instead of BIOS interrupts.
  `lib/rcsm.c3l/src/*.c3` remains the C3 interface model used by unit tests.
  There is no `vm.rcsm`, `eos_rcsm_*` or `windows11Ready` host API.
- A real boot-sector guest is written in NASM (`tests/fixtures/boot.asm`) and
  assembled into `boot.flp` by `tests/fixtures/build-boot-floppy.sh`. It is used
  by both the Node integration test and the browser example.

## Build and test

Requirements: C3C 0.8.6, Emscripten (`emcc`), Node.js 18+, Bash, Docker (for
building QEMU WASM artifacts). Emscripten is sourced from
`/home/iskra/emsdk/emsdk_env.sh` when present.

```bash
npm install        # not required: there are no npm runtime dependencies
npm run assets     # fetches/rebuilds vendored v86_64 artifacts
npm run qemu-assets  # builds QEMU WASM artifacts (requires Docker + network)
npm run build      # builds build/eos-forge.wasm and build/eos-forge.cjs
npm test           # C3 unit tests + Node integration tests
```

Useful individual commands:

```bash
c3c build eos-forge-native
c3c test eos-forge-native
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
| `lib/rcsm.c3l/src/` | C3 model of the RCSM interface (unit-tested) |
| `lib/rcsm.c3l/guest/` | NASM sources for the real BIOS → RCSM64 (long mode) → UEFI OS chain |
| `eos.js` | Root re-export so `import { eos } from './eos.js'` works |
| `js/eos.js` | JavaScript host API matching the README |
| `js/v86-backend.js` | v86_64 vtable adapter; no emulator logic |
| `vendor/v86_64/` | pinned v86_64 WASM, BIOS images, JS bundle and licenses |
| `examples/basic/` | runnable browser demo with a real boot floppy |
| `examples/efi/` | browser demo booting the real BIOS → RCSM64 → UEFI OS chain |
| `tests/` | Host tests and NASM guest fixture (`boot.asm` → `boot.flp`) |
| `scripts/` | reproducible build, asset fetch and test scripts |
| `docs/ABI.md` | stable WASM ABI and config schema |
| `docs/LICENSES.md` | third-party license notices |

## Limitations

- The `null` backend is a lifecycle/test backend only; it does not virtualize
  hardware. Real virtualization requires `backend: "x86_64"`.
- Guest operating system images are not redistributed. The example configs in
  `examples/*/config.json` expect user-supplied ISO files under `images/`.
- v86_64 currently targets x86_64 guests only; architectures mentioned in the
  README diagram are not implemented in this version.
- UEFI/OVMF boot is not provided by the vendored v86_64 build. `firmware: "uefi"`
  fails validation instead of silently switching to BIOS.
- RCSM64 is a guest-side BIOS shim that enters 64-bit long mode and exposes an
  EFI 2.x-shaped interface with a real E820-backed memory map, pool allocator,
  ConOut/ConIn and Boot Services; it is not a guest firmware replacement. Its
  "OS" is our own payload; a real EFI OS still needs OVMF, GOP, Secure Boot
  variables, TPM 2.0, runtime services and ACPI, which v86_64 does not provide.
  See [RCSM.md](RCSM.md).
- Networking, audio, VirtIO GPU and save/restore are not exposed by the host
  API yet. Serial output, VGA display and keyboard/mouse basics are.
- The C3 core is a small fixed-size engine (8 machines, 4 backends, 128 queued
  events) designed for the WASM host ABI, not a general-purpose OS kernel.
