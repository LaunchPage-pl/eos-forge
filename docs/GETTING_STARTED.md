# Getting started

## Szybka ścieżka

```bash
npm run build      # C3 → build/eos-forge.wasm + build/eos-forge.cjs
npm run fixture    # NASM → tests/fixtures/boot.flp
npm test           # Node integracyjne testy
npm run debug      # build + fixture + serwer HTTP przykładu
```

```mermaid
flowchart LR
    BUILD["npm run build"] --> FIXTURE["npm run fixture"]
    FIXTURE --> TEST["npm test"]
    TEST --> DEBUG["npm run debug"]
    DEBUG --> URL["127.0.0.1:8080/examples/basic/index.html"]

    classDef cmd fill:#e3f2fd,stroke:#1565c0,color:#0d47a1
    classDef out fill:#e8f5e9,stroke:#2e7d32,color:#1b5e20
    class BUILD,FIXTURE,TEST,DEBUG cmd
    class URL out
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

Minimalna konfiguracja:

```json
{
  "version": 1,
  "name": "basic-qemu",
  "memory": 134217728,
  "qemu_wasm": "../../vendor/qemu_wasm/qemu-system-x86_64.wasm",
  "qemu_js": "../../vendor/qemu_wasm/qemu-system-x86_64.js",
  "bios": "../../vendor/qemu_wasm/pc-bios/bios-256k.bin",
  "vga_bios": "../../vendor/qemu_wasm/pc-bios/vgabios-stdvga.bin",
  "boot_order": "cdrom",
  "media": [{ "type": "cdrom", "url": "../../images/linux.iso" }]
}
```

Ścieżki w `bios`, `vga_bios` i `media[].url` są rozwiązywane względem pliku
konfiguracyjnego. Pełny schemat: [ABI.md](ABI.md#config-schema).

Gotowa konfiguracja:

- `examples/basic/config.json` — podstawowy przykład QEMU WASM.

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

## Co powinieneś zobaczyć

Po uruchomieniu przykładu `examples/basic/` w konsoli i na buforze VGA pojawi się:

```text
EOS FORGE BOOT OK
```

To ten sam komunikat, który jest zdefiniowany w `tests/fixtures/boot.asm`.
Test integracyjny sprawdza go przez zdarzenia `serial`.

## Rozwiązywanie problemów

| Objaw | Rozwiązanie |
| --- | --- |
| `emcc not found` | Zainstaluj Emscripten lub ustaw `emsdk_env.sh`. |
| `nasm not found` | Zainstaluj NASM; `boot.asm` jest assembly, nie JS. |
| `boot.flp missing` | Uruchom `npm run fixture`. Plik jest generowany i ignorowany przez Git. |
| `qemu.wasm download error` | Uruchom `npm run qemu-assets`, aby pobrać artefakty QEMU WASM. |
| Brak zdarzeń | Zarejestruj `vm.event(...)` przed `vm.run()`; wcześniejsze zdarzenia są buforowane w hoście. |
| `eos.fs.read: filesystem is not available` | Dodaj `config.filesystem` i wywołuj `vm.fs.read()` po `vm.run()`. |
| `config: missing 'qemu_wasm'` | Dodaj ścieżki `qemu_wasm` i `qemu_js` do configu (artefakty z `npm run qemu-assets`). |

## Dokumenty powiązane

- [ARCHITECTURE.md](ARCHITECTURE.md) — diagramy warstw, sekwencji i stanów.
- [IMPLEMENTATION.md](IMPLEMENTATION.md) — co jest zaimplementowane i gdzie.
- [ABI.md](ABI.md) — kontrakt WASM i schemat konfiguracji.
- [LICENSES.md](LICENSES.md) — licencje zależności.
