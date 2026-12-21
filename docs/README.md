# Forge / EOS Forge documentation

Forge is a static SDK for browser virtualization. The documents below cover both
the public SDK and the internal EOS Forge core.

```mermaid
flowchart TB
    INDEX["Documentation"] --> SITE["index.html<br/>public SDK docs (EN)"]
    INDEX --> DEPLOY["DEPLOYMENT.md<br/>build and static hosting"]
    INDEX --> THIRD["../THIRD-PARTY.md<br/>QEMU licenses and sources"]
    INDEX --> ARCH["ARCHITECTURE.md<br/>layers, sequences, states"]
    INDEX --> START["GETTING_STARTED.md<br/>build, tests, debug"]
    INDEX --> IMPL["IMPLEMENTATION.md<br/>v0.1 scope"]
    INDEX --> ABI["ABI.md<br/>WASM, events, config"]
    INDEX --> FW["FIRMWARE.md<br/>BIOS/UEFI, Das U-Boot, OVMF, FAT/QFW EFI Shell"]
    INDEX --> INS["INSPECTOR.md<br/>Forge.diagnostics, keyboard probe (P0)"]
    INDEX --> PROBE["native-probe-abi.md<br/>native probe ABI v1"]
    INDEX --> LIC["LICENSES.md<br/>license summary (pointer)"]

    classDef doc fill:#e3f2fd,stroke:#1565c0,color:#0d47a1
    class INDEX doc
    class SITE,DEPLOY,THIRD,ARCH,START,IMPL,ABI,FW,INS,PROBE,LIC doc
```

| Document | Contents |
| --- | --- |
| [../examples/forge/](../examples/forge/README.md) | Working example: canvas EFI Shell demo with the public SDK. |
| [index.html](index.html) | Public Forge documentation: `window.Forge` API, system JSON, limitations. |
| [DEPLOYMENT.md](DEPLOYMENT.md) | Building `dist/`, HTTP headers, CORS/COOP/COEP, HTTPS. |
| [../THIRD-PARTY.md](../THIRD-PARTY.md) | Canonical licensing notice: QEMU GPLv2, GPLv3 conflict, source availability. |
| [ARCHITECTURE.md](ARCHITECTURE.md) | C3 core ↔ JS host ↔ QEMU WASM ↔ guest architecture, Mermaid diagrams. |
| [GETTING_STARTED.md](GETTING_STARTED.md) | Build, tests, browser example, troubleshooting. |
| [IMPLEMENTATION.md](IMPLEMENTATION.md) | Implementation status, directory layout, limitations. |
| [ABI.md](ABI.md) | WASM exports, event codes, backend vtable, JSON schemas. |
| [FIRMWARE.md](FIRMWARE.md) | BIOS/UEFI, Das U-Boot as the default firmware for EFI Shell, OVMF as an alternative, ROM build, FAT disk with EFI Shell, verification status. |
| [INSPECTOR.md](INSPECTOR.md) | P0 Forge Inspector: `Forge.diagnostics`, keyboard trace module, privacy, findings, `devtools.js`. |
| [native-probe-abi.md](native-probe-abi.md) | Optional `QEMU_WASM_INSPECTOR` native probe ABI v1 (ring/record layout, hook, build, provenance). |
| [LICENSES.md](LICENSES.md) | Short license guide (canonical notice: `THIRD-PARTY.md`). |
