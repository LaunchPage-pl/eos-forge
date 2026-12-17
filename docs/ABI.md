# EOS Forge WASM ABI

All exported functions use 32-bit C integers and UTF-8 strings. Pointers are
addresses in the Emscripten module heap. The C3 source in `src/api.c3` is the
authority; this document is the host contract.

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
| `eos_rcsm_caps() -> uint` | Bitmask of reverse-CSM capabilities available in the C3 core. |
| `eos_rcsm_windows11_ready(bits) -> int` | `1` only when the full Windows 11 firmware capability set is present. |
| `eos_rcsm_status_name(code, out, out_len) -> int` | Writes the EFI status name to `out`; returns the byte count. |

### Reverse-CSM capability contract

The bits below are produced by `lib/rcsm.c3l` and mirrored as `RCSM_CAP` in
`js/eos.js`. For the v86_64 backend only `BIOS_VIDEO`, `BIOS_DISK`,
`BIOS_KEYBOARD` and `FS9P` are set; the rest are deliberately absent.

| Bit | Value | Capability |
| --- | --- | --- |
| 0 | 1 | `BIOS_VIDEO` (INT 10h) |
| 1 | 2 | `BIOS_DISK` (INT 13h) |
| 2 | 4 | `BIOS_KEYBOARD` (INT 16h) |
| 3 | 8 | `FS9P` (guest filesystem bridge) |
| 4 | 16 | `GPT_DISK` |
| 5 | 32 | `GOP_FRAMEBUFFER` |
| 6 | 64 | `OVMF_FIRMWARE` |
| 7 | 128 | `SECURE_BOOT` |
| 8 | 256 | `TPM20` |
| 9 | 512 | `RUNTIME_SERVICES` |
| 10 | 1024 | `ACPI` |

`windows11Ready` requires bits 4..10. It is `false` for v86_64 by design;
see `docs/RCSM.md` for the rationale and the C3 API.

Emscripten exports `_malloc`, `_free`, `UTF8ToString`, `stringToUTF8`,
`addFunction`, `removeFunction`, `HEAPU8` and `HEAPU32` for the host glue.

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
| 1 | `ready` | v86_64 emulator initialized. |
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
`Module.addFunction(fn, signature)`. `js/v86-backend.js` builds this structure
and is the only place that knows the layout.

## Config schema

```json
{
  "version": 1,
  "name": "service-name",
  "backend": "x86_64",
  "memory": 268435456,
  "vga_memory": 8388608,
  "bios": "path/to/seabios.bin",
  "vga_bios": "path/to/vgabios.bin",
  "boot_order": "cdrom",
  "firmware": "bios",
  "filesystem": {
    "basefs": "path/to/basefs.json",
    "baseurl": "path/to/fs-files"
  },
  "bzimage_initrd_from_filesystem": false,
  "devices": { "keyboard": true, "mouse": true },
  "display": { "width": 1024, "height": 768, "depth": 32 },
  "media": [{ "type": "cdrom", "url": "path/to/image.iso" }]
}
```

Required: `version` (must be `1`), `name` (1..63 characters), `backend`
(`x86_64` or `null`), `memory` (power of two, 16 MiB..1 GiB). For `x86_64`,
`bios` and `vga_bios` are required. Optional `vga_memory` must be a power of
two in 1..64 MiB. `boot_order` accepts `auto`, `floppy`, `cdrom` or `hdd`.
Media types: `fda`, `fdb`, `cdrom`, `hda`, `hdb`, `bzimage`, `initrd`,
`multiboot` (at most 8 entries). Unknown top-level keys emit a warning but do
not fail validation.

### Firmware selection

`firmware` accepts `auto` (default) or `bios`, both of which select the
SeaBIOS-compatible path used by v86_64. The value `uefi` is **rejected during
validation** with an explicit error: the vendored v86_64 has no OVMF/UEFI boot
path, so EOS Forge does not pretend to support it. Adding real UEFI would
require an emulator/firmware that can boot OVMF.

### Filesystem bridge (v86_64 9p)

The optional `filesystem` object accepts exactly one of these forms:

- `basefs` + `baseurl` — a v86 JSON filesystem manifest and the directory that
  stores its content-addressed blobs. Paths are resolved relative to the config
  file, like media and BIOS paths.
- `proxy_url` — a 9p proxy supplied by the host runtime.

`bzimage_initrd_from_filesystem` may only be `true` when `basefs` is present.

The JS host exposes the loaded 9p filesystem as:

```js
const bytes = await vm.fs.read('/etc/hostname')       // Uint8Array
const text = await vm.fs.readText('/etc/hostname')    // string
```

Calls made before `vm.run()` or without a configured filesystem throw a clear
error; they never return an empty mock payload.
