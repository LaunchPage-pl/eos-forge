# Forge (EOS Forge)

**Forge — Launch machine on your page for free.**<br>
Website: <https://forge.launchpage.pl>

Forge is a browser-based machine virtualization platform. The server is
static-only: it serves files, and all emulation happens locally in the user's
browser using WebAssembly. This repository contains the EOS Forge C3/WASM core,
the JavaScript host API, the QEMU WASM integration, the public Forge SDK, the
static manifest JSON files, and English HTML documentation.

## Public URL layout

The static output of `npm run build:dist` deploys to this structure:

```text
https://forge.launchpage.pl/
├── forge.js              ES module -> default export + window.Forge
├── forge.global.js       classic script -> window.Forge
├── forge.esm.js          compatibility alias of forge.js
├── devtools.js           static DevTools bootstrap for Forge.diagnostics
├── machine/
│   ├── eos.wasm          EOS Forge core (GPL-3.0)
│   ├── eos.js, eos.cjs   core glue
│   ├── qemu.wasm         QEMU engine (GPLv2, separate component)
│   ├── qemu.js, qemu.worker.js
│   ├── pc-bios/, guest/  SeaBIOS/VGABIOS and the generated Linux guest
│   ├── firmware/         U-Boot ROMs and EFI Shell assets
│   └── inspector-provenance.json   optional native probe build record
├── docs/index.html       English documentation
├── examples/forge/       Canvas Linux demo (public SDK)
└── systems/
    ├── manifest.schema.json  public forge-manifest/v1 schema
    ├── schema.json      legacy forge-system/v1 schema (forge.legacy.js)
    ├── linux.json
    ├── freebsd.json      unbootable template (name ends -template)
    ├── windows.json      unbootable template (name ends -template)
    ├── efi-shell.json    U-Boot + FAT disk; prompt unverified
    ├── efi-shell-uboot.json  prototype
    ├── efi-shell-canvas-vga.json  QFW/VBE canvas demo
    ├── efi-shell-canvas-vga.vnext.json  vNext canvas demo manifest
    └── efi-shell-uboot-qfw-probe.json  QFW serial diagnostic
```

All published `/systems/*.json` files are `forge-manifest/v1` manifests. The legacy
`forge.legacy.js` compatibility runtime still validates `forge-system/v1` configs
against `systems/schema.json`.

Quick SDK use (recommended ES module; also sets `window.Forge`):

```html
<script type="module">
  import Forge from "https://forge.launchpage.pl/forge.js";
  const vm = await Forge.create({ manifest: "/systems/linux.json" });
  // Mount a <canvas> before start() for the real VGA framebuffer.
  vm.display.mount(document.querySelector("#screen"));
  await vm.start();
</script>
```

Classic script (no `type="module"`):

```html
<script src="https://forge.launchpage.pl/forge.global.js"></script>
<script>
  Forge.create({ manifest: "https://forge.launchpage.pl/systems/linux.json" })
       .then(vm => vm.start());
</script>
```

Working demo: [examples/forge/index.html](examples/forge/index.html) (ES module;
canvas framebuffer with the reference Linux guest).
Build and serve it with `npm run build:dist && npm run serve:dist`, then open
`http://127.0.0.1:8080/examples/forge/`. See [examples/forge/README.md](examples/forge/README.md).

See [docs/index.html](docs/index.html), [docs/DEPLOYMENT.md](docs/DEPLOYMENT.md)
and [THIRD-PARTY.md](THIRD-PARTY.md) for full usage, hosting and licensing
details.

---

# EOS Forge core / developer documentation

```mermaid
flowchart TB
    USER["User / Developer"]
    CLI["EOS Launcher / CLI"]
    CFG["system.json"]
    WASM["system.wasm"]
    HOST["EOS Host Runtime"]

    subgraph VM["Virtual Machine Layer"]
        CPU["Virtual CPU"]
        RAM["Virtual Memory"]
        DISK["Virtual Disk"]
        NET["Virtual Network"]
        DEV["Virtual Devices"]
    end

    subgraph GUEST["Guest OS Environment"]
        KERNEL["OS Kernel / OS Emulator"]
        PROC["Process Manager"]
        FS["Filesystem"]
        PKG["Package Manager"]
        SVC["Services / Daemons"]
        GUI["Login Screen / Desktop"]
    end

    subgraph HOSTAPI["Host API"]
        JS["JavaScript API"]
        FILE["Filesystem Bridge"]
        EVENTS["Events / IPC"]
        DISPLAY["Display / Input"]
    end

    USER --> CLI
    CLI --> CFG
    CLI --> WASM
    CFG --> HOST
    WASM --> HOST
    HOST --> VM
    VM --> KERNEL
    KERNEL --> PROC
    KERNEL --> FS
    KERNEL --> PKG
    PROC --> SVC
    SVC --> GUI
    HOST <--> HOSTAPI
    FS <--> FILE
    GUI <--> DISPLAY
    EVENTS <--> HOST
    JS <--> HOST
```

Target usage:
```js
import { eos } from './eos.js'

const vm = await eos.load({
    config: "./examples/basic/config.json",
    engine: "./build/eos-forge.wasm"
});

vm.event("ready", () => {
    console.log("Guest OS ready");
});

vm.event("warning", e => {
    console.log(`[WARN] ${e.msg}`);
});

vm.event("error", e => {
    console.log(`[ERROR] ${e.msg}`);
});

vm.event("serial", e => {
    process.stdout.write(e.msg);
});

// The dev host API is headless (-nographic): guest output arrives as serial
// events. The public Forge SDK can also mount an SDL2 <canvas> framebuffer.
await vm.run();
```

### Vision (not implemented in v0.1)

The diagram below shows a target scenario with a Windows system. **It does not
describe the current state of the repository.** The current build boots QEMU
WASM with a generated Linux/BusyBox guest or a Das U-Boot EFI Shell; the public
SDK can mount a real SDL2 canvas, and the QFW serial path has a confirmed
`Shell>` prompt. Interactive keyboard input on the canvas is not yet verified.

```mermaid

flowchart TB
    USER["User / Developer"]
    JS["eos.js - JavaScript SDK"]
    CFG["system.json"]
    ENGINE["eos-forge.wasm"]

    subgraph EMU["EOS Forge - x86_64 Emulator (QEMU WASM)"]
        CPU["x86_64 CPU Emulator (TCG)"]
        MMU["MMU / Memory Manager"]
        IRQ["Interrupt Controller"]
        CLOCK["Timers / RTC"]
        BIOS["BIOS / UEFI Firmware (Das U-Boot / SeaBIOS)"]

        subgraph DEVICES["Virtual Hardware"]
            GPU["VGA / Display Adapter"]
            DISK["SATA / NVMe Controller"]
            NET["Ethernet Controller"]
            AUDIO["Audio Controller"]
            INPUT["Keyboard / Mouse / USB"]
            PCI["PCI / ACPI / SMBIOS"]
        end
    end

    subgraph GUEST["Guest Operating System"]
        BOOT["Boot Manager / Kernel"]
        KERNEL["OS Kernel"]
        DRIVERS["OS Drivers"]
        PROCESSES["OS Processes"]
        DESKTOP["GUI / Shell"]
    end

    USER --> JS
    CFG --> JS
    JS --> ENGINE
    ENGINE --> EMU
    CPU <--> MMU
    CPU <--> IRQ
    BIOS --> BOOT
    DEVICES <--> CPU
    BOOT --> KERNEL
    KERNEL --> DRIVERS
    DRIVERS --> PROCESSES
    PROCESSES --> DESKTOP
    GPU <--> DESKTOP
```

## Implementation architecture (v0.1)

The first working version is ready. The C3 core compiles to WASM
(`build/eos-forge.wasm`, the default API path), and the public JavaScript entry
point is `./eos.js` (a thin re-export of the implementation in `./js/eos.js`,
also set as `main` in `package.json`). Real x86_64 virtualization is provided by
QEMU compiled to WebAssembly
(`https://github.com/ktock/qemu-wasm`) — not by a custom emulator.

```mermaid
flowchart LR
    subgraph USER["User"]
        APP["Application / CLI"]
        BROWSER["Browser"]
    end

    subgraph HOST["Host API — JavaScript"]
        API["eos.js<br/>load / event / run"]
        QADAPTER["qemu-backend.js<br/>QEMU vtable adapter"]
        TERM["pre#terminal<br/>serial output"]
    end

    subgraph CORE["Core — C3 / WASM"]
        ABI["api.c3<br/>C exports"]
        CONFIG["config.c3<br/>JSON validation"]
        MACHINE["machine.c3<br/>lifecycle"]
        BACKEND["backend.c3<br/>backend registry"]
        EVENTS["events.c3<br/>event queue"]
    end

    subgraph EMU["QEMU WASM — vendored dependency"]
        QWASM["qemu-system-x86_64.wasm"]
        QJS["qemu-system-x86_64.js"]
        BIOS["SeaBIOS / VGABIOS"]
    end

    subgraph GUEST["Guest"]
        KERNEL["Kernel / OS"]
        DISK["Disk image (raw, ISO)"]
    end

    APP --> API
    BROWSER --> API
    API -->|"validation and machine"| ABI
    ABI --> CONFIG
    ABI --> MACHINE
    MACHINE --> BACKEND
    MACHINE --> EVENTS
    API --> QADAPTER
    QADAPTER -->|"eos_backend_register + vtable"| ABI
    QADAPTER --> QWASM
    QWASM --> QJS
    BIOS --> QWASM
    KERNEL --> QWASM
    DISK --> QWASM
    TERM --> API
    EVENTS -. "eos_event_pop()" .-> API
    API -. "event callbacks" .-> APP

    classDef core fill:#e8f5e9,stroke:#2e7d32,color:#1b5e20
    classDef host fill:#e3f2fd,stroke:#1565c0,color:#0d47a1
    classDef vendor fill:#fff3e0,stroke:#ef6c00,color:#e65100
    classDef guest fill:#f3e5f5,stroke:#6a1b9a,color:#4a148c
    classDef user fill:#eceff1,stroke:#455a64,color:#263238

    class ABI,CONFIG,MACHINE,BACKEND,EVENTS core
    class API,QADAPTER,TERM host
    class QWASM,QJS,BIOS vendor
    class KERNEL,DISK guest
    class APP,BROWSER user
```

### Call flow

```mermaid
sequenceDiagram
    autonumber
    participant App as Application
    participant Host as eos.js
    participant Core as C3 / WASM
    participant QEMU as QEMU WASM
    participant Guest as Guest

    App->>Host: eos.load(config, engine)
    Host->>Core: validate + create
    Core-->>Host: handle and events
    App->>Host: vm.event(name, callback)
    App->>Host: vm.run()
    Host->>Core: set_backend + start
    Host->>QEMU: qemu-system-x86_64.wasm + options
    QEMU-->>Host: emulator ready
    QEMU->>Guest: boot kernel / disk image / ISO
    Guest-->>QEMU: byte on COM1
    QEMU-->>Host: serial output byte
    Host->>Core: eos_event_emit(SERIAL, ...)
    Core-->>Host: eos_event_pop()
    Host-->>App: event("serial") callback
```

### Machine lifecycle

```mermaid
stateDiagram-v2
    [*] --> READY: create
    READY --> RUNNING: run
    RUNNING --> PAUSED: pause
    PAUSED --> RUNNING: resume
    RUNNING --> STOPPED: stop
    PAUSED --> STOPPED: stop
    STOPPED --> RUNNING: run
    READY --> ERROR: startup error
    RUNNING --> ERROR: backend error
    ERROR --> STOPPED: stop
    STOPPED --> [*]: destroy
    READY --> [*]: destroy
```

### Filesystem and firmware

- `vm.fs.read(path)` and `vm.fs.readText(path)` read files injected into the
  Emscripten filesystem (kernel, initrd, rootfs, BIOS); the backend does not use
  virtfs/9p. The public SDK exposes this as `vm.fs.readStagedAsset()`.
- `vm.fs.ping()`, `vm.fs.readdir(path)` and `vm.fs.getFile(path)` provide an
  opt-in guest filesystem bridge over the existing ttyS0 serial channel (no 9p).
  Before a successful PING/PONG handshake with the in-guest driver, `readdir()`
  and `getFile()` reject with `ForgeUnsupportedError`:
  `Guest Driver not found. Install here: /driver/linux-x64.sh`. After PING,
  `vm.fs.capabilities` switches to `guestFilesystem/readdir/getFile: true` and an
  `fs.capabilities` event is emitted. This is separate from staged `/pack/...`
  assets; results are real responses from the static C agent
  (`scripts/guest-fs-agent.c`, built into the guest rootfs as
  `/usr/sbin/eos-fs-agent`), not simulated. The installer is published at
  `/driver/linux-x64.sh` (SHA256
  `5ae014324683ba94510cbbb9fecbb89a33e26a6a40fcb580fa5abc1c6dc53cf5`).
- `config.filesystem` is accepted by the C3 validator (`basefs` + `baseurl` or
  `proxy_url`), but the QEMU backend does not implement 9p and loads media from
  resolved URLs.
- `config.firmware` accepts `auto`, `bios` and `uefi`. For EFI Shell, Das U-Boot
  is the only UEFI firmware: `firmware: "uefi"` with `uefi.rom` (and the
  optional `uefi.backend: "u-boot"`, the default) loads the U-Boot ROM through
  `-bios`. OVMF pflash was removed: `uefi.backend: "ovmf"`, `uefi.code`/`uefi.vars`
  and top-level `ovmfCode`/`ovmfVars` are rejected by both validators with
  `OVMF backend removed; use firmware:"uefi" with uefi.rom`. The public
  `forge-manifest/v1` schema (`systems/manifest.schema.json`) and the legacy
  `forge-system/v1` schema (`systems/schema.json`) require `uefi.rom` whenever
  `firmware` is `uefi`.
- EFI Shell status: the QFW serial path
  (`systems/efi-shell-uboot-qfw-probe.json`) has a confirmed `Shell>` prompt and
  a real `ver` command in the browser. The FAT-disk prompt and keyboard input
  from a mounted canvas to the guest PS/2 driver are **not yet verified**; see
  [docs/FIRMWARE.md](docs/FIRMWARE.md).

### Quick start

```bash
npm run qemu-assets  # one time: QEMU WASM + guest (requires Docker + network)
npm run firmware     # one time: U-Boot ROMs, EFI Shell + FAT images (Docker + network)
npm run build        # C3 → WASM
npm test             # C3, host, SDK and Inspector tests (63/63 Node tests reported)
npm run test:inspector  # build dist/ + Inspector tests only
npm run build:dist   # static Forge distribution in dist/
npm run serve:dist   # local dist/ server (COOP/COEP, WASM MIME type)
npm run debug        # HTTP server with COOP/COEP headers (WSL/Git Bash)
npm run debug:win    # the same from PowerShell on Windows
```

Detailed Windows instructions (WSL + Git Bash):
[docs/GETTING_STARTED.md](docs/GETTING_STARTED.md#how-to-run-on-windows-wsl--git-bash).

The public SDK demo lives at `http://127.0.0.1:8080/examples/forge/` and mounts
a real canvas. The older development example at
`http://127.0.0.1:8080/examples/basic/index.html` boots an x86_64 guest with a
headless serial console (requires `npm run qemu-assets`).

### Documentation

| Document | Contents |
| --- | --- |
| [docs/index.html](docs/index.html) | Public SDK documentation (EN): `Forge.create`, events, systems, limitations. |
| [docs/DEPLOYMENT.md](docs/DEPLOYMENT.md) | Building `dist/`, HTTPS, CORS, COOP/COEP, `.wasm` MIME type. |
| [THIRD-PARTY.md](THIRD-PARTY.md) | Canonical licensing notice: QEMU GPLv2, GPLv3 conflict, sources. |
| [docs/README.md](docs/README.md) | Documentation index. |
| [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) | Architecture, layer/sequence/state diagrams. |
| [docs/GETTING_STARTED.md](docs/GETTING_STARTED.md) | Build, tests, debug and troubleshooting. |
| [docs/IMPLEMENTATION.md](docs/IMPLEMENTATION.md) | v0.1 scope and repository layout. |
| [docs/ABI.md](docs/ABI.md) | WASM contract, events and configuration schemas. |
| [docs/LICENSES.md](docs/LICENSES.md) | License summary (canonical notice: `THIRD-PARTY.md`). |
| [docs/FIRMWARE.md](docs/FIRMWARE.md) | BIOS/UEFI (Das U-Boot), FAT and QFW EFI Shell paths, verification status. |
| [docs/INSPECTOR.md](docs/INSPECTOR.md) | P0 Forge Inspector: `Forge.diagnostics`, keyboard trace, privacy, limits. |
| [docs/native-probe-abi.md](docs/native-probe-abi.md) | Optional native QEMU probe ABI v1, build and verification. |
