# eos-forge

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

await vm.mount("display", document.querySelector("canvas"));
await vm.run();
```

### Wizja (niezaimplementowana w v0.1)

Poniższy diagram pokazuje docelowy scenariusz z systemem Windows. **Nie opisuje
bieżącego stanu repo** — v0.1 uruchamia QEMU WASM i własne payloady testowe.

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
(`https://github.com/ktock/qemu-wasm`) — bez v86_64 i bez własnego emulatora.

```mermaid
flowchart LR
    subgraph USER["Użytkownik"]
        APP["Aplikacja / CLI"]
        BROWSER["Przeglądarka"]
    end

    subgraph HOST["Host API — JavaScript"]
        API["eos.js<br/>load / event / mount / run"]
        QADAPTER["qemu-backend.js<br/>adapter vtable QEMU"]
        DOM["Canvas + input"]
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
        BIOS["SeaBIOS / OVMF / VGABIOS"]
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
    DOM --> API
    EVENTS -. "eos_event_pop()" .-> API
    API -. "callbacki zdarzeń" .-> APP

    classDef core fill:#e8f5e9,stroke:#2e7d32,color:#1b5e20
    classDef host fill:#e3f2fd,stroke:#1565c0,color:#0d47a1
    classDef vendor fill:#fff3e0,stroke:#ef6c00,color:#e65100
    classDef guest fill:#f3e5f5,stroke:#6a1b9a,color:#4a148c
    classDef user fill:#eceff1,stroke:#455a64,color:#263238

    class ABI,CONFIG,MACHINE,BACKEND,EVENTS core
    class API,QADAPTER,DOM host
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
    App->>Host: vm.mount("display", canvas)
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

- `vm.fs.read(path)` oraz `vm.fs.readText(path)` czytają pliki z filesystemu
  gościa przez QEMU virtfs/9p.
- `config.filesystem` przyjmuje `basefs` + `baseurl` albo `proxy_url`.
- `config.firmware` przyjmuje `auto`/`bios`/`uefi`. Oba tryby (BIOS via SeaBIOS
  oraz UEFI via OVMF) są obsługiwane przez backend QEMU WASM.

### Odwrotny CSM (RCSM64)

- `lib/rcsm.c3l/guest/` zawiera **uruchamiany** łańcuch
  `BIOS → RCSM64 w long mode → „OS”`: boot sector ładuje shim, shim przechodzi
  do trybu 64-bit, wystawia tabelę `EFI_SYSTEM_TABLE` (EFI 2.x) pod `0x20000`,
  a 64-bitowy payload woła jej usługi zamiast BIOS-int. Gość widzi interfejs w
  stylu EFI; w rzeczywistości działa na BIOS-ie.
- Usługi naprawdę działają: `GetMemoryMap()` czyta E820 i wycina regiony shimu,
  `AllocatePool()`/`FreePool()` zarządzają listą wolnych bloków z coalescingiem,
  ConOut zapisuje na VGA/COM1, a ConIn czyta klawisze PS/2. `ExitBootServices()`
  sprawdza aktualny `MapKey`, a `Stall()` używa PIT. Statusy błędów mają bit 63.
- Artefakt `build/rcsm.flp` powstaje przez `npm run fixture`; test hosta
  sprawdza na COM1 m.in. `EFI MEMORY MAP OK`, `EFI POOL OK`, `EFI CONIN OK`,
  `EFI BOOT SERVICES OK`, `UEFI OS OK (via RCSM64)` i wstrzykuje klawisz `a`.
- Część `lib/rcsm.c3l/src/*.c3` pozostaje modelowym kontraktem interfejsu
  w C3. Nie ma już API `vm.rcsm`, `eos_rcsm_*` ani flag `windows11Ready`.
- To nie jest OVMF ani prawdziwy system EFI. Szczegóły i granice:
  [docs/RCSM.md](docs/RCSM.md).

### Szybki start

```bash
npm run qemu-assets  # QEMU WASM artifacts (wymaga Docker + sieć)
npm run build        # C3 → WASM
npm run fixture      # NASM → boot.flp + build/rcsm.flp
npm test             # testy C3 + integracja QEMU WASM
npm run debug        # serwer HTTP przykładu
```

Przykład pod `http://127.0.0.1:8080/examples/qemu-wasm/index.html` uruchamia
x86_64 gościa z backendem QEMU WASM. Przykład
`http://127.0.0.1:8080/examples/efi/` bootuje łańcuch
`BIOS → RCSM64 (long mode) → „UEFI OS”` i pokazuje na COM1, że 64-bitowy gość
używa EFI-style mapy pamięci E820, puli alokatora, ConOut/ConIn i Boot Services
zamiast BIOS-int. To wciąż nie jest prawdziwy UEFI — granice opisuje
[docs/RCSM.md](docs/RCSM.md).

### Dokumentacja

| Dokument | Zawartość |
| --- | --- |
| [docs/README.md](docs/README.md) | Indeks dokumentacji. |
| [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) | Architektura, diagramy warstw, sekwencji i stanów. |
| [docs/GETTING_STARTED.md](docs/GETTING_STARTED.md) | Build, testy, debug i rozwiązywanie problemów. |
| [docs/IMPLEMENTATION.md](docs/IMPLEMENTATION.md) | Zakres wersji v0.1 i struktura repo. |
| [docs/ABI.md](docs/ABI.md) | Kontrakt WASM, zdarzenia i schemat konfiguracji. |
| [docs/RCSM.md](docs/RCSM.md) | Odwrotny CSM w C3: możliwości, API i ograniczenia. |
| [docs/LICENSES.md](docs/LICENSES.md) | Licencje zależności i narzędzi build-time. |
