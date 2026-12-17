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
    config: "./services/windows-inf03.json",
    engine: "./eos-forge.wasm"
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

Przykład działania bazowany na Windows:

```mermaid

flowchart TB
    USER["User / Developer"]
    JS["eos.js - JavaScript SDK"]
    CFG["windows-inf03.json"]
    ENGINE["eos-forge.wasm"]

    subgraph EMU["EOS Forge - x86_64 Emulator"]
        CPU["x86_64 CPU Emulator"]
        MMU["MMU / Memory Manager"]
        IRQ["Interrupt Controller"]
        CLOCK["Timers / RTC"]
        BIOS["BIOS / UEFI Firmware"]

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
        BOOT["Windows Boot Manager"]
        KERNEL["Windows NT Kernel"]
        DRIVERS["Windows Drivers"]
        PROCESSES["Windows Processes"]
        DESKTOP["Windows Login / Desktop"]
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

Zależność: https://github.com/portlandhodl/v86_64

## Status implementacji (v0.1)

Pierwsza działająca wersja jest zaimplementowana w tym repozytorium. Rdzeń C3
kompiluje się do WASM (`build/eos-forge.wasm`), a API JS jest dostępne zarówno
przez `./eos.js`, jak i `./js/eos.js`. W repozytorium plik silnika znajduje się
w `./build/eos-forge.wasm`, więc wywołanie z przykładu powyżej wymaga
`engine: "./build/eos-forge.wasm"` (albo pominięcia `engine` — wtedy API użyje
tej ścieżki automatycznie).

Szczegóły: [docs/IMPLEMENTATION.md](docs/IMPLEMENTATION.md),
[docs/ABI.md](docs/ABI.md), [docs/LICENSES.md](docs/LICENSES.md).

```bash
npm run build
npm test
```
