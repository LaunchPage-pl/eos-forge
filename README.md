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