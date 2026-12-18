# Dokumentacja Forge / EOS Forge

Forge to statyczny SDK do wirtualizacji w przeglądarce. Poniższe dokumenty
opisują zarówno publiczny SDK, jak i wewnętrzny rdzeń EOS Forge.

```mermaid
flowchart TB
    INDEX["Dokumentacja"] --> SITE["index.html<br/>publiczna dokumentacja SDK (EN)"]
    INDEX --> DEPLOY["DEPLOYMENT.md<br/>build i hosting statyczny"]
    INDEX --> THIRD["../THIRD-PARTY.md<br/>licencje QEMU i źródła"]
    INDEX --> ARCH["ARCHITECTURE.md<br/>warstwy, sekwencje, stany"]
    INDEX --> START["GETTING_STARTED.md<br/>build, test, debug"]
    INDEX --> IMPL["IMPLEMENTATION.md<br/>zakres wersji v0.1"]
    INDEX --> ABI["ABI.md<br/>WASM, zdarzenia, config"]
    INDEX --> LIC["LICENSES.md<br/>skrót licencji (wskaźnik)"]

    classDef doc fill:#e3f2fd,stroke:#1565c0,color:#0d47a1
    class INDEX doc
    class SITE,DEPLOY,THIRD,ARCH,START,IMPL,ABI,LIC doc
```

| Dokument | Zawartość |
| --- | --- |
| [../examples/forge/](../examples/forge/README.md) | Działające przykłady: ES module i klasyczny `<script>` z publicznym SDK. |
| [index.html](index.html) | Publiczna dokumentacja Forge: API `window.Forge`, systemy JSON, ograniczenia. |
| [DEPLOYMENT.md](DEPLOYMENT.md) | Budowa `dist/`, nagłówki HTTP, CORS/COOP/COEP, HTTPS. |
| [../THIRD-PARTY.md](../THIRD-PARTY.md) | Kanoniczna notatka licencyjna: QEMU GPLv2, konflikt z GPLv3, dostępność źródeł. |
| [ARCHITECTURE.md](ARCHITECTURE.md) | Architektura C3 core ↔ JS host ↔ QEMU WASM ↔ gość, diagramy Mermaid. |
| [GETTING_STARTED.md](GETTING_STARTED.md) | Build, testy, przykład przeglądarkowy, troubleshooting. |
| [IMPLEMENTATION.md](IMPLEMENTATION.md) | Status implementacji, struktura katalogów, ograniczenia. |
| [ABI.md](ABI.md) | Eksporty WASM, kody zdarzeń, vtable backendu, schematy JSON. |
| [LICENSES.md](LICENSES.md) | Skrócony przewodnik licencyjny (kanoniczny: `THIRD-PARTY.md`). |
