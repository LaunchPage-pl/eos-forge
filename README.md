# Forge (EOS Forge)

**Forge — Launch machine on your page for free.**<br>
Website: <https://forge.launchpage.pl>

Forge is a browser-based machine virtualization platform. The server is
static-only: it serves files, and all emulation happens locally in the user's
browser using WebAssembly. This repository contains the EOS Forge C3/WASM core,
the JavaScript host API, the QEMU WASM integration, the public Forge SDK, the
static system JSON files, and English HTML documentation.

## Public URL layout

The static output of `npm run build:dist` deploys to this structure:

```text
https://forge.launchpage.pl/
├── forge.js              ES module -> default export + window.Forge
├── forge.global.js       classic script -> window.Forge
├── forge.esm.js          compatibility alias of forge.js
├── machine/
│   ├── eos.wasm          EOS Forge core (GPL-3.0)
│   ├── eos.js, eos.cjs   core glue
│   ├── qemu.wasm         QEMU engine (GPLv2, separate component)
│   ├── qemu.js, qemu.worker.js
│   └── pc-bios/, guest/ and other runtime assets
├── docs/index.html       English documentation
├── examples/forge/       ES module + classic script SDK demos
└── systems/
    ├── schema.json
    ├── linux.json
    ├── freebsd.json      template
    └── windows.json      template
```

Quick SDK use (recommended ES module; also sets `window.Forge`):

```html
<script type="module">
  import Forge from "https://forge.launchpage.pl/forge.js";
  const vm = await Forge.create({ system: "/systems/linux.json" });
  // Mount a <canvas> before start() for the real VGA framebuffer.
  vm.display.mount(document.querySelector("#screen"));
  await vm.start();
</script>
```

Classic script (no `type="module"`):

```html
<script src="https://forge.launchpage.pl/forge.global.js"></script>
<script>
  Forge.create({ system: "https://forge.launchpage.pl/systems/linux.json" })
       .then(vm => vm.start());
</script>
```

Working demos: [examples/forge/index.html](examples/forge/index.html) (ES module)
and [examples/forge/classic.html](examples/forge/classic.html) (classic script).
Build and serve them with `npm run build:dist && npm run serve:dist`, then open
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

Docelowe uruchamianie:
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

// QEMU WASM is headless (-nographic): guest output arrives as serial events.
await vm.run();
```

### Wizja (niezaimplementowana w v0.1)

Poniższy diagram pokazuje docelowy scenariusz z systemem Windows. **Nie opisuje
bieżącego stanu repo** — v0.1 uruchamia wyłącznie QEMU WASM z generowanym
gościem Linux/BusyBox i pokazuje jego konsolę szeregową.

```mermaid

flowchart TB
    USER["Użytkownik / Deweloper"]
    JS["eos.js - JavaScript SDK"]
    CFG["system.json"]
    ENGINE["eos-forge.wasm"]

    subgraph EMU["EOS Forge - x86_64 Emulator (QEMU WASM)"]
        CPU["x86_64 CPU Emulator (TCG)"]
        MMU["MMU / Memory Manager"]
        IRQ["Interrupt Controller"]
        CLOCK["Timers / RTC"]
        BIOS["BIOS / UEFI Firmware (OVMF / SeaBIOS)"]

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

## Architektura implementacji (v0.1)

Pierwsza działająca wersja jest gotowa. Rdzeń C3 kompiluje się do WASM
(`build/eos-forge.wasm`, domyślna ścieżka API), a publicznym punktem wejścia JS
jest `./eos.js` (cienki re-eksport implementacji z `./js/eos.js`, ustawiony też
jako `main` w `package.json`). Prawdziwą wirtualizację x86_64 zapewnia QEMU
skompilowany do WebAssembly
(`https://github.com/ktock/qemu-wasm`) — bez własnego emulatora.

```mermaid
flowchart LR
    subgraph USER["Użytkownik"]
        APP["Aplikacja / CLI"]
        BROWSER["Przeglądarka"]
    end

    subgraph HOST["Host API — JavaScript"]
        API["eos.js<br/>load / event / run"]
        QADAPTER["qemu-backend.js<br/>adapter vtable QEMU"]
        TERM["pre#terminal<br/>wyjście szeregowe"]
    end

    subgraph CORE["Core — C3 / WASM"]
        ABI["api.c3<br/>eksporty C"]
        CONFIG["config.c3<br/>walidacja JSON"]
        MACHINE["machine.c3<br/>cykl życia"]
        BACKEND["backend.c3<br/>rejestr backendów"]
        EVENTS["events.c3<br/>kolejka zdarzeń"]
    end

    subgraph EMU["QEMU WASM — zależność vendored"]
        QWASM["qemu-system-x86_64.wasm"]
        QJS["qemu-system-x86_64.js"]
        BIOS["SeaBIOS / VGABIOS"]
    end

    subgraph GUEST["Gość"]
        KERNEL["Kernel / OS"]
        DISK["Obraz dysku (raw, ISO)"]
    end

    APP --> API
    BROWSER --> API
    API -->|"walidacja i maszyna"| ABI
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
    API -. "callbacki zdarzeń" .-> APP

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

### Przepływ wywołania

```mermaid
sequenceDiagram
    autonumber
    participant App as Aplikacja
    participant Host as eos.js
    participant Core as C3 / WASM
    participant QEMU as QEMU WASM
    participant Guest as Gość

    App->>Host: eos.load(config, engine)
    Host->>Core: validate + create
    Core-->>Host: handle i zdarzenia
    App->>Host: vm.event(name, callback)
    App->>Host: vm.run()
    Host->>Core: set_backend + start
    Host->>QEMU: qemu-system-x86_64.wasm + options
    QEMU-->>Host: emulator ready
    QEMU->>Guest: boot kernel / obraz dysku / ISO
    Guest-->>QEMU: bajt na COM1
    QEMU-->>Host: serial output byte
    Host->>Core: eos_event_emit(SERIAL, ...)
    Core-->>Host: eos_event_pop()
    Host-->>App: callback event("serial")
```

### Cykl życia maszyny

```mermaid
stateDiagram-v2
    [*] --> READY: create
    READY --> RUNNING: run
    RUNNING --> PAUSED: pause
    PAUSED --> RUNNING: resume
    RUNNING --> STOPPED: stop
    PAUSED --> STOPPED: stop
    STOPPED --> RUNNING: run
    READY --> ERROR: błąd startu
    RUNNING --> ERROR: błąd backendu
    ERROR --> STOPPED: stop
    STOPPED --> [*]: destroy
    READY --> [*]: destroy
```

### Filesystem i firmware

- `vm.fs.read(path)` oraz `vm.fs.readText(path)` czytają pliki wstrzyknięte do
  filesystemu Emscriptena (kernel, initrd, rootfs, BIOS) — backend nie używa
  virtfs/9p. Publiczny SDK udostępnia to jako `vm.fs.readStagedAsset()`.
- `vm.fs.readdir()` i `vm.fs.getFile()` w publicznym SDK są dostępne, ale
  zawsze odrzucają `ForgeUnsupportedError`: QEMU WASM nie ma ogólnego mostu do
  filesystemu gościa. Wyniki nie są symulowane.
- `config.filesystem` jest akceptowany przez walidator C3 (`basefs` + `baseurl`
  albo `proxy_url`), ale backend QEMU nie implementuje 9p i ładuje media z
  rozwiązanych adresów URL.
- `config.firmware` przyjmuje `auto`/`bios`/`uefi`. Przykład używa SeaBIOS;
  UEFI nie jest zaimplementowany w adapterze QEMU, a publiczny schemat
  `forge-system/v1` odrzuca wartość inną niż `bios`.

### Szybki start

```bash
npm run qemu-assets  # QEMU WASM + guest (wymaga Docker + sieć)
npm run build        # C3 → WASM
npm test             # C3 + host + build dist + testy SDK
npm run build:dist   # statyczna dystrybucja Forge w dist/
npm run serve:dist   # lokalny serwer dist/ (COOP/COEP, MIME WASM)
npm run debug        # serwer HTTP z nagłówkami COOP/COEP (WSL/Git Bash)
npm run debug:win    # to samo z PowerShella na Windowsie
```

Szczegółowa instrukcja uruchomienia na Windowsie (WSL + Git Bash): [docs/GETTING_STARTED.md](docs/GETTING_STARTED.md#jak-odpalić-na-windowsie-wsl--git-bash).

Przykład pod `http://127.0.0.1:8080/examples/basic/index.html` uruchamia x86_64 gościa z backendem QEMU WASM (wymaga `npm run qemu-assets`).

### Dokumentacja

| Dokument | Zawartość |
| --- | --- |
| [docs/index.html](docs/index.html) | Publiczna dokumentacja SDK (EN): `Forge.create`, zdarzenia, systemy, ograniczenia. |
| [docs/DEPLOYMENT.md](docs/DEPLOYMENT.md) | Build `dist/`, HTTPS, CORS, COOP/COEP, MIME `.wasm`. |
| [THIRD-PARTY.md](THIRD-PARTY.md) | Kanoniczna notatka licencyjna: QEMU GPLv2, konflikt z GPLv3, źródła. |
| [docs/README.md](docs/README.md) | Indeks dokumentacji. |
| [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) | Architektura, diagramy warstw, sekwencji i stanów. |
| [docs/GETTING_STARTED.md](docs/GETTING_STARTED.md) | Build, testy, debug i rozwiązywanie problemów. |
| [docs/IMPLEMENTATION.md](docs/IMPLEMENTATION.md) | Zakres wersji v0.1 i struktura repo. |
| [docs/ABI.md](docs/ABI.md) | Kontrakt WASM, zdarzenia i schematy konfiguracji. |
| [docs/LICENSES.md](docs/LICENSES.md) | Skrót licencji (kanoniczny: `THIRD-PARTY.md`). |
