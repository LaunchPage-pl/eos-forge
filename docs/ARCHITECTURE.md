# EOS Forge architecture

EOS Forge is split into layers so that the core stays small, deterministic and
testable natively, while all environment dependencies (browser, filesystem,
emulator) live in the JS host. Above the host sits the public Forge SDK - a
static JS file published at `/forge.js`, `/forge.global.js` and `/forge.esm.js`
that isolates the application from the internal ABI and enforces the
`forge-manifest/v1` manifest schema. The legacy `/forge.legacy.js`
compatibility entry point keeps the older `forge-system/v1` schema.

QEMU WASM is the **only** backend: there is no backend selection and no built-in
emulator. The development host API is headless (`-nographic`) — the
`examples/basic` example shows guest serial output in a `<pre>` — but the public
Forge SDK can mount a real SDL2 `<canvas>` framebuffer with
`vm.display.mount(canvas)` (`examples/forge`). Keyboard delivery from that canvas
into the guest PS/2 path is not yet verified end-to-end.

For EFI Shell, the only UEFI firmware is Das U-Boot, loaded as a ROM through
`-bios` via `firmware: "uefi"` and `uefi.rom`; OVMF pflash was removed. The storage-free
QFW **serial** path has a confirmed `Shell>` prompt and a working `ver` command.
The FAT-disk path and interactive keyboard input on the canvas remain unverified;
see [FIRMWARE.md](FIRMWARE.md).

## Layer map

```mermaid
flowchart LR
    subgraph USER["User"]
        APP["Application / CLI"]
        BROWSER["Browser"]
    end

    subgraph SDK["Public Forge SDK"]
        FORGE["forge.js / forge.global.js<br/>Forge.create + vm.*"]
        SCHEMA["forge-manifest/v1<br/>validation + limits"]
        DIAG["Forge.diagnostics<br/>keyboard probe (P0)"]
        DEVTOOLS["devtools.js<br/>static DevTools bootstrap"]
    end

    subgraph HOST["Host API — JavaScript"]
        ENTRY["eos.js<br/>load / event / run"]
        ADAPTER["qemu-backend.js<br/>vtable adapter"]
        MODULE["qemu-wasm-module.js<br/>FS + argv + PTY"]
        FSAPI["vm.fs<br/>read / readText"]
        TERM["pre#terminal<br/>serial → text"]
    end

    subgraph CORE["Core — C3 compiled to WASM"]
        ABI["api.c3<br/>C exports"]
        CONFIG["config.c3<br/>JSON validation"]
        MACHINE["machine.c3<br/>lifecycle"]
        BACKEND["backend.c3<br/>backend registry"]
        EVENTS["events.c3<br/>event queue"]
    end

    subgraph GUEST["Guest environment"]
        KERNEL["bzImage (Linux)"]
        ROOTFS["rootfs.bin (BusyBox)"]
        BIOS["SeaBIOS / VGABIOS"]
    end

    APP --> FORGE
    BROWSER --> FORGE
    BROWSER -. "DevTools console" .-> DEVTOOLS
    DEVTOOLS -. "wraps" .-> DIAG
    DIAG -. "observes" .-> FORGE
    FORGE --> SCHEMA
    SCHEMA -->|"configText + /machine/ paths"| ENTRY
    ENTRY -->|"eos_config_validate / eos_machine_*"| ABI
    ABI --> CONFIG
    ABI --> MACHINE
    MACHINE --> BACKEND
    MACHINE --> EVENTS
    ENTRY --> ADAPTER
    ADAPTER -->|"eos_backend_register + vtable"| ABI
    ADAPTER --> MODULE
    MODULE -->|"Emscripten FS + arguments"| GUEST
    KERNEL --> MODULE
    ROOTFS --> MODULE
    BIOS --> MODULE
    EVENTS -. "eos_event_pop()" .-> ENTRY
    MODULE -. "serial0-output-byte → EVENT.SERIAL" .-> ENTRY
    ENTRY -. "event callbacks" .-> TERM
    FSAPI -. "read_file()" .-> ADAPTER

    classDef core fill:#e8f5e9,stroke:#2e7d32,color:#1b5e20
    classDef host fill:#e3f2fd,stroke:#1565c0,color:#0d47a1
    classDef guest fill:#f3e5f5,stroke:#6a1b9a,color:#4a148c
    classDef user fill:#eceff1,stroke:#455a64,color:#263238

    class ABI,CONFIG,MACHINE,BACKEND,EVENTS core
    class ENTRY,ADAPTER,MODULE,FSAPI,TERM host
    class KERNEL,ROOTFS,BIOS guest
    class APP,BROWSER user
```

## `load()` and `run()` flow

```mermaid
sequenceDiagram
    autonumber
    participant App as Application
    participant Host as eos.js
    participant Core as C3 / WASM
    participant QEMU as QEMU WASM
    participant Guest as Guest

    App->>Host: eos.load(config, engine)
    Host->>Core: eos_config_validate()
    Host->>Core: eos_machine_create()
    Core-->>Host: handle + READY/STATE events
    App->>Host: vm.event("serial" | "ready" | "error" | ...)
    App->>Host: vm.run()
    Host->>Core: eos_backend_register() / set_backend() / start()
    Host->>QEMU: init() → Emscripten module + preRun (FS)
    QEMU->>Guest: -kernel /pack/bzImage + -drive /pack/*.img
    Guest-->>QEMU: console bytes on COM1
    QEMU-->>Host: PTY.write → serial0-output-byte
    Host->>Core: eos_event_emit(SERIAL, ...)
    Core-->>Host: eos_event_pop()
    Host-->>App: event("serial") callback → pre#terminal
```

The host initializes the emulator in `backend.init()` — it does not wait for
`readyPromise`, because that signal is emitted only after the QEMU module has
actually loaded.

`qemu-wasm-module.js` fetches the assets (kernel, rootfs, BIOS) with `fetch()`,
writes them into the Emscripten virtual filesystem in `preRun`, and passes
`/pack/...` paths to QEMU. This avoids `file_packager` and a `.data` bundle. A
missing `Module.pty` is replaced with a minimal shim that redirects guest console
output to `serial` events.

## Machine lifecycle

```mermaid
stateDiagram-v2
    [*] --> READY: eos_machine_create
    READY --> RUNNING: vm.run()
    RUNNING --> PAUSED: vm.pause()
    PAUSED --> RUNNING: vm.resume()
    RUNNING --> STOPPED: vm.stop()
    PAUSED --> STOPPED: vm.stop()
    STOPPED --> RUNNING: vm.run()
    READY --> ERROR: startup error
    RUNNING --> ERROR: backend error
    ERROR --> STOPPED: vm.stop()
    STOPPED --> [*]: vm.destroy()
    READY --> [*]: vm.destroy()
```

Numeric state and event codes are described in [ABI.md](ABI.md).

## End-to-end test

```mermaid
flowchart LR
    SRC["src/*.c3"] --> EMSDK["c3c + emcc"]
    EMSDK --> WASM["build/eos-forge.wasm"]
    MOCK["tests/fixtures/mock-qemu-module.mjs"] --> TEST["tests/host.test.mjs"]
    WASM --> TEST
    SDK["js/forge-runtime.js"] --> BUILD["scripts/build-sdk.mjs → dist/"]
    BUILD --> SDKTEST["tests/forge.test.mjs"]
    BUILD --> INSPECTORTEST["tests/inspector.test.mjs"]
    TEST --> RESULT["npm test: host + SDK + Inspector"]
    SDKTEST --> RESULT
    INSPECTORTEST --> RESULT
    RESULT --> TOTAL["63/63 Node tests reported"]
    ASM["tests/fixtures/boot.asm"] --> NASM["nasm -f bin"]
    NASM --> FLP["tests/fixtures/boot.flp (legacy)"]

    classDef source fill:#e8f5e9,stroke:#2e7d32
    classDef artifact fill:#e3f2fd,stroke:#1565c0
    classDef result fill:#fff3e0,stroke:#ef6c00
    class SRC,MOCK,ASM,SDK,BUILD,SDKTEST,INSPECTORTEST source
    class WASM,FLP artifact
    class TEST,RESULT,TOTAL result
```

Host tests use an emulator mock, so the full ABI lifecycle can be tested in Node
without WebAssembly threads and `SharedArrayBuffer`. Real guest boot is verified
manually in the browser with `npm run debug:win` / `npm run debug`; the Inspector
Node suite (`npm run test:inspector`) passes, but the full keyboard end-to-end
chain remains unverified (see [INSPECTOR.md](INSPECTOR.md)).

## Why this split

- **C3 core** never touches the DOM or the filesystem, so it also runs natively
  in unit tests.
- **JS host** translates the outside world into a stable WASM ABI: it loads
  files, registers the backend and polls the event queue.
- **QEMU WASM backend** (requires `npm run qemu-assets`) provides real x86_64
  virtualization through QEMU compiled to WebAssembly. It needs a server with
  COOP/COEP headers (`scripts/serve.py`) so `SharedArrayBuffer` works.
- **Event queue** decouples fast emulator events from JS callbacks, so events
  emitted by `load()` are not lost before listeners are registered.

`vm.fs.read()` / `vm.fs.readText()` (in the SDK: `vm.fs.readStagedAsset()`) read
**only files injected into the Emscripten runtime**, not the guest filesystem.
Public `vm.fs.readdir()` / `vm.fs.getFile()` always reject with
`ForgeUnsupportedError` — the QEMU backend does not implement 9p. See
[ABI.md](ABI.md#filesystem-bridge-9p--validator-only).

See also: [IMPLEMENTATION.md](IMPLEMENTATION.md), [GETTING_STARTED.md](GETTING_STARTED.md), [ABI.md](ABI.md), [INSPECTOR.md](INSPECTOR.md), [native-probe-abi.md](native-probe-abi.md), [public SDK documentation](index.html).
