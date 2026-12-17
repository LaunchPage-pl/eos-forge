# Dokumentacja EOS Forge

```mermaid
flowchart TB
    INDEX["Dokumentacja"] --> ARCH["ARCHITECTURE.md<br/>warstwy, sekwencje, stany"]
    INDEX --> START["GETTING_STARTED.md<br/>build, test, debug"]
    INDEX --> IMPL["IMPLEMENTATION.md<br/>zakres wersji v0.1"]
    INDEX --> ABI["ABI.md<br/>WASM, zdarzenia, config"]
    INDEX --> RCSM["RCSM.md<br/>RCSM64: long mode + EFI 2.x"]
    INDEX --> LIC["LICENSES.md<br/>v86_64 i build tools"]

    classDef doc fill:#e3f2fd,stroke:#1565c0,color:#0d47a1
    class INDEX doc
    class ARCH,START,IMPL,ABI,RCSM,LIC doc
```

| Dokument | Zawartość |
| --- | --- |
| [ARCHITECTURE.md](ARCHITECTURE.md) | Architektura C3 core ↔ JS host ↔ v86_64 ↔ gość, diagramy Mermaid. |
| [GETTING_STARTED.md](GETTING_STARTED.md) | Build, testy, przykład przeglądarkowy, troubleshooting. |
| [IMPLEMENTATION.md](IMPLEMENTATION.md) | Status implementacji, struktura katalogów, ograniczenia. |
| [ABI.md](ABI.md) | Eksporty WASM, kody zdarzeń, vtable backendu, schemat JSON. |
| [RCSM.md](RCSM.md) | Model C3 i uruchamiany łańcuch RCSM64: BIOS → long mode → EFI 2.x-shaped usługi (E820 map, pool, ConOut/ConIn) → 64-bit payload; możliwości i ograniczenia. |
| [LICENSES.md](LICENSES.md) | Licencje vendored artefaktów i narzędzi build-time. |
