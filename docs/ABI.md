# EOS Forge WASM ABI

All exported functions use 32-bit C integers and UTF-8 strings. Pointers are
addresses in the Emscripten module heap. The C3 source in `src/api.c3` is the
authority; this document is the host contract.

There are **three distinct config schemas**:

- the **internal core config** below (`version: 1`, snake_case keys) is passed
  to `eos_config_validate()` / `eos_machine_create()`. The Forge SDK builds it
  internally from a validated manifest and forces all engine/WASM paths to
  the SDK's `/machine/` origin;
- the **public vNext manifest schema** `forge-manifest/v1` (camelCase keys) is
  what websites and published `/systems/*.json` files use with `/forge.js`.
  Its canonical machine-readable form is
  [`systems/manifest.schema.json`](../systems/manifest.schema.json), and it is
  documented in the [public SDK docs](index.html#custom);
- the **legacy compatibility schema** `forge-system/v1` is kept only for
  `/forge.legacy.js` (`js/forge-runtime.js`) and
  [`systems/schema.json`](../systems/schema.json). It is rejected by the vNext
  SDK with a migration error.

The P0 `Forge.diagnostics` layer is additive: it observes the keyboard path from
JS/native probes and does not add or change any WASM export in this ABI. See
[INSPECTOR.md](INSPECTOR.md) and [native-probe-abi.md](native-probe-abi.md).

## Exported functions

| Function | Description |
| --- | --- |
| `eos_version()` | ABI version, currently `1`. |
| `eos_config_validate(json, len, err, err_len)` | `0` on success, `-1` on failure; writes an error string to `err`. |
| `eos_machine_create(json, len, err, err_len)` | Returns a machine handle (`1..8`) or `-1`. |
| `eos_machine_destroy(handle)` | Releases the machine slot. |
| `eos_machine_set_backend(handle, backend_id)` | Attaches a registered backend before start or after stop. |
| `eos_machine_state(handle)` | Returns a state code, or `-1` for an unknown handle. |
| `eos_machine_start/pause/resume/stop/tick(handle)` | Lifecycle operations; `0` on success. |
| `eos_backend_register(name, name_len, vtable)` | Registers or updates a backend; returns its id (`1..4`). |
| `eos_backend_count()` | Number of registered backends. |
| `eos_event_count()` | Number of queued events. |
| `eos_event_pop(out, out_len)` | Writes one `type|code|message` record; returns `1` or `0`. |
| `eos_event_emit(type, code, msg, len)` | Emits an event from the host. |
| `eos_display_attach(handle, width, height, depth)` | Reports a mounted display. |
| `eos_input_key(handle, code, down)` | Sends a key scancode to the backend. |
| `eos_input_mouse(handle, dx, dy, buttons)` | Sends relative mouse input to the backend. |

Emscripten exports `_malloc`, `_free`, `UTF8ToString`, `stringToUTF8`,
`addFunction`, `removeFunction`, `HEAP8` and `HEAP32` for the host glue.

## Machine states

| Code | Name |
| --- | --- |
| 0 | `NEW` (internal) |
| 1 | `READY` |
| 2 | `RUNNING` |
| 3 | `PAUSED` |
| 4 | `STOPPED` |
| 5 | `ERROR` |

`eos_machine_state()` returns `-1` when the handle is invalid or destroyed.
`machine_create()` puts a new machine in `READY` (`1`).

## Event types

| Code | JS name | Meaning |
| --- | --- | --- |
| 1 | `ready` | Emulator initialized. |
| 2 | `warning` | Validation or runtime warning. |
| 3 | `error` | Initialization, download or backend error. |
| 4 | `state` | Machine lifecycle change; `code` is the state. |
| 5 | `boot` | Guest execution started. |
| 6 | `display` | Display attached; `code` is unused. |
| 7 | `input` | Key input forwarded; `code` is the scancode. |
| 8 | `backend` | Backend registered or attached; `code` is the backend id. |
| 9 | `serial` | One byte from emulated COM1; `code` is the byte value. |

Messages are at most 159 bytes in the core event ring. The queue keeps the
newest 128 events.

## Backend vtable

`eos_backend_register` receives a 76-byte structure. All fields are 32-bit:

| Offset | Field |
| --- | --- |
| 0 | `id` (ignored on registration; the core assigns it) |
| 4..35 | `name`, NUL-padded, max 31 bytes plus terminator |
| 36 | `init(handle) -> int` |
| 40 | `start(handle) -> int` |
| 44 | `pause(handle) -> int` |
| 48 | `resume(handle) -> int` |
| 52 | `stop(handle) -> int` |
| 56 | `destroy(handle) -> int` |
| 60 | `tick(handle) -> int` |
| 64 | `set_display(handle, width, height, depth) -> int` |
| 68 | `key(handle, code, down) -> int` |
| 72 | `mouse(handle, dx, dy, buttons) -> int` |

Function fields are WebAssembly table indices created with
`Module.addFunction(fn, signature)`. `js/qemu-backend.js` builds this structure
and is the only place that knows the layout.

## Config schema

```json
{
  "version": 1,
  "name": "service-name",
  "memory": 268435456,
  "vga_memory": 8388608,
  "qemu_wasm": "path/to/qemu-system-x86_64.wasm",
  "qemu_js": "path/to/qemu-system-x86_64.js",
  "bios": "path/to/seabios.bin",
  "vga_bios": "path/to/vgabios.bin",
  "boot_order": "auto",
  "kernel": "path/to/bzImage",
  "initrd": "path/to/initrd",
  "cmdline": "console=ttyS0 root=/dev/vda",
  "firmware": "bios",
  "filesystem": {
    "basefs": "path/to/basefs.json",
    "baseurl": "path/to/fs-files"
  },
  "bzimage_initrd_from_filesystem": false,
  "devices": { "keyboard": true, "mouse": true },
  "display": { "width": 1024, "height": 768, "depth": 32 },
  "media": [{ "type": "hda", "url": "path/to/rootfs.bin" }]
}
```

In the public `forge-manifest/v1` manifest (and the legacy `forge-system/v1`
config), `display.backend` is also accepted: `"sdl"` (default) enables the SDL2
canvas framebuffer, and `"none"` disables the canvas backend for a serial-only
guest (serial console only). The internal core config above has no
`display.backend` field.

The development host API boots headless with `-nographic`, so guest output
arrives through `serial` events. The published SDK artifact is built with
`QEMU_WASM_SDL=1` and can render a real framebuffer into a `<canvas>` via
`vm.display.mount(canvas)`; that path does not change this ABI.

Required: `version` (must be `1`), `name` (1..63 characters), `memory`
(power of two, 16 MiB..1 GiB). `qemu_wasm` and `qemu_js` are **optional**: when
present they must be strings, but a host SDK may supply the artifact paths
instead (the public Forge SDK always does, from `/machine/`). Optional
`vga_memory` must be a power of two in 1..64 MiB. `boot_order` accepts `auto`,
`floppy`, `cdrom` or `hdd`.
Media types: `fda`, `fdb`, `cdrom`, `hda`, `hdb`, `bzimage`, `initrd`,
`multiboot` (at most 8 entries). Unknown top-level keys emit a warning but do
not fail validation. The optional `comment` string is explicitly accepted for
human notes in example configs and produces no warning.

The public `forge-manifest/v1` manifest schema (and the legacy `forge-system/v1`
schema) is stricter: unknown keys are rejected, URLs must be HTTPS (loopback
HTTP allowed), `firmware` accepts `bios` or `uefi`, and resource downloads are
size-bounded. A manifest without a boot source is accepted only as an
unbootable template whose `name` ends with `-template`; `Forge.validateManifest`
allows it, `Forge.create` rejects it with a clear error, and `template: true`
is always rejected.

### Firmware selection

`firmware` accepts `auto` (default) or `bios`, both of which select the
SeaBIOS-compatible path. The value `uefi` requires a `uefi_rom` path (Das
U-Boot ROM, the only UEFI firmware, passed to QEMU with `-bios`); without it
validation fails with an explicit error. OVMF pflash was removed: the old
`ovmf_code` + `ovmf_vars` pair and the public OVMF fields (`uefi.backend:
"ovmf"`, `uefi.code`/`uefi.vars`, `ovmfCode`/`ovmfVars`) are rejected by the
validators with `OVMF backend removed; use firmware:"uefi" with uefi.rom`. The QFW serial
path has a confirmed `Shell>` prompt and a working `ver` command; the FAT-disk
path and canvas keyboard input are not yet verified; see
[FIRMWARE.md](FIRMWARE.md).

### Filesystem bridge (9p) — validator only

The optional `filesystem` object is **accepted by the C3 validator** in exactly
one of these forms:

- `basefs` + `baseurl` — a JSON filesystem manifest and the directory that
  stores its content-addressed blobs. Paths are resolved relative to the config
  file, like media and BIOS paths.
- `proxy_url` — a 9p proxy supplied by the host runtime.

`bzimage_initrd_from_filesystem` may only be `true` when `basefs` is present.

**No 9p/virtfs bridge is implemented by the QEMU WASM adapter.** These keys do
not give the guest a readable filesystem through Forge.

### Filesystem access (staged assets vs guest FS)

**Staged runtime assets (`/pack/...`)** are files injected into the Emscripten
runtime before boot (kernel, initrd, BIOS, media). The JS host reads them with
`vm.fs.read()` / `vm.fs.readText()`; the public SDK exposes the same capability
as `vm.fs.readStagedAsset()`:

```js
const bytes = await vm.fs.readStagedAsset('/pack/bzImage'); // Uint8Array
```

**Guest filesystem (opt-in serial bridge)** is separate from `/pack`. The vNext
SDK exposes `vm.fs.ping()`, `vm.fs.readdir(path)` and `vm.fs.getFile(path)`, but
reads work only after a PING/PONG handshake with the guest driver over the
existing ttyS0 serial channel (no 9p, no QEMU rebuild, no auto-write to COM1).

- **Before a successful PING:** `vm.fs.capabilities` is
  `{ guestFilesystem:false, readdir:false, getFile:false, stagedRuntimeAssets:true }`.
  `vm.fs.readdir(path)` / `vm.fs.getFile(path)` reject with
  `ForgeUnsupportedError` and the exact message
  `Guest Driver not found. Install here: /driver/linux-x64.sh` (the SDK prefixes
  it with `vm.fs.<method> is not supported: `). This check runs before path
  validation, so it also applies to `""` and `readdir()` with no argument. No
  files are faked.
- **After a successful PING:** `vm.fs.ping()` resolves on a matching `pong`
  frame, capabilities switch to `guestFilesystem/readdir/getFile: true`, and the
  SDK emits `fs.capabilities`. PING can be repeated after a late driver install
  without reloading the VM. Results come only from guest agent response frames.
- **API (vNext):** `readdir(path)` resolves to `{ entries: Array<{name,type,size}>, path }`;
  `getFile(path)` resolves to `{ data: Uint8Array, size, truncated, path }`.
  Paths are relative to the guest root; `/` means root and absolute paths such as
  `/etc` and `/etc/os-release` are accepted (the host strips the leading `/`).
- **Limits / validation:** host rejects empty paths, paths over 4096 characters
  (`path too long`), and paths containing `\0`, newline or `..` with
  `ForgeConfigError`; only one request may be in flight
  (`previous request in progress`). The agent enforces max 500 directory entries
  and max 1 MiB file reads (`file too large`), and reports `invalid path`,
  `not found`, `permission denied` or `not a directory`. Host timeouts are 10 s
  for LIST/READ and 5 s for PING.
- **Frames and C agent:** binary `FORG` v1 frames
  `[MAGIC:4 "FORG"][VERSION:2=1][SEQ:4][LENGTH:4][CRC32:4][PAYLOAD:LENGTH]`,
  big-endian, CRC32 IEEE over header bytes 0..13 plus JSON payload (max 1 MiB).
  Payload types are `ping`/`list`/`read`, answered with `pong`/`list_response`/
  `read_response`. The host sends each frame as a raw `Uint8Array` through the
  `serial.send` RPC, and the worker passes binary views directly to
  `vm.sendText`; UTF-8 text encoding would expand frame bytes `>= 0x80` (in the
  CRC) and break framing. The in-guest agent is a **static C binary**
  (`scripts/guest-fs-agent.c`, compiled with `gcc -static -O2` in the
  `rootfs-dev` stage by `scripts/fetch-qemu-assets.sh`) installed at
  `/usr/sbin/eos-fs-agent`; a shell script cannot hold the NUL bytes in the FORG
  header. `rcS` starts it on `/dev/ttyS0` without `nohup`, with stderr to
  `/tmp/eos-fs-agent.log`. It sets raw 115200 serial mode, resolves paths with
  `openat`/`O_NOFOLLOW` relative to `/` (blocking symlink escape), and answers
  only valid request frames; it never auto-types.
- **Driver and image:** the installer is published as `/driver/linux-x64.sh`
  (repo: `driver/linux-x64.sh`, checksum: `driver/linux-x64.sh.sha256`,
  SHA256 `5ae014324683ba94510cbbb9fecbb89a33e26a6a40fcb580fa5abc1c6dc53cf5`).
  The guest image revision is `linux-guest-fs-v8` (dist `rootfs.bin` SHA256
  `7b087270074456335c4c3d127a2a9fbe6e0605cd2097e7cda2cb8a47df8a5e2d`).

`vm.fs.readStagedAsset()` remains the way to read staged `/pack/...` runtime
files; it does not read files from inside the running guest.
