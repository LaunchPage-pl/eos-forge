# Getting started

## Szybka ścieżka

```bash
npm run qemu-assets  # raz: QEMU WASM + guest (Docker + sieć)
npm run build        # C3 → build/eos-forge.wasm + build/eos-forge.cjs
npm test             # testy ABI z atrapą QEMU
npm run debug        # build + serwer HTTP przykładu (COOP/COEP)
```

`npm run fixture` buduje legacy `tests/fixtures/boot.flp` używany przez
`npm test`; do uruchomienia `examples/basic` nie jest potrzebny.

## Jak odpalić na Windowsie (WSL + Git Bash)

Kompilacja WASM idzie na WSL (potrzebny `c3c` + `emcc`), a serwer HTTP możesz odpalić na Windowsie.

1. **Pobierz zmiany** (w katalogu repo):
   ```powershell
   git pull
   ```

2. **Zbuduj WASM** (WSL, katalog repo):
   ```bash
   npm run build
   ```
   Wymaga: C3C (`~/.c3/c3c`) i Emscripten (`emcc` na PATH). `scripts/build.sh` sam doda `~/.c3` do PATH.

3. **Pobierz artefakty QEMU WASM razem z gościem** (raz, wymaga Docker + sieć):
   ```bash
   npm run qemu-assets
   ```
   Pliki trafią do `vendor/qemu_wasm/` (nie są commitowane):
   - `qemu-system-x86_64.{wasm,js,worker.js}` — emulator,
   - `pc-bios/` — SeaBIOS i VGA BIOS,
   - `guest/bzImage` i `guest/rootfs.bin` — mały BusyBox Linux używany przez przykład.

   Skrypt pomija już zbudowane elementy; wymuś przebudowę przez `FORCE=1 npm run qemu-assets`.

4. **Nie trzeba przygotowywać obrazu gościa ręcznie** — `examples/basic/config.json`
   wskazuje na `vendor/qemu_wasm/guest/` wygenerowany w kroku 3.

5. **Uruchom serwer HTTP** (Windows, w katalogu repo):

   PowerShell (najprostsze na Windows):
   ```powershell
   npm run debug:win
   ```

   Git Bash:
   ```bash
   npm run debug
   ```

   Jeśli port 8080 jest zajęty (PowerShell):
   ```powershell
   $env:PORT="8081"; npm run debug:win
   ```

   Można też ręcznie: `python scripts/serve.py --port 8080 --bind 127.0.0.1`.
   Używamy własnego serwera, ponieważ QEMU WASM wymaga nagłówków
   `Cross-Origin-Opener-Policy` i `Cross-Origin-Embedder-Policy` (SharedArrayBuffer).
   Zwykły `python -m http.server` ich nie wysyła i skutkuje czarnym ekranem.

6. **Otwórz w przeglądarce**:
   - `http://localhost:8080/examples/basic/index.html`

Uwagi:
- Po zmianach w JS/C3 zrób twarde odświeżenie (`Ctrl+F5`), żeby przeglądarka nie użyła cache.
- `npm run debug` robi build + fixtures + start serwera. Jeśli build jest już zrobiony, możesz ustawić `SKIP_BUILD=1`.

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
  "boot_order": "auto",
  "kernel": "../../vendor/qemu_wasm/guest/bzImage",
  "cmdline": "earlyprintk=ttyS0,115200n8 console=ttyS0,115200n8 root=/dev/vda rootwait ro loglevel=7",
  "media": [{ "type": "hda", "url": "../../vendor/qemu_wasm/guest/rootfs.bin" }]
}
```

Ścieżki w `bios`, `vga_bios`, `kernel` i `media[].url` są rozwiązywane względem
pliku konfiguracyjnego. Pełny schemat: [ABI.md](ABI.md#config-schema).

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

`examples/basic/` uruchamia QEMU w trybie headless (`-nographic`), dlatego
zamiast canvasa widzisz terminal szeregowy. Po chwili w `<pre id="terminal">`
pojawi się log bootowania jądra, np.:

```text
[    0.000000] Linux version 6.1.0 ...
...
Welcome to Alpine Linux / BusyBox
```

To dowód, że gość faktycznie wystartował. (Testy integracyjne nadal sprawdzają
komunikat `EOS FORGE BOOT OK` z `tests/fixtures/boot.asm` przez zdarzenia `serial`.)

## Rozwiązywanie problemów

| Objaw | Rozwiązanie |
| --- | --- |
| `emcc not found` | Zainstaluj Emscripten lub ustaw `emsdk_env.sh`. |
| `nasm not found` | Zainstaluj NASM; `boot.asm` jest assembly, nie JS. |
| `boot.flp missing` | Uruchom `npm run fixture`. Plik jest generowany i ignorowany przez Git. |
| Czarny ekran / brak logu | Upewnij się, że serwer wysyła COOP/COEP (`scripts/serve.py`, czyli `npm run debug:win` / `npm run debug`), a nie zwykły `python -m http.server`. W konsoli musi być `SharedArrayBuffer`. |
| `cannot fetch .../guest/bzImage` | Uruchom `npm run qemu-assets` — buduje kernel i rootfs gościa. |
| `qemu.wasm download error` | Uruchom `npm run qemu-assets`, aby pobrać artefakty QEMU WASM. |
| Brak zdarzeń | Zarejestruj `vm.event(...)` przed `vm.run()`; wcześniejsze zdarzenia są buforowane w hoście. |
| `eos.fs.read: filesystem is not available` | Dodaj `config.filesystem` i wywołuj `vm.fs.read()` po `vm.run()`. |
| `config: missing 'qemu_wasm'` | Dodaj ścieżki `qemu_wasm` i `qemu_js` do configu (artefakty z `npm run qemu-assets`). |

## Dokumenty powiązane

- [ARCHITECTURE.md](ARCHITECTURE.md) — diagramy warstw, sekwencji i stanów.
- [IMPLEMENTATION.md](IMPLEMENTATION.md) — co jest zaimplementowane i gdzie.
- [ABI.md](ABI.md) — kontrakt WASM i schemat konfiguracji.
- [LICENSES.md](LICENSES.md) — licencje zależności.
