# Getting started

## Szybka ścieżka

```bash
npm run build      # C3 → build/eos-forge.wasm + build/eos-forge.cjs
npm run fixture    # NASM → tests/fixtures/boot.flp + build/rcsm.flp
npm test           # testy C3 + testy integracyjne v86_64
npm run debug      # build + fixture + serwer HTTP przykładu
```

```mermaid
flowchart LR
    BUILD["npm run build"] --> FIXTURE["npm run fixture"]
    FIXTURE --> TEST["npm test"]
    TEST --> DEBUG["npm run debug"]
    DEBUG --> URL["127.0.0.1:8080/examples/basic/index.html"]
    DEBUG --> EFI["127.0.0.1:8080/examples/efi/"]

    classDef cmd fill:#e3f2fd,stroke:#1565c0,color:#0d47a1
    classDef out fill:#e8f5e9,stroke:#2e7d32,color:#1b5e20
    class BUILD,FIXTURE,TEST,DEBUG cmd
    class URL,EFI out
```

## Minimalny kod

Import z katalogu głównego (zgodny z README):

```js
import { eos } from './eos.js'

const vm = await eos.load({
    config: './examples/basic/config.json',
    engine: './build/eos-forge.wasm'
})

vm.event('ready', e => console.log('ready:', e.msg))
vm.event('warning', e => console.warn('[WARN]', e.msg))
vm.event('error', e => console.error('[ERROR]', e.msg))
vm.event('serial', e => process.stdout.write(e.msg))

await vm.mount('display', document.querySelector('canvas'))
await vm.run()
```

`engine` można pominąć — API domyślnie użyje `build/eos-forge.wasm`.

## Konfiguracja

Minimalna konfiguracja testowa:

```json
{
  "version": 1,
  "name": "basic-boot-floppy",
  "backend": "x86_64",
  "memory": 67108864,
  "vga_memory": 4194304,
  "bios": "../../vendor/v86_64/bios/seabios.bin",
  "vga_bios": "../../vendor/v86_64/bios/vgabios.bin",
  "boot_order": "floppy",
  "media": [{ "type": "fda", "url": "../../tests/fixtures/boot.flp" }]
}
```

Ścieżki w `bios`, `vga_bios` i `media[].url` są rozwiązywane względem pliku
konfiguracyjnego. Pełny schemat: [ABI.md](ABI.md#config-schema).

Gotowe konfiguracje:

- `examples/basic/config.json` — samowystarczalny test NASM,
- `examples/efi/config.json` — łańcuch `BIOS → RCSM64 (long mode) → „UEFI OS”` (`build/rcsm.flp`).

### Odczyt filesystemu z JS

Włącz 9p w konfiguracji:

```json
"filesystem": {
  "basefs": "fs/basefs.json",
  "baseurl": "fs/files"
}
```

Po `vm.run()` można czytać pliki gościa:

```js
const data = await vm.fs.read('/hello.txt')       // Uint8Array
const text = await vm.fs.readText('/hello.txt')   // string
```

Przykładowy manifest i blob są w `tests/fixtures/fs/`.

### RCSM64 i UEFI

`firmware: "bios"` (albo brak pola) wybiera SeaBIOS. Wartość
`firmware: "uefi"` kończy się błędem walidacji — vendored build nie dostarcza
firmware `OVMF.fd`, więc nie udajemy wsparcia ani nie robimy cichego fallbacku
do BIOS-u. Fork `portlandhodl/v86_64` nie publikuje własnego wsparcia UEFI;
starszy wniosek w upstream `copy/v86#263` pozostaje otwarty.

RCSM64 nie zmienia firmware’u hosta. To shim w gościu: BIOS ładuje
`lib/rcsm.c3l/guest/`, który przechodzi do trybu 64-bit, wystawia tabelę EFI 2.x
i wywołuje payload z `RCX`/`RDX` w stylu UEFI. Gość używa usług EFI-style
zamiast BIOS-int: mapy pamięci z E820, puli alokatora, ConOut/ConIn i Boot
Services. Informacje o buildzie i granicach: [RCSM.md](RCSM.md).

## Co powinieneś zobaczyć

Po uruchomieniu przykładu `examples/basic/` w konsoli i na buforze VGA pojawi się:

```text
EOS FORGE BOOT OK
```

To ten sam komunikat, który jest zdefiniowany w `tests/fixtures/boot.asm`.
Test integracyjny sprawdza go przez zdarzenia `serial`.

Przykład `http://127.0.0.1:8080/examples/efi/` wypisuje na COM1:

```text
RCSM64: BIOS -> long mode
RCSM64 LONG MODE OK
RCSM64 EFI TABLE OK
EFI MEMORY MAP OK
EFI POOL OK
EFI CONIN OK
EFI BOOT SERVICES OK
UEFI OS OK (via RCSM64)
```

Test wstrzykuje klawisz `a`, żeby `ReadKeyStroke()` miał co obsłużyć. To dowód,
że BIOS załadował shim, shim przeszedł do trybu 64-bit i wystawił tabelę EFI 2.x,
a „OS” użył działającej mapy pamięci E820, puli, ConOut/ConIn i Boot Services
zamiast BIOS-int. Nie jest to prawdziwy system EFI — granice opisuje
[RCSM.md](RCSM.md).

## Rozwiązywanie problemów

| Objaw | Rozwiązanie |
| --- | --- |
| `emcc not found` | Zainstaluj Emscripten lub ustaw `emsdk_env.sh`. |
| `nasm not found` | Zainstaluj NASM; `boot.asm` jest assembly, nie JS. |
| `boot.flp missing` / `rcsm.flp missing` | Uruchom `npm run fixture`. Oba pliki są generowane i ignorowane przez Git. |
| `v86.wasm download error` | Uruchom `npm run assets`, aby odtworzyć vendored artefakty. |
| Brak zdarzeń | Zarejestruj `vm.event(...)` przed `vm.run()`; wcześniejsze zdarzenia są buforowane w hoście. |
| `eos.fs.read: filesystem is not available` | Dodaj `config.filesystem` i wywołuj `vm.fs.read()` po `vm.run()`. |
| `firmware 'uefi' is not supported` | To oczekiwany błąd — vendored build nie ma `OVMF.fd`. Użyj `firmware: "bios"`. |

## Dokumenty powiązane

- [ARCHITECTURE.md](ARCHITECTURE.md) — diagramy warstw, sekwencji i stanów.
- [IMPLEMENTATION.md](IMPLEMENTATION.md) — co jest zaimplementowane i gdzie.
- [ABI.md](ABI.md) — kontrakt WASM i schemat konfiguracji.
- [LICENSES.md](LICENSES.md) — licencje zależności.
