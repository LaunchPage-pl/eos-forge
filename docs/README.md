# Dokumentacja EOS Forge

```mermaid
flowchart TB
    INDEX["Dokumentacja"] --> ARCH["ARCHITECTURE.md<br/>warstwy, sekwencje, stany"]
    INDEX --> START["GETTING_STARTED.md<br/>build, test, debug"]
    INDEX --> IMPL["IMPLEMENTATION.md<br/>zakres wersji v0.1"]
    INDEX --> ABI["ABI.md<br/>WASM, zdarzenia, config"]
    INDEX --> LIC["LICENSES.md<br/>licencje vendored artefaktów"]

    classDef doc fill:#e3f2fd,stroke:#1565c0,color:#0d47a1
    class INDEX doc
    class ARCH,START,IMPL,ABI,LIC doc
```

| Dokument | Zawartość |
| --- | --- |
| [ARCHITECTURE.md](ARCHITECTURE.md) | Architektura C3 core ↔ JS host ↔ QEMU WASM ↔ gość, diagramy Mermaid. |
| [GETTING_STARTED.md](GETTING_STARTED.md) | Build, testy, przykład przeglądarkowy, troubleshooting. |
| [IMPLEMENTATION.md](IMPLEMENTATION.md) | Status implementacji, struktura katalogów, ograniczenia. |
| [ABI.md](ABI.md) | Eksporty WASM, kody zdarzeń, vtable backendu, schemat JSON. |
| [LICENSES.md](LICENSES.md) | Licencje vendored artefaktów i narzędzi build-time. |
