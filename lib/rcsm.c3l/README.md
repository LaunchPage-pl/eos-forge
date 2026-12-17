# rcsm — reverse CSM firmware interface (C3)

`rcsm` is a small C3 source library that models the **firmware interface** a
reverse Compatibility Support Module would expose: a BIOS boot sector loads a
shim, the shim publishes UEFI-style Boot Services and protocols, and the OS is
handed off through an explicit boot flow.

It is a host-side model compiled into the EOS Forge C3/WASM core. It is **not**
an OVMF image, not a guest bootloader and not a claim that Windows 11 boots on
v86_64. See `docs/RCSM.md` at the repository root for scope and limits.

## Modules

| Module | Purpose |
| --- | --- |
| `rcsm::status` | `EFI_STATUS` values and error-bit semantics |
| `rcsm::guid` | `EFI_GUID` and canonical EDK II protocol identifiers |
| `rcsm::memory` | memory descriptors, map and key generation |
| `rcsm::protocols` | minimal `LocateProtocol()` database |
| `rcsm::capabilities` | backend capability matrix and Windows 11 gate |
| `rcsm::services` | boot/runtime service tables with explicit unsupported stubs |
| `rcsm::shim` | DUET-style boot stage machine |

All symbols live in module `rcsm`, spread across those files. The C3 compiler
treats the files as one module; the table above is documentary.

## Quick use

```c3
import rcsm;

RcsmContext ctx;
rcsm::rcsm_init(&ctx, RcsmBackendKind.V86_64_SEABIOS);

void* volume = null;
EfiStatus status = rcsm::rcsm_locate_protocol(
    &ctx, rcsm::EFI_SIMPLE_FILE_SYSTEM_PROTOCOL_GUID, &volume);
// status == EFI_SUCCESS for the protocol descriptor, whose read_file callback
// is an EFI_UNSUPPORTED stub until a host wires it to the 9p bridge.
```

`rcsm::rcsm_can_boot_windows11(&ctx.caps)` is `false` for the v86_64 template by
design. Capabilities missing from that backend — native UEFI firmware, GOP,
Secure Boot variables, TPM 2.0, runtime services and ACPI — are reported as
absent rather than emulated with placeholder values.

## License

Source written for EOS Forge. Protocol GUID values are numeric identifiers from
TianoCore EDK II headers (BSD-2-Clause-Patent); no EDK II source code is copied
into this library.
