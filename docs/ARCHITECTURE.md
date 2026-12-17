# Architektura EOS Forge

EOS Forge jest podzielony na warstwy tak, aby rdzeń pozostał mały,
deterministyczny i testowalny natywnie, a wszystkie zależności od środowiska
(przeglądarka, system plików, emulator) znalazły się w hoście JS.

## Mapa warstw

```mermaid
flowchart LR
    subgraph USER["Użytkownik"]
        APP["Aplikacja / CLI"]
        BROWSER["Przeglądarka"]
    end

    subgraph HOST["Host API — JavaScript"]
        ENTRY["eos.js<br/>load / event / mount / run"]
        ADAPTER["v86-backend.js<br/>adapter vtable"]
        FSAPI["vm.fs<br/>read / readText"]
        DOM["Canvas + klawiatura + mysz"]
    end

    subgraph CORE["Core — C3 skompilowany do WASM"]
        ABI["api.c3<br/>eksporty C"]
        CONFIG["config.c3<br/>walidacja JSON"]
        MACHINE["machine.c3<br/>cykl życia"]
        BACKEND["backend.c3<br/>rejestr backendów"]
        EVENTS["events.c3<br/>kolejka zdarzeń"]
    end

    subgraph VENDOR["v86_64 — zależność vendored"]
        LIB["libv86.mjs"]
        WASM["v86.wasm"]
        BIOS["SeaBIOS / VGABIOS"]
    end

    subgraph GUEST["Środowisko gościa"]
        FLOPPY["boot.asm → boot.flp"]
        RCSM_BOOT["RCSM boot sector"]
        RCSM_SHIM["RCSM64 shim<br/>long mode + EFI 2.x @0x20000"]
        RCSM_OS["64-bit OS payload<br/>wywołanie EFI zamiast BIOS-int"]
        ISO["ISO Linux / Windows"]
        FS9P["9p filesystem<br/>basefs + baseurl"]
    end

    APP --> ENTRY
    BROWSER --> ENTRY
    ENTRY -->|"eos_config_validate / eos_machine_*"| ABI
    ABI --> CONFIG
    ABI --> MACHINE
    MACHINE --> BACKEND
    MACHINE --> EVENTS
    ENTRY --> ADAPTER
    ADAPTER -->|"eos_backend_register + vtable"| ABI
    ADAPTER --> LIB
    LIB --> WASM
    BIOS --> LIB
    BIOS --> RCSM_BOOT
    RCSM_BOOT --> RCSM_SHIM
    RCSM_SHIM --> RCSM_OS
    FLOPPY --> LIB
    RCSM_OS --> LIB
    ISO --> LIB
    FS9P --> LIB
    DOM --> ENTRY
    FSAPI -. "9p read_file()" .-> LIB
    EVENTS -. "eos_event_pop()" .-> ENTRY
    ENTRY -. "callbacki zdarzeń" .-> APP

    classDef core fill:#e8f5e9,stroke:#2e7d32,color:#1b5e20
    classDef host fill:#e3f2fd,stroke:#1565c0,color:#0d47a1
    classDef vendor fill:#fff3e0,stroke:#ef6c00,color:#e65100
    classDef guest fill:#f3e5f5,stroke:#6a1b9a,color:#4a148c
    classDef user fill:#eceff1,stroke:#455a64,color:#263238

    class ABI,CONFIG,MACHINE,BACKEND,EVENTS core
    class ENTRY,ADAPTER,FSAPI,DOM host
    class LIB,WASM,BIOS vendor
    class FLOPPY,RCSM_BOOT,RCSM_SHIM,RCSM_OS,ISO,FS9P guest
    class APP,BROWSER user
```

## Przepływ `load()` i `run()`

```mermaid
sequenceDiagram
    autonumber
    participant App as Aplikacja
    participant Host as eos.js
    participant Core as C3 / WASM
    participant V86 as v86_64
    participant Guest as Gość

    App->>Host: eos.load(config, engine)
    Host->>Core: eos_config_validate()
    Host->>Core: eos_machine_create()
    Core-->>Host: handle + zdarzenia READY/STATE
    App->>Host: vm.event("ready" | "error" | ...)
    App->>Host: vm.mount("display", canvas)
    App->>Host: vm.run()
    Host->>Core: eos_backend_register() / set_backend()
    Host->>V86: new V86(options)
    V86-->>Host: emulator-ready / emulator-loaded
    Host->>Core: eos_machine_start()
    Core-->>App: zdarzenie BOOT
    V86->>Guest: ładuje boot.flp lub ISO
    Guest-->>V86: bajt na COM1
    V86-->>Host: serial0-output-byte
    Host->>Core: eos_event_emit(SERIAL, ...)
    Core-->>Host: eos_event_pop()
    Host-->>App: callback event("serial")
```

## Cykl życia maszyny

```mermaid
stateDiagram-v2
    [*] --> READY: eos_machine_create
    READY --> RUNNING: vm.run()
    RUNNING --> PAUSED: vm.pause()
    PAUSED --> RUNNING: vm.resume()
    RUNNING --> STOPPED: vm.stop()
    PAUSED --> STOPPED: vm.stop()
    STOPPED --> RUNNING: vm.run()
    READY --> ERROR: błąd startu
    RUNNING --> ERROR: błąd backendu
    ERROR --> STOPPED: vm.stop()
    STOPPED --> [*]: vm.destroy()
    READY --> [*]: vm.destroy()
```

Kody numeryczne stanów i zdarzeń są opisane w [ABI.md](ABI.md).

## Test end-to-end

```mermaid
flowchart LR
    ASM["tests/fixtures/boot.asm"] --> NASM["nasm -f bin"]
    NASM --> FLP["tests/fixtures/boot.flp"]
    SRC["src/*.c3"] --> EMSDK["c3c + emcc"]
    EMSDK --> WASM["build/eos-forge.wasm"]
    VEND["vendor/v86_64"] --> ADAPTER["js/v86-backend.js"]
    FLP --> TEST["tests/host.test.mjs"]
    WASM --> TEST
    ADAPTER --> TEST
    TEST --> RESULT["COM1: EOS FORGE BOOT OK"]

    classDef source fill:#e8f5e9,stroke:#2e7d32
    classDef artifact fill:#e3f2fd,stroke:#1565c0
    classDef result fill:#fff3e0,stroke:#ef6c00
    class ASM,SRC,VEND source
    class FLP,WASM,ADAPTER artifact
    class RESULT result
```

## Dlaczego taki podział

- **C3 core** nie dotyka DOM ani systemu plików — dzięki temu działa też natywnie
  w testach jednostkowych.
- **Host JS** tłumaczy świat zewnętrzny na stabilny ABI WASM: ładuje pliki,
  tworzy canvas, rejestruje backend i odpytuje kolejkę zdarzeń.
- **v86_64** dostarcza rzeczywistą wirtualizację x86_64. EOS Forge nie pisze
  emulatora ani nie używa QEMU.
- **Kolejka zdarzeń** rozprzęga szybkie zdarzenia emulatora od callbacków JS,
  więc zdarzenia z `load()` nie giną przed zarejestrowaniem listenerów.
- **Firmware hosta nie udaje UEFI** — v86_64 ładuje tylko SeaBIOS/Bochs BIOS.
  Pole `firmware: "uefi"` jest odrzucane przez walidator zamiast powodować
  cichy fallback do BIOS-u.
- **RCSM64 działa w gościu, nie w hoście** — BIOS ładuje shim z
  `lib/rcsm.c3l/guest/`, który przechodzi do long mode, wystawia tabelę w stylu
  EFI 2.x i przekazuje sterowanie 64-bitowemu payloadowi zgodnie z konwencją
  UEFI (`RCX`/`RDX`). Payload wywołuje działające usługi EFI-style: mapę pamięci
  z E820, pulę `AllocatePool()`/`FreePool()`, ConOut/ConIn i Boot Services
  zamiast BIOS-int. Nie zastępuje OVMF, GOP, Secure Boot ani TPM 2.0. Szczegóły
  w [RCSM.md](RCSM.md).

Odczyt filesystemu gościa idzie przez `vm.fs.read()` / `vm.fs.readText()` do
9p w v86_64; szczegóły w [ABI.md](ABI.md#filesystem-bridge-v86_64-9p).

Zobacz też: [IMPLEMENTATION.md](IMPLEMENTATION.md), [GETTING_STARTED.md](GETTING_STARTED.md), [ABI.md](ABI.md), [RCSM.md](RCSM.md).
