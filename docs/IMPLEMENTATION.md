# EOS Forge implementation (v0.1)

Related documents: [documentation index](README.md), [public SDK documentation](index.html), [static deployment](DEPLOYMENT.md), [architecture and diagrams](ARCHITECTURE.md), [getting started](GETTING_STARTED.md), [ABI](ABI.md), [firmware status](FIRMWARE.md), [Inspector (P0)](INSPECTOR.md), [native probe ABI](native-probe-abi.md), [licenses](LICENSES.md).

## Architecture

Forge has three layers:

1. **Public Forge SDK** - `js/vnext.js` and the generated entry points `forge.js`
   (canonical ES module, also sets `window.Forge`), `forge.global.js` (classic
   script) and `forge.esm.js` (alias) implement the vNext manifest contract.
   The SDK validates untrusted `forge-manifest/v1` manifests against
   `systems/manifest.schema.json`, bounds every download and exposes the
   documented `Forge.create({ manifest })` / `vm.*` API plus the additive
   `Forge.diagnostics` layer (P0). `Forge.validateManifest()` uses the same
   validator without starting a VM. The legacy `js/forge-runtime.js` still
   builds `/forge.legacy.js` with `forge-system/v1` validation
   (`systems/schema.json`). `devtools.js` is a static DevTools bootstrap that
   wraps `window.Forge.diagnostics` without extra WASM. All engine paths are
   forced to Forge's own `/machine/` origin.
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

- `Forge.create({ manifest })` downloads and strictly validates a
  `/systems/*.json` manifest, then returns a VM wrapper with `start()`,
  `pause()`, `resume()`, `stop()`, `destroy()`, `on()`, `off()`, `state()`,
  `display` and `fs`. A manifest without a boot source is accepted only when
  its `name` ends with `-template`; `Forge.validateManifest()` allows it, but
  `Forge.create()` rejects it as an unbootable template with a clear error.
  `"template": true` is rejected by both.
- `eos.load({ configText, engine, glue, qemu })` accepts inline config text, so
  the SDK never trusts runtime paths supplied by third-party manifest JSON. The
  internal C3 config may omit `qemu_wasm`/`qemu_js`: host-supplied `/machine/`
  paths win (the keys are still validated as strings when present).
- `vm.event(name, callback)`, `vm.run()`, `pause()`, `resume()`, `stop()` and
  `destroy()` are implemented in the host API. `vm.mount("display")` remains as
  a compatibility call; the public SDK mounts a real SDL2 `<canvas>` framebuffer
  with `vm.display.mount(canvas)` (`examples/forge`) or renders a text-only
  serial console when given any other element.
- Config validation covers version, name, power-of-two memory, display mode,
  boot order, media types and unknown keys. There is no top-level `backend`
  setting - QEMU WASM is always selected. The public schema accepts `uefi`
  with `uefi.rom` (Das U-Boot) and rejects unknown keys, removed OVMF fields
  and unsafe resource URLs outright.
- Events are serialized by the core as `type|code|message` and delivered to
  named JS callbacks (`ready`, `warning`, `error`, `state`, `boot`, `display`,
  `input`, `backend`, `serial`).
- The QEMU WASM backend boots the generated guest assets and forwards the
  console to `serial` events. `examples/basic/index.html` renders those bytes
  into a `<pre>` terminal; the SDK renders the real VGA framebuffer into a
  mounted `<canvas>` (or the same serial bytes into a `<pre>` view).
- `qemu-wasm-module.js` fetches guest files, writes them into the Emscripten FS
  in `preRun` and passes `/pack/...` paths to QEMU. A minimal `Module.pty` shim
  replaces the upstream xterm-pty integration. The pthread worker URL is
  supplied by the SDK and cannot be overridden by manifest JSON.
- Resource downloads are bounded: manifest JSON 256 KiB, firmware 16 MiB,
  kernel/initrd 64 MiB, media 512 MiB, 30-second timeout, HTTPS-only URLs
  (loopback HTTP allowed for local development).
- `firmware: "bios"` selects the SeaBIOS path. `firmware: "uefi"` is accepted by
  the C3 validator and the public Forge schema only with `uefi.rom`, which loads
  Das U-Boot, the only UEFI firmware for EFI Shell. OVMF pflash was removed and
  its legacy fields are rejected with a migration error. The QFW serial path
  (`systems/efi-shell-uboot-qfw-probe.json`) has a confirmed `Shell>` prompt and
  a real `ver` command. The FAT-disk path and canvas keyboard input remain
  unverified; see [FIRMWARE.md](FIRMWARE.md).
- Tests use `tests/fixtures/mock-qemu-module.mjs` and small in-process servers
  to exercise the full ABI and SDK lifecycle in Node without booting QEMU (no
  threads / SAB). `tests/inspector.test.mjs` covers the diagnostics core and
  keyboard module; the Node suites report 63/63, but the full keyboard E2E chain
  is **not verified** (see [INSPECTOR.md](INSPECTOR.md)).

## Filesystem reality

- The host reads **runtime-staged** files with `vm.fs.read()` and
  `vm.fs.readText()` (kernel, initrd, BIOS, media injected into the Emscripten
  virtual filesystem). The public SDK exposes them as
  `vm.fs.readStagedAsset()`.
- The C3 validator still accepts `filesystem.basefs`/`baseurl` and `proxy_url`,
  but **no 9p/virtfs bridge is implemented** by the QEMU adapter.
- Guest filesystem access is implemented as an opt-in serial bridge over ttyS0
  (vNext worker/main thread): the in-guest agent is a **static C binary**
  (`scripts/guest-fs-agent.c`), compiled with `gcc -static -O2` in the
  `rootfs-dev` stage of the guest Dockerfile by `scripts/fetch-qemu-assets.sh`
  and baked into the rootfs at `/usr/sbin/eos-fs-agent`. `rcS` auto-starts it on
  `/dev/ttyS0` without `nohup`, with stderr to `/tmp/eos-fs-agent.log`. A static
  binary is required because the binary `FORG` frame header contains NUL bytes
  that BusyBox sh cannot hold in shell variables. The agent sets raw 115200
  serial mode, uses `openat`/`O_NOFOLLOW` relative to `/` against symlink escape,
  and answers PING/LIST/READ frames only on request; it never auto-types. The
  host sends FORG frames as raw `Uint8Array` via `serial.send` and the worker
  passes binary views straight to `vm.sendText` (UTF-8 string encoding would
  expand high CRC bytes and corrupt the frame).
- Before PING, `vm.fs.readdir()` / `vm.fs.getFile()` reject with
  `ForgeUnsupportedError` and the exact message
  `Guest Driver not found. Install here: /driver/linux-x64.sh`. `vm.fs.ping()`
  resolves on a matching `pong` frame (repeatable after a late install);
  capabilities flip to `guestFilesystem/readdir/getFile: true` and
  `fs.capabilities` is emitted. Responses are real guest data (not simulated).
  Limits: 500 dir entries, 1 MiB read and 1 MiB frame payload, 4096-byte path,
  10 s request / 5 s PING timeout, one request in flight.
- Installer: `/driver/linux-x64.sh` (checksum `driver/linux-x64.sh.sha256`,
  SHA256 `5ae014324683ba94510cbbb9fecbb89a33e26a6a40fcb580fa5abc1c6dc53cf5`).
  Guest image revision `linux-guest-fs-v8`; `dist/machine/guest/rootfs.bin`
  SHA256 `7b087270074456335c4c3d127a2a9fbe6e0605cd2097e7cda2cb8a47df8a5e2d`.
  Live QA confirmation of this C-agent image is pending; host-side parser and
  API checks are covered by `tests/forge.test.mjs`.

## Build and test

Requirements: C3C 0.8.6, Emscripten (`emcc`), Node.js 18+, Bash, Docker (for
building QEMU WASM artifacts). Emscripten is sourced from
`/home/iskra/emsdk/emsdk_env.sh` when present.

```bash
npm install          # not required: there are no npm runtime dependencies
npm run qemu-assets  # builds QEMU WASM artifacts (requires Docker + network)
npm run firmware     # U-Boot ROMs + EFI Shell + FAT images + QFW payload
npm run build        # builds build/eos-forge.wasm and build/eos-forge.cjs
npm run build:dist   # reproducible static site in dist/
npm test             # C3 build + host, SDK and Inspector tests (63/63 reported)
npm run test:inspector  # build dist/ + Inspector tests only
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
bash scripts/build-dist.sh && node --test tests/inspector.test.mjs
```

Browser examples: serve the repository root (or `dist/` for the SDK demo) over
HTTP with `scripts/serve.py`, not a plain static server: it sends
`Cross-Origin-Opener-Policy: same-origin` and
`Cross-Origin-Embedder-Policy: require-corp`, which are required for the
`SharedArrayBuffer` used by QEMU's pthread build. The same headers are needed on
any third-party page that embeds Forge.

```bash
./debug-start.sh
# or: npm run debug
# public SDK demo:     http://127.0.0.1:8080/examples/forge/
# headless dev example: http://127.0.0.1:8080/examples/basic/index.html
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
| `js/forge-runtime.js` | Single source for all public SDK entry points, including `Forge.diagnostics` |
| `js/inspector-core.js`, `js/inspector-keyboard.js` | P0 diagnostics core and keyboard module |
| `devtools.js` | Static DevTools bootstrap for `Forge.diagnostics` |
| `scripts/build-sdk.mjs` | Generates `forge.js`, `forge.global.js`, `forge.esm.js` |
| `scripts/build-dist.sh` | Stages the complete static `dist/` site |
| `systems/manifest.schema.json` | Canonical `forge-manifest/v1` manifest JSON schema |
| `systems/schema.json` | Legacy `forge-system/v1` JSON schema (`forge.legacy.js` only) |
| `systems/{linux,freebsd,windows}.json` | Public `forge-manifest/v1` manifests (`freebsd`/`windows` are unbootable `*-template` manifests) |
| `systems/efi-shell*.json` | U-Boot EFI Shell manifests (FAT, QFW serial, VBE canvas, prototype, plus `efi-shell-canvas-vga.vnext.json`) |
| `docs/index.html`, `docs/DEPLOYMENT.md` | Public SDK docs and hosting guide |
| `docs/INSPECTOR.md`, `docs/native-probe-abi.md` | Diagnostics docs (P0) and optional native probe ABI |
| `THIRD-PARTY.md` | Canonical licensing and source-availability notice |
| `vendor/qemu_wasm/` | QEMU WASM artifacts (not committed; fetched via `npm run qemu-assets`) |
| `vendor/qemu_wasm/guest/` | Generated `bzImage` + `rootfs.bin` used by `examples/basic` |
| `examples/forge/` | Public SDK demo: canvas Linux guest |
| `examples/basic/` | Development example: headless serial terminal |
| `tests/` | Host/SDK/Inspector tests and mock QEMU module (legacy NASM fixture remains for tooling checks) |
| `scripts/` | Reproducible build, asset fetch, test and COOP/COEP dev server |
| `docs/ABI.md` | Stable WASM ABI and config schemas |

## Limitations

- Real virtualization requires QEMU WASM artifacts built with `npm run qemu-assets`.
- Guest fixtures are generated by the asset script and are not committed; they
  must be present under `vendor/qemu_wasm/guest/`.
- QEMU WASM targets x86_64 guests only. The development host API is headless
  (`-nographic`); the public SDK mounts a real SDL2 framebuffer on `<canvas>`,
  but keyboard delivery into the guest PS/2 path is **not yet verified**
  end-to-end (see [INSPECTOR.md](INSPECTOR.md)).
- There is no 9p/virtfs bridge. Guest filesystem access exists only via the
  opt-in ttyS0 static C agent (`/usr/sbin/eos-fs-agent`, installed by
  `/driver/linux-x64.sh`): before PING handshake `readdir()`/`getFile()` reject
  with `ForgeUnsupportedError`
  (`Guest Driver not found. Install here: /driver/linux-x64.sh`); after PING
  they return real guest-agent data. `readStagedAsset()` reads only staged
  `/pack/...` runtime files.
- Das U-Boot UEFI boot is the only UEFI path for EFI Shell (`uefi.rom`); OVMF
  pflash was removed. The QFW serial path has a confirmed `Shell>` prompt
  and `ver` command; the FAT-disk prompt and canvas keyboard remain unverified;
  see [FIRMWARE.md](FIRMWARE.md).
- Networking, audio, VirtIO GPU and save/restore are not exposed by the host
  API yet.
- The C3 core is a small fixed-size engine (8 machines, 4 backends, 128 queued
  events) designed for the WASM host ABI, not a general-purpose OS kernel.
- Firefox and Safari are not verified for the public SDK in v1.
- Inspector P0 has no UI panel, upload transport or history across reloads;
  on the stock QEMU WASM build the keyboard module is `unsupported`
  (`QEMU_PROBE_UNAVAILABLE`) and cannot emit `pass`/`fail` without a rebuilt
  probe-enabled artifact.
