# Architektura EOS Forge

EOS Forge jest podzielony na warstwy tak, aby rdzeń pozostał mały,
determistyczny i testowalny natywnie, a wszystkie zależności od środowiska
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
        ADAPTER["qemu-backend.js<br/>adapter vtable"]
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

    subgraph GUEST["Środowisko gościa"]
        FLOPPY["boot.asm → boot.flp"]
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
    FLOPPY --> ENTRY
    ISO --> ENTRY
    FS9P --> ENTRY
    DOM --> ENTRY
    FSAPI -. "read_file()" .-> ENTRY
    EVENTS -. "eos_event_pop()" .-> ENTRY
    ENTRY -. "callbacki zdarzeń" .-> APP

    classDef core fill:#e8f5e9,stroke:#2e7d32,color:#1b5e20
    classDef host fill:#e3f2fd,stroke:#1565c0,color:#0d47a1
    classDef guest fill:#f3e5f5,stroke:#6a1b9a,color:#4a148c
    classDef user fill:#eceff1,stroke:#455a64,color:#263238

    class ABI,CONFIG,MACHINE,BACKEND,EVENTS core
    class ENTRY,ADAPTER,FSAPI,DOM host
    class FLOPPY,ISO,FS9P guest
    class APP,BROWSER user
```

## Przepływ `load()` i `run()`

```mermaid
sequenceDiagram
    autonumber
    participant App as Aplikacja
    participant Host as eos.js
    participant Core as C3 / WASM
    participant Guest as Gość

    App->>Host: eos.load(config, engine)
    Host->>Core: eos_config_validate()
    Host->>Core: eos_machine_create()
    Core-->>Host: handle + zdarzenia READY/STATE
    App->>Host: vm.event("ready" | "error" | ...)
    App->>Host: vm.mount("display", canvas)
    App->>Host: vm.run()
    Host->>Core: eos_backend_register() / set_backend()
    Host->>Guest: ładuje boot.flp lub ISO
    Guest-->>Host: bajt na COM1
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
    FLP --> TEST["tests/host.test.mjs"]
    WASM --> TEST
    TEST --> RESULT["COM1: EOS FORGE BOOT OK"]

    classDef source fill:#e8f5e9,stroke:#2e7d32
    classDef artifact fill:#e3f2fd,stroke:#1565c0
    classDef result fill:#fff3e0,stroke:#ef6c00
    class ASM,SRC source
    class FLP,WASM artifact
    class RESULT result
```

## Dlaczego taki podział

- **C3 core** nie dotyka DOM ani systemu plików — dzięki temu działa też natywnie
  w testach jednostkowych.
- **Host JS** tłumaczy świat zewnętrzny na stabilny ABI WASM: ładuje pliki,
  tworzy canvas, rejestruje backend i odpytuje kolejkę zdarzeń.
- **Backend QEMU WASM** (opcjonalny, wymaga `npm run qemu-assets`) dostarcza
  rzeczywistą wirtualizację x86_64 przez QEMU skompilowany do WebAssembly.
- **Backend `null`** (noop) nie emuluje maszyny — przydatny do testów i demo
  bez zewnętrznych artefaktów QEMU.
- **Kolejka zdarzeń** rozprzęga szybkie zdarzenia emulatora od callbacków JS,
  więc zdarzenia z `load()` nie giną przed zarejestrowaniem listenerów.

Odczyt filesystemu gościa idzie przez `vm.fs.read()` / `vm.fs.readText()`;
szczegóły w [ABI.md](ABI.md).

Zobacz też: [IMPLEMENTATION.md](IMPLEMENTATION.md), [GETTING_STARTED.md](GETTING_STARTED.md), [ABI.md](ABI.md).
