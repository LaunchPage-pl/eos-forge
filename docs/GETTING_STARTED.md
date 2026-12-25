# Getting started

## Quick path

```bash
npm run qemu-assets     # one time: QEMU WASM + guest (Docker + network)
npm run firmware        # one time: U-Boot ROMs, EFI Shell + FAT images (Docker + network)
npm run build           # C3 → build/eos-forge.wasm + build/eos-forge.cjs
npm test                # host, SDK and Inspector tests (63/63 Node tests reported)
npm run test:inspector  # build dist/ + Inspector tests only
npm run build:dist      # publishable dist/ directory (SDK + /machine/ + /systems/)
npm run serve:dist      # local dist/ server with COOP/COEP + WASM MIME type
npm run debug           # build + HTTP server for the example (COOP/COEP)
```

`npm run fixture` builds the legacy `tests/fixtures/boot.flp` used by
`npm test`; it is not needed to run `examples/basic`.

## How to run on Windows (WSL + Git Bash)

The WASM build runs in WSL (you need `c3c` and `emcc`), and the HTTP server can
run on Windows.

1. **Pull changes** (in the repository directory):
   ```powershell
   git pull
   ```

2. **Build WASM** (WSL, repository directory):
   ```bash
   npm run build
   ```
   Requires C3C (`~/.c3/c3c`) and Emscripten (`emcc` on PATH).
   `scripts/build.sh` adds `~/.c3` to PATH automatically.

3. **Fetch the QEMU WASM artifacts and guest** (once, requires Docker + network):
   ```bash
   npm run qemu-assets
   ```
   Files land in `vendor/qemu_wasm/` (not committed):
   - `qemu-system-x86_64.{wasm,js,worker.js}` — the emulator,
   - `pc-bios/` — SeaBIOS and VGA BIOS,
   - `guest/bzImage` and `guest/rootfs.bin` — the small BusyBox Linux used by the example.

   The script skips artifacts that are already built; force a rebuild with
   `FORCE=1 npm run qemu-assets`.

   Then build the firmware assets (once, requires Docker + network):
   ```bash
   npm run firmware
   ```
   This builds `u-boot-x86_64.rom`, downloads and stages `shellx64.efi`, creates
   the FAT disk images and generates `u-boot-x86_64-qfwprobe.rom` plus
   `shellx64-bzimage.bin` under `vendor/qemu_wasm/firmware/`. All inputs are
   SHA256-verified; no manual artifact copying is needed.

4. **No manual guest image preparation is needed** — `examples/basic/config.json`
   points at `vendor/qemu_wasm/guest/` generated in step 3.

5. **Start the HTTP server** (Windows, in the repository directory):

   PowerShell (simplest on Windows):
   ```powershell
   npm run debug:win
   ```

   Git Bash:
   ```bash
   npm run debug
   ```

   If port 8080 is busy (PowerShell):
   ```powershell
   $env:PORT="8081"; npm run debug:win
   ```

   You can also run `python3 scripts/serve.py --port 8080 --bind 127.0.0.1`
   manually. We use our own server because QEMU WASM requires the
   `Cross-Origin-Opener-Policy` and `Cross-Origin-Embedder-Policy` headers
   (SharedArrayBuffer). A plain `python -m http.server` does not send them and
   results in a black screen.

6. **Open in a browser**:
   - Public SDK canvas demo: `http://localhost:8080/examples/forge/`
   - Headless development example: `http://localhost:8080/examples/basic/index.html`

Notes:
- After changes in JS/C3, do a hard refresh (`Ctrl+F5`) so the browser does not
  use a cached file.
- `npm run debug` builds, creates fixtures and starts the server. If the build
  is already done, set `SKIP_BUILD=1`.

```mermaid
flowchart LR
    BUILD["npm run build"] --> FIXTURE["npm run fixture"]
    FIXTURE --> TEST["npm test"]
    TEST --> DEBUG["npm run debug"]
    DEBUG --> URL["127.0.0.1:8080/examples/forge/ (SDK demo)"]
    DEBUG --> BASIC["127.0.0.1:8080/examples/basic/index.html (headless)"]

    classDef cmd fill:#e3f2fd,stroke:#1565c0,color:#0d47a1
    classDef out fill:#e8f5e9,stroke:#2e7d32,color:#1b5e20
    class BUILD,FIXTURE,TEST,DEBUG cmd
    class URL,BASIC out
```

## Minimal code

Import from the repository root (as in the README):

```js
import { eos } from './eos.js'

const vm = await eos.load({
    config: './examples/basic/config.json',
    engine: './build/eos-forge.wasm'
})

vm.event('ready', e => console.log('ready:', e.msg))
vm.event('warning', e => console.warn('[WARN]', e.msg))
vm.event('error', e => console.error('[ERROR]', e.msg))
vm.event('serial', e => process.stdout.write(e.msg))

await vm.run()
```

`engine` can be omitted — the API defaults to `build/eos-forge.wasm`.

## Configuration

Minimal configuration:

```json
{
  "version": 1,
  "name": "basic-qemu",
  "memory": 134217728,
  "qemu_wasm": "../../vendor/qemu_wasm/qemu-system-x86_64.wasm",
  "qemu_js": "../../vendor/qemu_wasm/qemu-system-x86_64.js",
  "bios": "../../vendor/qemu_wasm/pc-bios/bios-256k.bin",
  "vga_bios": "../../vendor/qemu_wasm/pc-bios/vgabios-stdvga.bin",
  "boot_order": "auto",
  "kernel": "../../vendor/qemu_wasm/guest/bzImage",
  "cmdline": "earlyprintk=ttyS0,115200n8 console=ttyS0,115200n8 root=/dev/vda rootwait ro loglevel=7",
  "media": [{ "type": "hda", "url": "../../vendor/qemu_wasm/guest/rootfs.bin" }]
}
```

Paths in `bios`, `vga_bios`, `kernel` and `media[].url` are resolved relative to
the configuration file. Full schema: [ABI.md](ABI.md#config-schema).

Ready-made configuration:

- `examples/basic/config.json` — the basic QEMU WASM example.

For EFI Shell, use the U-Boot UEFI path described in [FIRMWARE.md](FIRMWARE.md):
`firmware: "uefi"` with `uefi.rom`. Das U-Boot is the only UEFI backend; OVMF
pflash (`uefi.backend: "ovmf"`, `uefi.code`/`uefi.vars`, `ovmfCode`/`ovmfVars`)
was removed and is rejected with a migration error. The QFW serial path
(`systems/efi-shell-uboot-qfw-probe.json`) has a confirmed `Shell>` prompt and
a real `ver` command in the browser. The FAT-disk prompt and keyboard input
from a mounted canvas to the guest PS/2 driver are **not yet verified**.

### Reading files from JS (staged assets vs guest filesystem)

`vm.fs.read()` / `vm.fs.readText()` in the host read files **injected into the
Emscripten filesystem** before start (kernel, initrd, BIOS, media), not files
from inside the running guest:

```js
const data = await vm.fs.readStagedAsset('/pack/bzImage'); // Uint8Array
```

`vm.fs.readStagedAsset()` is the staged-runtime path (`/pack/...`).

`vm.fs.readdir(path)` and `vm.fs.getFile(path)` are the guest-filesystem path.
They work only after a PING/PONG handshake with the in-guest driver over the
existing ttyS0 serial channel (opt-in, no 9p). Before that they reject with
`ForgeUnsupportedError`: `Guest Driver not found. Install here: /driver/linux-x64.sh`.
Install/run the driver inside the guest from `/driver/linux-x64.sh` (checksum
`driver/linux-x64.sh.sha256`, SHA256
`5ae014324683ba94510cbbb9fecbb89a33e26a6a40fcb580fa5abc1c6dc53cf5`). The
guest is a static C agent (`scripts/guest-fs-agent.c`, compiled into the rootfs
as `/usr/sbin/eos-fs-agent` and started by `rcS` on `/dev/ttyS0` with stderr to
`/tmp/eos-fs-agent.log`); the binary form is required because the `FORG` frame
header contains NUL bytes that a shell script cannot hold.

```js
await vm.fs.ping();                          // resolves on matching PONG
const dir = await vm.fs.readdir('/etc');     // { entries:[{name,type,size}], path }
const f = await vm.fs.getFile('/etc/os-release'); // { data:Uint8Array, size, truncated, path }
```

After PING, `vm.fs.capabilities` becomes
`guestFilesystem/readdir/getFile: true` and `fs.capabilities` is emitted; PING
can be repeated after a late driver install without reloading the VM.

Limits/validation: `/` is root and absolute paths are accepted (leading `/` is
stripped before sending); path must be non-empty, at most 4096 characters, with
no `\0`/newline/`..`; one request in flight; max 500 directory entries; max 1 MiB
file read; host timeout 10 s for requests and 5 s for PING. The
`config.filesystem` keys (`basefs`/`baseurl`, `proxy_url`) are accepted by the
C3 validator, but the QEMU backend still does not implement 9p/virtfs.

Create a custom manifest JSON for the public SDK using the `forge-manifest/v1`
schema ([`systems/manifest.schema.json`](../systems/manifest.schema.json),
[documentation](index.html#custom)). Copy one of the published
`/systems/*.json` manifests or write a manifest with a boot source (`kernel`,
non-empty `media`, or `firmware: "uefi"` with `uefi.rom`). Do not add `engine`
or `template`; `Forge.validateManifest()` checks it with the same vNext
validator as `Forge.create()`. The legacy `forge-system/v1` schema
([`systems/schema.json`](../systems/schema.json)) remains only for the
`/forge.legacy.js` compatibility entry point.

## What you should see

`examples/basic/` runs QEMU headless (`-nographic`), so instead of a canvas you
see a serial terminal. After a moment, `<pre id="terminal">` shows kernel boot
output, for example:

```text
[    0.000000] Linux version 6.1.0 ...
...
Welcome to Alpine Linux / BusyBox
```

That is proof that the guest really booted. (Integration tests still check the
`EOS FORGE BOOT OK` message from `tests/fixtures/boot.asm` through `serial`
events.)

## Inspector (P0)

`Forge.diagnostics` is an additive, read-only diagnostics layer for keyboard
path investigation; it does not change the guest or the `Forge.create()` flow.
Use `npm run test:inspector` to build `dist/` and run the Inspector tests, or
`npm test` for the full host/SDK/Inspector suite (63/63 Node tests reported).
The static `devtools.js` bootstrap can be pasted into a running page's DevTools
console without loading extra WASM.

**Status:** the Node tests pass, but the full keyboard end-to-end chain
(`DOM → Emscripten → QEMU input → PS/2 → IRQ`, finding `KEY_PATH_OBSERVED`) is
**not yet verified**. The stock QEMU WASM build has no native probe, so the
keyboard module reports `unsupported` and cannot emit `pass`/`fail`. See
[INSPECTOR.md](INSPECTOR.md) and [native-probe-abi.md](native-probe-abi.md).

## Troubleshooting

| Symptom | Fix |
| --- | --- |
| `emcc not found` | Install Emscripten or source `emsdk_env.sh`. |
| `nasm not found` | Install NASM; `boot.asm` is assembly, not JS. |
| `boot.flp missing` | Run `npm run fixture`. The file is generated and ignored by Git. |
| Black screen / no log | Make sure the server sends COOP/COEP (`scripts/serve.py`, i.e. `npm run debug:win` / `npm run debug`), not a plain `python -m http.server`. `SharedArrayBuffer` must be available in the console. |
| `cannot fetch .../guest/bzImage` | Run `npm run qemu-assets` — it builds the guest kernel and rootfs. |
| `qemu.wasm download error` | Run `npm run qemu-assets` to fetch the QEMU WASM artifacts. |
| No events | Register `vm.event(...)` before `vm.run()`; earlier events are buffered in the host. |
| `eos.fs.read: filesystem is not available` | `filesystem` keys do not enable 9p in the QEMU backend. `vm.fs.readStagedAsset()` reads only staged runtime files (`/pack/...`). |
| `ForgeUnsupportedError: Guest Driver not found. Install here: /driver/linux-x64.sh` | The guest FS driver is not running/handshaken. Install and run `/driver/linux-x64.sh` inside the guest (checksum `driver/linux-x64.sh.sha256`); after PING, `vm.fs.capabilities.guestFilesystem` becomes `true`. |
| `ForgeUnsupportedError: vm.fs.getFile ...` | For staged assets use `vm.fs.readStagedAsset()`. For guest files, install the guest driver and wait for the PING/`fs.capabilities` handshake. |
| `Manifest "...-template" is an unbootable template and cannot be started` | `freebsd.json` / `windows.json` are unbootable templates (their `name` ends with `-template` and they have no boot source). Copy the file, add your own boot source (`kernel`, non-empty `media`, or `firmware: "uefi"` + `uefi.rom`) and remove the `-template` suffix from `name`. `"template": true` is rejected in vNext. |
| `Manifest contains unknown key "..."` / `unknown keys are not allowed` | The public `forge-manifest/v1` (and legacy `forge-system/v1`) schema is strict — remove keys from the internal C3 config (`qemu_wasm`, `bios`, `engine`, …). |

## Related documents

- [ARCHITECTURE.md](ARCHITECTURE.md) — layer, sequence and state diagrams.
- [IMPLEMENTATION.md](IMPLEMENTATION.md) — what is implemented and where.
- [ABI.md](ABI.md) — WASM contract and configuration schemas.
- [INSPECTOR.md](INSPECTOR.md) — `Forge.diagnostics`, keyboard probe, privacy, limits (P0).
- [native-probe-abi.md](native-probe-abi.md) — optional native probe build and provenance.
- [index.html](index.html) — public SDK documentation (`Forge.create`, events, systems).
- [DEPLOYMENT.md](DEPLOYMENT.md) — building and hosting `dist/`.
- [LICENSES.md](LICENSES.md) — license summary; canonical notice: [THIRD-PARTY.md](../THIRD-PARTY.md).
