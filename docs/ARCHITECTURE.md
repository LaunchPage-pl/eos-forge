# Architektura EOS Forge

EOS Forge jest podzielony na warstwy tak, aby rdzeń pozostał mały,
deterministyczny i testowalny natywnie, a wszystkie zależności od środowiska
(przeglądarka, system plików, emulator) znalazły się w hoście JS. Nad hostem
znajduje się publiczny SDK Forge — statyczny plik JS publikowany pod
`/forge.js`, `/forge.global.js` i `/forge.esm.js`, który izoluje aplikację od
wewnętrznego ABI i narzuca schemat `forge-system/v1`.

QEMU WASM jest **jedynym** backendem. Nie ma selekcji backendu, nie ma
wbudowanego emulatora i nie ma canvasa — przykład `examples/basic` jest
bezgłowy (`-nographic`) i pokazuje wyjście szeregowe gościa w `<pre>`.

## Mapa warstw

```mermaid
flowchart LR
    subgraph USER["Użytkownik"]
        APP["Aplikacja / CLI"]
        BROWSER["Przeglądarka"]
    end

    subgraph SDK["Publiczny SDK Forge"]
        FORGE["forge.js / forge.global.js<br/>Forge.create + vm.*"]
        SCHEMA["forge-system/v1<br/>walidacja + limitery"]
    end

    subgraph HOST["Host API — JavaScript"]
        ENTRY["eos.js<br/>load / event / run"]
        ADAPTER["qemu-backend.js<br/>adapter vtable"]
        MODULE["qemu-wasm-module.js<br/>FS + argv + PTY"]
        FSAPI["vm.fs<br/>read / readText"]
        TERM["pre#terminal<br/>serial → tekst"]
    end

    subgraph CORE["Core — C3 skompilowany do WASM"]
        ABI["api.c3<br/>eksporty C"]
        CONFIG["config.c3<br/>walidacja JSON"]
        MACHINE["machine.c3<br/>cykl życia"]
        BACKEND["backend.c3<br/>rejestr backendów"]
        EVENTS["events.c3<br/>kolejka zdarzeń"]
    end

    subgraph GUEST["Środowisko gościa"]
        KERNEL["bzImage (Linux)"]
        ROOTFS["rootfs.bin (BusyBox)"]
        BIOS["SeaBIOS / VGABIOS"]
    end

    APP --> FORGE
    BROWSER --> FORGE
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
    ENTRY -. "callbacki zdarzeń" .-> TERM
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

## Przepływ `load()` i `run()`

```mermaid
sequenceDiagram
    autonumber
    participant App as Aplikacja
    participant Host as eos.js
    participant Core as C3 / WASM
    participant QEMU as QEMU WASM
    participant Guest as Gość

    App->>Host: eos.load(config, engine)
    Host->>Core: eos_config_validate()
    Host->>Core: eos_machine_create()
    Core-->>Host: handle + zdarzenia READY/STATE
    App->>Host: vm.event("serial" | "ready" | "error" | ...)
    App->>Host: vm.run()
    Host->>Core: eos_backend_register() / set_backend() / start()
    Host->>QEMU: init() → moduł Emscripten + preRun (FS)
    QEMU->>Guest: -kernel /pack/bzImage + -drive /pack/*.img
    Guest-->>QEMU: bajty konsoli na COM1
    QEMU-->>Host: PTY.write → serial0-output-byte
    Host->>Core: eos_event_emit(SERIAL, ...)
    Core-->>Host: eos_event_pop()
    Host-->>App: callback event("serial") → pre#terminal
```

Host inicjuje emulator w `backend.init()` — nie czeka na `readyPromise`, bo
ten sygnał jest wysyłany dopiero po faktycznym załadowaniu modułu QEMU.

`qemu-wasm-module.js` pobiera asset-y (kernel, rootfs, BIOS) przez `fetch()`,
zapisuje je do wirtualnego filesystemu Emscriptena w `preRun` i przekazuje
QEMU ścieżki `/pack/...`. Dzięki temu nie jest potrzebny `file_packager` ani
bundle `.data`. Brakujący `Module.pty` jest zastępowany minimalnym shimem, który
przekierowuje wyjście konsoli gościa na zdarzenia `serial`.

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
    SRC["src/*.c3"] --> EMSDK["c3c + emcc"]
    EMSDK --> WASM["build/eos-forge.wasm"]
    MOCK["tests/fixtures/mock-qemu-module.mjs"] --> TEST["tests/host.test.mjs"]
    WASM --> TEST
    TEST --> RESULT["4/4: ABI lifecycle bez bootu QEMU"]
    SDK["js/forge-runtime.js"] --> BUILD["scripts/build-sdk.mjs → dist/"]
    BUILD --> SDKTEST["tests/forge.test.mjs"]
    SDKTEST --> SDKRESULT["10/10: SDK + statyczna dystrybucja"]
    ASM["tests/fixtures/boot.asm"] --> NASM["nasm -f bin"]
    NASM --> FLP["tests/fixtures/boot.flp (legacy)"]

    classDef source fill:#e8f5e9,stroke:#2e7d32
    classDef artifact fill:#e3f2fd,stroke:#1565c0
    classDef result fill:#fff3e0,stroke:#ef6c00
    class SRC,MOCK,ASM,SDK,BUILD,SDKTEST source
    class WASM,FLP artifact
    class RESULT,SDKRESULT result
```

Testy hosta używają atrapy emulatora — pełny cykl ABI można przetestować w Node
bez WebAssembly threads i `SharedArrayBuffer`. Boot prawdziwego gościa jest
weryfikowany ręcznie w przeglądarce przez `npm run debug:win` / `npm run debug`.

## Dlaczego taki podział

- **C3 core** nie dotyka DOM ani systemu plików — dzięki temu działa też natywnie
  w testach jednostkowych.
- **Host JS** tłumaczy świat zewnętrzny na stabilny ABI WASM: ładuje pliki,
  rejestruje backend i odpytuje kolejkę zdarzeń.
- **Backend QEMU WASM** (wymaga `npm run qemu-assets`) dostarcza rzeczywistą
  wirtualizację x86_64 przez QEMU skompilowany do WebAssembly. Wymaga serwera z
  nagłówkami COOP/COEP (`scripts/serve.py`), aby `SharedArrayBuffer` działał.
- **Kolejka zdarzeń** rozprzęga szybkie zdarzenia emulatora od callbacków JS,
  więc zdarzenia z `load()` nie giną przed zarejestrowaniem listenerów.

`vm.fs.read()` / `vm.fs.readText()` (w SDK: `vm.fs.readStagedAsset()`) czytają
**tylko pliki wstrzyknięte do runtime Emscriptena**, nie filesystem gościa.
Publiczne `vm.fs.readdir()` / `vm.fs.getFile()` zawsze odrzucają błąd
`ForgeUnsupportedError` — backend QEMU nie implementuje 9p. Szczegóły w
[ABI.md](ABI.md#filesystem-bridge-9p--validator-only).

Zobacz też: [IMPLEMENTATION.md](IMPLEMENTATION.md), [GETTING_STARTED.md](GETTING_STARTED.md), [ABI.md](ABI.md), [publiczną dokumentację SDK](index.html).
