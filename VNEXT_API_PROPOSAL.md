# EOS Forge API vNext - propozycja publicznego API JS (decyzje Q1-Q15 zamknięte)

- **Status:** dokument kontraktu po decyzjach użytkownika; publiczny entrypoint to `/forge.js` (`js/forge.js`), który ładuje `vnext.js` jako bibliotekę zarządzania Web Workerami (`js/vnext.js` + `js/vnext.worker.js`). Stub canvasa pozostaje do momentu zainicjalizowania ekranu przez gościa. Realny QEMU/WASM w workerze nadal nie jest podłączony.
- **Data:** 2026-12-22.
- **Baza:** `C:/Users/SzymonIzdebski/Documents/projects/Programlingo/libs/eos-forge`, HEAD `fc40047`, publiczne SDK `js/forge-runtime.js` oraz schemat `systems/schema.json`.
- **Charakter vnext:** **breaking major**. Zgodnie z decyzją Q3 nie utrzymujemy kompatybilności wstecznej: `system`, `engine`, `qemuModule`, `engineFactory` i `vm.system()` są usunięte z vnext. `/forge.js` jest teraz wyłącznie punktem wejścia vnext i wewnętrznie ładuje `vnext.js` (biblioteka zarządzania Web Workerami). Kod 1.x pozostał jako wewnętrzny bundle `forge.legacy.js` na potrzeby testów regresyjnych Inspectora, nie jako publiczne API.
- **Metoda:** stan faktyczny 1.x jest opisany osobno, żeby nie mieszać go z nowym API. Wszystkie decyzje Q1-Q15 są zamknięte w sekcji 14. Ograniczenia z kodu (PS/2, worker/main-thread, `/machine/`, `vm.fs`) są zachowane i oznaczone.

## 0. Legenda

| Oznaczenie | Znaczenie |
| --- | --- |
| **ISTNIEJE (1.x)** | Jest w dzisiejszym SDK. Opis faktów, nie obietnica dla vnext. |
| **VNEXT (ZDECYDOWANE)** | Element nowego API wynikający z decyzji Q1-Q15. Do implementacji przez Developera. |
| **PRZYSZŁE** | Poza pierwszą iteracją vnext; wymaga dowodu lub nowego ABI. |
| **NIEZWERYFIKOWANE** | Brak dowodu (E2E/prototypu). Nie opisywać jako działające. |
| **USUNIĘTE W VNEXT** | Istnieje w 1.x, ale świadomie nie wchodzi do vnext (Q3/Q9/Q10/Q12). |

---

## 1. Stan faktyczny 1.x (baza odniesienia, nie kontrakt vnext)

### 1.1 `Forge` - istniejące publiczne składowe

| Składowa | Stan faktyczny 1.x | W vnext |
| --- | --- | --- |
| `Forge.version` | `"1.0.0"` (wersja runtime'u SDK, nie `package.json`). | String wersji vnext (implementacja). |
| `Forge.create(options)` | Async; opcje `{ system, baseUrl?, qemuModule?, engineFactory? }`; zwraca `Promise<ForgeVM>`. | Tylko `{ manifest, runtime?, backend?, baseUrl?, signal?, diagnostics? }`; `system`, `qemuModule`, `engineFactory` **USUNIĘTE** (Q3/Q10). |
| `Forge.validateSystem(input, context?)` | `{ valid, errors, value }`; waliduje `forge-system/v1`. | Zastąpione `Forge.validateManifest(input, context?)`; `validateSystem` **USUNIĘTE** z vnext (Q3). |
| `Forge.diagnostics` | `attach`, `listVMs`, `sessions`, `registerModule`, `listModules`, `errors.ForgeDiagnosticsError`, `schemas`. | Bez zmian (P0 FROZEN); nadal addytywne. |
| `Forge.engines` | `["qemu-wasm"]` (zamrożone). | Zastąpione `Forge.backends()` (Q15); `engines` **USUNIĘTE** z vnext. |
| `Forge.errors` | `ForgeError`, `ForgeConfigError`, `ForgeResourceError`, `ForgeUnsupportedError`, `ForgeDiagnosticsError`. | Te same + nowe podklasy vnext (sekcja 9). |
| `Forge.limit` | `{ systemBytes: 262144, resources: { firmware: 16777216, kernel: 67108864, initrd: 67108864, media: 536870912 } }`. | Bez zmian; `systemBytes` dotyczy też manifestu. |
| `Forge._internal` | `{ fetchLimited, safeUrl, encoder, decoder }`. | Prywatne; vnext nie rozbudowuje. |

**Istniejące klasy błędów 1.x (fakty):**

| Klasa | `code` | Pola | Kiedy |
| --- | --- | --- | --- |
| `ForgeError` | z argumentu lub `FORGE_ERROR` | `message`, `code`, `details`, `cause` | Bazowa; `FORGE_START_ERROR`, `FORGE_PAUSE_ERROR`, `FORGE_RESUME_ERROR`, `FORGE_STOP_ERROR`, `FORGE_ENGINE_ERROR`. |
| `ForgeConfigError` | `FORGE_CONFIG_ERROR` | `(message, details?)` | Złe opcje, JSON, system, ścieżki, `display.mount` w złym stanie, path w `fs`. |
| `ForgeResourceError` | `FORGE_RESOURCE_ERROR` | `(message, details?)` | Pobieranie, HTTP != ok, limit rozmiaru. |
| `ForgeUnsupportedError` | `FORGE_UNSUPPORTED` | `(operation, reason)`, `details.operation` | `fs.readdir`, `fs.getFile`, brak staged asset, nieznany engine. |
| `ForgeDiagnosticsError` | `FORGE_DIAG_*` | `code`, `operation`, `module`, `recoverable`, `details`, `cause` | Inspector. |

### 1.2 `Forge.create` 1.x - przebieg (fakt, nie vnext)

1. `options` musi być zwykłym obiektem.
2. `options.system` musi być niepustym stringiem URL.
3. `safeUrl`: tylko `http:`/`https:`; `http:` tylko loopback (`localhost`, `127.0.0.1`, `[::1]`, `::1`); bez credentials, znaków kontrolnych; max 2048.
4. `fetchLimited`: `mode: 'cors'`, `credentials: 'omit'`, timeout 30 s, limit 256 KiB; błędy `ForgeResourceError`.
5. JSON; błąd parsowania → `ForgeConfigError`.
6. `validateSystem(parsed, { base, systemUrl })`; błędy → `ForgeConfigError` z `details.errors`.
7. `template: true` → `ForgeConfigError` z `details.template`.
8. Fabryka: `engineFactory` albo `ENGINES[system.engine]`; brak → `ForgeUnsupportedError`.
9. Inicjalizacja silnika; błąd → `ForgeError` z `FORGE_ENGINE_ERROR`; zasoby `eos.*`/`qemu.*` z `./machine/` względem `base`.
10. Zwraca `ForgeVM`; **nie startuje** i **nie montuje** displayu.

`qemuModule` (1.x) nadpisuje moduł QEMU; w obecnym kodzie **nie przechodzi przez `safeUrl`** (zaufanie strony). `engineFactory` nadpisuje fabrykę silnika. Oba **USUNIĘTE w vnext** (Q10).

### 1.3 `ForgeVM` 1.x - metody i własności

| Element | Stan faktyczny 1.x | W vnext |
| --- | --- | --- |
| `vm.display` | `capabilities` (`{framebuffer,serialConsole,keyboard,mouse}` stałe `true`), `mount(element)`, `unmount()`. | Bez zmian nazw; display **opcjonalny** (Q8), canvas w workerze przez OffscreenCanvas (kierunek). |
| `vm.fs` | `capabilities`, `readdir`, `getFile`, `readStagedAsset`. | Bez zmian; `readdir`/`getFile` zawsze `FORGE_UNSUPPORTED`; `readStagedAsset` tylko Emscripten FS. |
| `vm.start()` | Async; jeśli `_started`, zwraca `this`; `raw.run()`; błąd `FORGE_START_ERROR`. | Ta sama nazwa i kod błędu. |
| `vm.pause()` | Async; `FORGE_PAUSE_ERROR`. | Bez zmian. |
| `vm.resume()` | Async; `FORGE_RESUME_ERROR`. | Bez zmian. |
| `vm.stop()` | Async; `FORGE_STOP_ERROR`. | Bez zmian. |
| `vm.destroy()` | Async; czyści diagnostykę/display/listenery, `raw.destroy()`, `finally` czyści rejestr; zwraca `this`; brak gwarancji idempotencji w 1.x. | Ta sama nazwa; vnext ma być idempotentne (wymóg implementacyjny). |
| `vm.state()` | `new`, `ready`, `running`, `paused`, `stopped`, `error`, `unknown`. | Ten sam enum. |
| `vm.system()` | Zwraca zamrożoną kopię znormalizowanego systemu. | **USUNIĘTE**; zastąpione `vm.manifest()` (Q12). |
| `vm.on/off/emit` | Lista 10 nazw; payload `{type,name,code,message,msg}`; `on` zwraca unsubscribe; `off` zwraca `this`; `emit(event,message,code=0)`. | Ten sam styl subskrypcji `vm.on(name, handler)`; bez `vm.events`; `*` zostaje (Q14). |
| `vm.reset()` | Nie istnieje. | **DODANE**; dziś zawsze odrzuca `ForgeUnsupportedError` z kodem `FORGE_RESET_UNSUPPORTED` (Q13). |
| `vm.serial` | Nie istnieje publicznie; wewnętrzny `eos.sendText` (PTY). | **DODANE** `vm.serial.send(text)`; tylko serial/PTY (Q9). |
| `vm.input` | Nie istnieje. | **NIE WCHODZI**; `sendKey` usunięty (Q9). |

**Uwaga o `start()` po `stop()` w 1.x:** `_started` nie jest zerowane, więc publiczne `start()` po pierwszym sukcesie zwraca `this` bez restartu. W vnext `reset()` istnieje, ale na start rzuca `FORGE_RESET_UNSUPPORTED`; nie udajemy restartu przez `destroy` + `create`.

### 1.4 Display 1.x - fakty i korekta mitu „canvas przed start”

- `vm.display.mount(element)`:
  - wymaga DOM i elementu z `appendChild`; inaczej `ForgeConfigError`.
  - **canvas**: jeśli VM już wystartowała (`_started`), rzuca `ForgeConfigError` o treści `vm.display.mount(canvas) must be called before vm.start()`. Przed startem: zapisuje target, wywołuje `raw.mount('display', element)` asynchronicznie (błąd → event `warning`), powiadamia diagnostykę.
  - **inny element**: tworzy/uzupełnia `<pre>` i renderuje tekst z eventu `serial` (flush w rAF; w Node `queueMicrotask`); wywołuje `raw.mount('display')` (serial-only); działa też po starcie.
- `vm.display.unmount()`: odpina listener `serial`, anuluje rAF, zeruje target, powiadamia diagnostykę; zwraca `this`.
- **Fakt:** start bez zamontowanego canvasu jest dozwolony. Kod wymusza tylko „canvas przed start”, jeśli canvas ma być montowany; nie wymaga canvasu do startu i **nie emituje dziś ostrzeżenia** o braku displayu.
- Odczyt FORG i rysowanie: `requestAnimationFrame` na głównym wątku; QEMU rysuje w `Module.canvas`.
- „Display kick (auto-Enter)”: hack hosta przez PTY, nie mechanizm QEMU; nie jest dowodem wejścia.
- `display.capabilities` są stałe `true`; nie odzwierciedlają dynamicznie manifestu.

**Decyzja Q8 zmienia zachowanie vnext:** canvas nie jest wymagany; brak displayu → event `warning` z komunikatem w stylu `no display found`; start kontynuuje w trybie serial/headless. Canvas w vnext ma być obsługiwany w Web Workerze przez `OffscreenCanvas` (kierunek decyzji Q5/Q8), także po starcie, jeśli backend to wspiera; inaczej jawny `unsupported`/warning, nie cichy błąd.

### 1.5 Zdarzenia 1.x

Dozwolone nazwy: `ready, warning, error, state, boot, display, input, backend, serial, *`.

- Payload zamrożony: `{ type, name, code, message, msg }`.
- Brak `seq`, `ts`, `severity`, `data`, envelope `forge-event/v1`.
- `on` zwraca unsubscribe; `off` zwraca `this`; `emit(event, message, code=0)`; nieznana nazwa w `on`/`off` → `ForgeConfigError`.
- W `js/eos.js` eventy dowożone przez `setInterval(pump, 40)`; brak publicznych Workerów.
- Inspector ma odrębny strumień `forge-inspector.event/v1`.

### 1.6 `vm.fs` 1.x - ograniczenia (FROZEN)

| Element | Faktyczne zachowanie |
| --- | --- |
| `capabilities` | `{ guestFilesystem: false, readdir: false, getFile: false, stagedRuntimeAssets: true }`. |
| path | String niepusty, max 4096; inaczej `ForgeConfigError`. |
| `readdir(path)` | Zawsze odrzucone `ForgeUnsupportedError` (`FORGE_UNSUPPORTED`). |
| `getFile(path)` | Zawsze odrzucone `ForgeUnsupportedError` (`FORGE_UNSUPPORTED`). |
| `readStagedAsset(path)` | Czyta przez `raw.fs.read` → `state.emu.read_file` z Emscripten FS; tylko wstrzyknięte zasoby (kernel, initrd, firmware, media); **nie** FS gościa. Emulator nie działa → `Error('eos.fs.read: emulator is not running')`; brak pliku → `Error("eos.fs.read: filesystem is not available for '<file>'")`. |
| gość | Brak mostka; QEMU WASM bez 9p/virtfs. |

### 1.7 Diagnostyka/Inspector 1.x (P0 FROZEN)

- `Forge.diagnostics`: `attach`, `listVMs`, `sessions`, `registerModule`, `listModules`, `errors.ForgeDiagnosticsError`, `schemas` (`forge-inspector.*/v1`).
- `InspectorSession`: `status`, `modules`, `module`, `poll`, `onEvent`, `invoke`, `findings`, `snapshot`, `export`, `detach`; `keyboard`: `arm`, `disarm`, `clear`.
- Statusy: `ok | warn | error | unsupported`; agregacja `error > unsupported > warn > ok`; `ok` != `pass`.
- Reguły: brak sondy → `unsupported`, nigdy `pass`/`fail`; `pass` wymaga pełnego łańcucha DOM → Emscripten → QEMU input → PS/2 enqueue → IRQ1 bez overflow; synthetic/`isTrusted:false` nigdy `pass`; overflow unieważnia trace; `sendText`/PTY to `serial-pty`, nigdy `keyboard.*`; gość opcjonalny i `correlated`.
- Prywatność: domyślnie `redact`; `literal` jawny opt-in; zero storage/sieci.
- **ABI v1 (FROZEN):** nagłówek 64 B / 16×uint32, magic `0x504E4946`, `abiVersion: 1`, `recordSize: 64`, `capacity: 1024`; typ 1 = SDL input, 2 = PS/2 enqueue, 3 = PS/2 IRQ. Producent: pthread QEMU bez wywołań JS. Konsument 1.x: **główny wątek**, `HEAPU32`/`Atomics`; brak eksportu → `EXPORT_MISSING`/`unavailable`, nigdy `pass`/`fail`.
- **W vnext (Q7 A+):** konsument ABI v1 działa **w workerze**; do głównego wątku trafia cienka, wersjonowana warstwa transportu/RPC (kopie zdarzeń). Pełne ABI v2 dopiero, gdy wymusi to realne wymaganie. Bez synchronicznego czekania na głównym wątku; limity kolejki/overflow i test, że UI nie blokuje się przy zalewie zdarzeń.

### 1.8 DevTools 1.x

- `devtools.js` v1.1.0, statyczny, bez WASM i sieci; `forgeTools.init(vm?, options?)`, `detect()`, `help()`; domyślnie `modules: ['keyboard']`; pomocnicze `arm/disarm/clear/printStatus/pollNow/tail/find/chain/snapshot/exportJson/copyExport/download/watch`.
- Vnext nie zmienia DevTools; nadal opcjonalny konsument `Forge.diagnostics`.

### 1.9 Ograniczenia z kodu (zachowane w vnext)

| # | Ograniczenie | Status | Dowód |
| --- | --- | --- | --- |
| 1 | Main thread blokuje cykl futex `PROXY_TO_PTHREAD`; `ASYNCIFY`; workaround #22442. | potwierdzone | `js/qemu-wasm-module.js`, `js/eos.js`. |
| 2 | Brak resetu/restartu: `destroy` → `module.exit`. | potwierdzone | `js/eos.js`, `forge-runtime.js`. |
| 3 | Canvas przed `start()` jest wymagany tylko przy montowaniu canvasu; start bez canvasu dozwolony, ale bez ostrzeżenia. | potwierdzone | `forge-runtime.js:588-593`; Q8 zmienia to w vnext. |
| 4 | FORG czytany w `requestAnimationFrame` na głównym wątku; QEMU rysuje w `Module.canvas`. | potwierdzone | host/QEMU; Developer. |
| 5 | `sendText` działa przez serial/PTY; nie klawiatura. | potwierdzone | `js/eos.js`; brak publicznego `vm.input`. |
| 6 | SDL → PS/2 → gość: pełne E2E niezweryfikowane; ostatni przebieg `-nographic` (brak type-1), system ma `display.backend: "sdl"`. | NIEZWERYFIKOWANE | P0 ADR, QA/Developer. |
| 7 | „Display kick (auto-Enter)” to hack hosta przez PTY. | potwierdzone | Developer. |
| 8 | Brak mostka FS gościa; `readdir`/`getFile` zawsze `FORGE_UNSUPPORTED`; tylko Emscripten `readStagedAsset`. | potwierdzone | `forge-runtime.js:534-562`, `eos.js:483-493`. |
| 9 | Zasoby runtime/engine zawsze z `/machine/`; manifest nie może ich podać. | potwierdzone | `forge-runtime.js:412-498`, `schema.json`. |
| 10 | `safeUrl`: http/https, http tylko loopback, bez credentials/control chars, max 2048; `additionalProperties: false`. | potwierdzone | `forge-runtime.js:85-115`, `schema.json`. |
| 11 | Eventy VM przez `setInterval(pump, 40)`; brak publicznych Workerów. | potwierdzone | `js/eos.js:494-497`. |
| 12 | `qemu.worker.js` istnieje, ale przeniesienie QEMU+pthread do Web Workera i `MessageChannel` wymaga zmian w modułach; niezweryfikowane. | NIEZWERYFIKOWANE | Developer. |
| 13 | `OffscreenCanvas` nie ma dziś zastosowania, bo QEMU rysuje w `Module.canvas`; vnext ma to zmienić (Q8). | potwierdzone / kierunek vnext | Developer. |
| 14 | GOP nie jest publicznym API; wewnętrzne stany Inspectora nie są kontraktem. | potwierdzone | Developer; brak w SDK. |

---

## 2. Manifest vnext: `forge-manifest/v1` (bez `system`, bez `engine`)

### 2.1 Zasada

- Vnext przyjmuje **wyłącznie** `forge-manifest/v1`. `forge-system/v1` jest odrzucany z czytelnym błędem migracji (Q2/Q3).
- `manifest` może być **obiektem albo URL-em do JSON** (Q1). Obiekt jest traktowany jako zaufany input; przy ścieżkach względnych wymagany `baseUrl`.
- Manifest opisuje maszynę: pamięć, firmware, media, display, input. **Nie zawiera `engine`** ani żadnego wyboru runtime/backendu (Q2).
- Backend może zawęzić lub odrzucić deklarację `display`/`input` z czytelnym błędem; nie może jej po cichu zignorować (Q11).

### 2.2 Schemat `forge-manifest/v1`

```json
{
  "schema": "forge-manifest/v1",
  "name": "efi-shell-canvas",
  "description": "EFI Shell na canvasie",
  "notes": "",
  "memory": 134217728,
  "bootOrder": "hdd",
  "firmware": "uefi",
  "uefi": { "backend": "u-boot", "rom": "../machine/firmware/u-boot-x86_64-qfwvga.rom" },
  "kernel": "../machine/firmware/shellx64-bzimage.bin",
  "display": { "width": 1024, "height": 768, "depth": 32, "backend": "sdl" },
  "input": { "keyboard": "sdl", "mouse": "sdl" },
  "media": []
}
```

| Pole | Typ / ograniczenia | Domyślnie po normalizacji |
| --- | --- | --- |
| `schema` | `"forge-manifest/v1"` | wymagane |
| `name` | string 1..63 | wymagane |
| `description` | string max 2048, może być pusty | `""` |
| `notes` | string max 4096, może być pusty | `""` |
| `engine` | **ZAKAZANE** (nieznany klucz → błąd) | brak |
| `memory` | potęga dwójki, 16 MiB..1 GiB | wymagane |
| `template` | boolean | `false` |
| `bootOrder` | `auto \| floppy \| cdrom \| hdd` | `"auto"` |
| `firmware` | `bios \| uefi` | `"bios"` |
| `uefi` | tylko `backend (u-boot\|ovmf)`, `rom`, `code`, `vars`; URL max 2048; przy `uefi` wymagane `rom` albo para `code`+`vars`; zakaz mieszania | `backend: "u-boot"` przy `rom`, inaczej `"ovmf"` |
| `kernel` | URL string max 2048 | brak |
| `initrd` | URL string max 2048 | brak |
| `cmdline` | string max 4096 (jedyne pole z kontrolnymi znakami) | `""` |
| `ovmfCode`/`ovmfVars` | legacy OVMF pflash (oba razem albo żadne) | brak |
| `media` | max 8; `type`, `url` (wymagane), `async?`, `interface? virtio\|ide`, `transport? transitional\|modern` | `async:false`, `interface:"virtio"`, `transport:"transitional"` |
| `display` | tylko `width 1..8192`, `height 1..8192`, `depth 8\|16\|24\|32`, `backend sdl\|none` | `{width:1024,height:768,depth:32,backend:"sdl"}` |
| `input` | obiekt: `keyboard?: "sdl"\|"none"`, `mouse?: "sdl"\|"none"` (Q11) | `sdl` przy `display.backend:"sdl"`, `none` przy `"none"` |

**Walidacja semantyczna (z 1.x, zachowana):**
- nie-template musi mieć źródło bootu: `kernel`, co najmniej jeden `media`, albo `firmware: "uefi"`;
- przy `firmware: "uefi"` wymagane `uefi.rom` albo OVMF pflash (`uefi.code`+`uefi.vars` lub `ovmfCode`+`ovmfVars`); nie mieszać; pary kompletne;
- pola UEFI przy `firmware != "uefi"` → błąd;
- każdy URL zasobu przez `safeUrl` (http/https, http tylko loopback, bez credentials/control chars, max 2048);
- `additionalProperties: false` na wszystkich poziomach;
- `input` nie może wskazać `"sdl"`, jeśli backend nie ma displayu/wejścia SDL; backend odrzuca z `ForgeUnsupportedError` (Q11).

### 2.3 Migracja z `forge-system/v1` (breaking)

| `forge-system/v1` (1.x) | `forge-manifest/v1` (vnext) | Uwaga |
| --- | --- | --- |
| `schema: "forge-system/v1"` | `schema: "forge-manifest/v1"` | Wymagana zmiana. |
| `name`, `description`, `notes` | bez zmian | Bez zmian ograniczeń. |
| `engine: "qemu-wasm"` | **usunięte** | Wybór backendu tylko w `Forge.create({ backend })`. |
| `memory`, `template`, `bootOrder`, `firmware`, `cmdline`, `kernel`, `initrd` | bez zmian | Bez zmian. |
| `uefi { backend, rom, code, vars }` | bez zmian | Walidacja jak dziś. |
| `ovmfCode`/`ovmfVars` | bez zmian (legacy) | Nowe manifesty powinny używać `uefi.code`/`uefi.vars`. |
| `media[]` | bez zmian | Normalizacja jak wyżej. |
| `display` | bez zmian | `backend: "sdl"\|"none"`. |
| brak | `input` (nowe, opcjonalne) | Deklaracja intencji; backend może zawęzić. |
| `Forge.create({ system })` | `Forge.create({ manifest })` | `system` odrzucane w vnext. |
| `qemuModule`, `engineFactory` | **usunięte** | Zastąpione rejestracją backendu (Q10/Q15). |

**Przykład migracji:**

```diff
- "schema": "forge-system/v1",
+ "schema": "forge-manifest/v1",
- "engine": "qemu-wasm",
```

```js
// 1.x
const vm = await Forge.create({ system: "/systems/efi-shell-canvas-vga.json" });

// vnext
const vm = await Forge.create({
  manifest: "/systems/efi-shell-canvas-vga.json",
  runtime: "vnext",
  backend: { type: "qemu-wasm" },
});
```

**Błąd migracji:** `forge-system/v1` w vnext → `ForgeManifestError` (`FORGE_MANIFEST_ERROR`) z komunikatem `legacy forge-system/v1 is not supported in vnext; migrate to forge-manifest/v1`.

### 2.4 Ładowanie i walidacja

- `manifest` URL: `safeUrl` + `fetchLimited` (256 KiB, 30 s), JSON, `validateManifest`.
- `manifest` obiekt: walidacja od razu; `baseUrl` wymagany, jeśli zawiera ścieżki względne; obiekt nie jest pobierany sieciowo.
- Błędy: pobranie/rozmiar → `ForgeResourceError`; parsowanie/walidacja/konflikt → `ForgeManifestError`; `template: true` → `ForgeManifestError` z `details.template`.
- Zasoby runtime/backendu (`eos.*`, `qemu.*`) **nigdy** z manifestu; zawsze origin SDK `/machine/`.
- `Forge.validateManifest(input, context?)` → `{ valid, errors, value }` (nowe, vnext). `validateSystem` usunięte z vnext.

---

## 3. Runtime i backend (rozdzielone)

### 3.1 Pojęcia

| Pojęcie | Odpowiada za | Przykład |
| --- | --- | --- |
| **manifest** | Opis maszyny (pamięć, firmware, media, display/input). | `forge-manifest/v1` |
| **runtime** | Warstwa wykonawcza SDK: fasada, lifecycle, transport (worker/RPC). | `"vnext"` |
| **backend** | Silnik emulacji podpięty pod runtime. | `{ type: "qemu-wasm" }` |

### 3.2 Kontrakt `Forge.create` vnext

```js
const vm = await Forge.create({
  manifest: "/systems/efi-shell-canvas-vga.json", // URL lub obiekt (Q1)
  runtime: "vnext",                              // domyślnie "vnext" (Q4)
  backend: { type: "qemu-wasm" },                // domyślnie qemu-wasm
  baseUrl: undefined,
  signal: undefined,
  diagnostics: false,
});
```

| Opcja | Wymagane | Znaczenie |
| --- | --- | --- |
| `manifest` | tak | URL string albo obiekt `forge-manifest/v1`. |
| `runtime` | nie | Tylko `"vnext"`; inna wartość → `ForgeUnsupportedError`, bez fallbacku. |
| `backend` | nie | `{ type, module?, options? }`; domyślnie `{type:"qemu-wasm"}`; nieznany typ → `ForgeUnsupportedError`. |
| `baseUrl` | nie | Baza dla względnych ścieżek; wymagana dla obiektu z ścieżkami względnymi. |
| `signal` | nie | `AbortSignal` anulujący pobieranie/inicjalizację. |
| `diagnostics` | nie | `false` domyślnie; `true`/opcje powodują `Forge.diagnostics.attach` po create. |

**Odrzucane w vnext:** `system`, `qemuModule`, `engineFactory` (Q3/Q10) → `ForgeConfigError` z komunikatem o usunięciu i wskazaniem nowego pola.

### 3.3 Rejestracja backendów (Q15)

```js
Forge.registerBackend({
  type: "qemu-wasm",
  apiVersion: 1,
  capabilities: {
    display: ["sdl", "none"],
    input: { keyboard: "sdl", mouse: true, serialText: true },
    filesystem: { stagedRuntimeAssets: true, guestFilesystem: false },
    workers: true,
    reset: false,
    gop: false
  },
  create(context) { /* BackendInstance */ }
});

Forge.backends(); // ["qemu-wasm", ...]
```

- `registerBackend` jest publiczne i addytywne; duplikat `type` → `ForgeConfigError` (albo `ForgeUnsupportedError`), zależnie od decyzji implementacyjnej.
- Backend musi odwzorować: `run/start`, `pause`, `resume`, `stop`, `destroy`, `state()`, `event(name, listener)`, `mount('display', element?)`, `fs.read`, hooki diagnostyczne.
- Backend deklaruje capabilities; publiczne API wystawia tylko to, co backend zadeklaruje. Brak capability → `ForgeUnsupportedError`, nie ciche podstawienie.
- Zasoby backendu/workerów: tylko origin SDK `/machine/` lub jawna allowlista; `backend.module` walidowany; brak dowolnych URLi (MUST).

### 3.4 Bezpieczeństwo ścieżek (MUST)

- Manifest nie może zawierać pól wykonawczych (`engine`, `runtime`, `backend`, `module`, `script`, `factory`); `additionalProperties: false`.
- Zasoby gościa (kernel, initrd, firmware, media) przez `safeUrl`, względem URL manifestu.
- Zasoby runtime/backendu zawsze z `/machine/`; `backend.module` tylko origin SDK/allowlista.
- `http:` dozwolone tylko dla loopback; brak credentials; max 2048; brak `file:`, `data:`, `blob:`, `javascript:`.

---

## 4. `vnext.js` - biblioteka zarządzania Web Workerami ładowana przez `/forge.js` (ZDECYDOWANE)

> **Decyzja Q5/Q6/Q7/Q8:** `vnext.js` zarządza Web Workerami; używamy współdzielonej pamięci (`SharedArrayBuffer`, COOP+COEP); Inspector działa jako konsument ABI v1 **w workerze** plus cienka wersjonowana warstwa transportu/RPC; canvas w workerze przez `OffscreenCanvas`; brak synchronicznego czekania na głównym wątku; limity kolejki/overflow i test, że UI nie blokuje się przy zalewie zdarzeń.
>
> **Status implementacji: NIEZWERYFIKOWANE.** Obecny `qemu.worker.js` to worker Emscripten/pthread i nie eksportuje bezpośrednich funkcji na main thread. Przeniesienie całej maszyny do workera wymaga zmian w module QEMU/SDL. Kierunek jest zatwierdzony; dowód należy do implementacji.

### 4.1 Architektura

```mermaid
flowchart LR
  subgraph MAIN["Główny wątek (cienka fasada)"]
    A["vnext.js / ForgeVM"] --> B["DOM: canvas/pre (opcjonalny)"]
    A --> C["keydown/mouse/focus"]
    A --> D["vm.on(name, handler)"]
    A --> E["Forge.diagnostics session (kopie)"]
  end
  subgraph WORKER["Web Worker (backend + QEMU)"]
    F["QEMU WASM + pthread + Asyncify"]
    G["SDL2 display/input"]
    H["PS/2 queue + IRQ1"]
    I["native probe ring (ABI v1 consumer)"]
  end
  A -- "RPC: id, op, payload (bez synchronicznego czekania)" --> F
  WORKER -- "event stream + seq" --> A
  WORKER -- "OffscreenCanvas / frame transfer (kierunek)" --> B
```

- Główny wątek: DOM, fokus, przechwytywanie wejścia, publiczne eventy, prezentacja klatek, sesja Inspectora jako fasada.
- Worker: QEMU WASM, pthread, SDL/PS2, pętla FORG, konsument pierścienia ABI v1.
- Współdzielona pamięć: `SharedArrayBuffer` + `Atomics` dla buforów/ringów; wymaga COOP/COEP. Brak izolacji → jawny `ForgeWorkerError`/`ForgeUnsupportedError`, bez fallbacku.

### 4.2 Kontrakt transportu (wersjonowany)

```ts
type RpcRequest =
  | { v: 1; id: number; op: "create"; manifest: NormalizedManifest; options: BackendOptions }
  | { v: 1; id: number; op: "start" | "pause" | "resume" | "stop" | "destroy" | "reset" }
  | { v: 1; id: number; op: "display.mount"; kind: "canvas" | "serial" }
  | { v: 1; id: number; op: "display.unmount" }
  | { v: 1; id: number; op: "serial.send"; text: string }
  | { v: 1; id: number; op: "fs.readStagedAsset"; path: string }
  | { v: 1; id: number; op: "diagnostics.attach" | "diagnostics.poll" | "diagnostics.detach" };

type RpcReply =
  | { v: 1; id: number; ok: true; result?: unknown }
  | { v: 1; id: number; ok: false; error: { name: string; code: string; message: string; details?: unknown } };

type EventMessage = {
  v: 1;
  seq: number;
  type: "ready" | "warning" | "error" | "state" | "boot" | "display" | "input" | "backend" | "serial";
  payload: { type: string; name: string; code: number; message: string; msg: string };
};
```

**Zasady:**
- Główny wątek **nie wywołuje** eksportów WASM i **nie czeka synchronicznie** (`Atomics.wait` w pętli zabronione).
- Sterowanie (`create/start/pause/resume/stop/destroy/reset`) serializowane; `serial.send` i `fs.readStagedAsset` w kolejności; eventy mają `seq`.
- Błędy mapują się na istniejące klasy/kody; worker nie może zgubić błędu startu.
- Kolejki mają twarde limity; overflow jest jawny (`dropped`, `overflow`, `gap`), nie cichy. Eventy sterujące nigdy nie są gubione; `serial` mogą być grupowane; klatki mogą być koalescowane (najnowsza wygrywa).
- `destroy`: RPC, oczekiwanie na zakończenie, `terminate()`, zwolnienie SAB/listenerów; brak osieroconych workerów.
- `display.mount(canvas)` w vnext: rejestracja w fasadzie; worker tworzy `OffscreenCanvas` i przenosi go do SDL; dozwolone przed lub po starcie, jeśli backend wspiera; inaczej warning/`unsupported`.
- Test niefunkcjonalny (wymagany): zalew eventów `serial`/`display` nie blokuje UI; mierzymy czas odpowiedzi main thread i brak `Atomics.wait`.

### 4.3 ABI v1 w workerze (Q7 A+)

- Konsument pierścienia ABI v1 działa w workerze (producent nadal QEMU pthread); brak zmian pól/offsetów/typów.
- Do głównego wątku trafiają **kopie** eventów/findingów przez RPC; `seq`/kolejność zachowane; `Forge.diagnostics` i schematy bez zmian.
- Pełne ABI v2 dopiero, gdy realne wymaganie wymusi (np. współdzielony ring między workerem a main thread bez kopii); nie teraz.
- Dopóki brak dowodu: warstwy niezweryfikowane w workerze są `unsupported`/`inconclusive`, nigdy fałszywe `pass`/`fail`.

### 4.4 PS/2, serial, display w workerze

- **PS/2:** DOM keydown na main → RPC → SDL2/Emscripten → QEMU input → PS/2 enqueue → IRQ1. Pełne E2E **NIEZWERYFIKOWANE**; `vm.serial.send` nie jest dowodem klawiatury.
- **Serial/PTY:** `vm.serial.send(text)` → RPC → PTY; nigdy `keyboard.*`.
- **Framebuffer:** kierunek Q8: worker renderuje do `OffscreenCanvas`/bufora i przekazuje klatkę do main; wymaga zmian w module QEMU/SDL i dowodu wydajności. Do czasu wdrożenia zachować obecny odczyt FORG na rAF (nie blokować main thread nowymi synchronicznymi eksportami).
- **GOP:** brak publicznego API; `capabilities.gop: false` do czasu osobnego modułu. Wewnętrzne stany Inspectora nie są kontraktem.

---

## 5. Display, framebuffer, GOP, PS/2 - stan i kierunek

| Obszar | 1.x | Vnext (ZDECYDOWANE) | Ryzyko |
| --- | --- | --- | --- |
| Canvas framebuffer | `mount(canvas)` przed startem, jeśli canvas; rAF na main | Canvas **opcjonalny**; brak displayu → `warning` `no display found`; worker + `OffscreenCanvas` (kierunek); mount także po starcie, jeśli backend wspiera | OffscreenCanvas wymaga zmian QEMU/SDL; niezweryfikowane |
| Serial console `<pre>` | `mount(element)` nie-canvas; event `serial` | Bez zmian | Brak |
| `display.backend: "none"` | Serial-only | Bez zmian; brak warningu, bo display świadomie wyłączony | Brak |
| Brak displayu | Start dozwolony, brak ostrzeżenia | `warning` `no display found`; start kontynuuje | Trzeba zdefiniować, czy QEMU SDL startuje bez canvasu; do weryfikacji |
| `display.size/screenshot/mode/frame` | Brak | PRZYSZŁE; nie obiecywać | Wymaga backendu |
| GOP | Brak publicznego API | PRZYSZŁE; `capabilities.gop:false` | Brak modułu/dowodu |
| SDL → PS/2 → IRQ1 → gość | Częściowo obserwowane; E2E brak | Bez zmian; `serial.send` nie jest dowodem | E2E otwarte |
| `serial.send` | Wewnętrzny `eos.sendText` | Publiczne `vm.serial.send(text)` | Tylko serial/PTY |
| Mysz | Wewnętrzna QEMU/DOM | Brak publicznego API (PRZYSZŁE) | Brak |
| Display kick (auto-Enter) | Hack hosta przez PTY | Nie jest API; docelowo zbędny | Nie dokumentować jako wejście |

---

## 6. `vm.serial` - jedyne publiczne wejście tekstowe (Q9)

Dziś `ForgeVM` nie ma `vm.input` ani publicznego `sendText`. Vnext dodaje:

```js
vm.serial.capabilities
// { text: true, route: "serial-pty" }

await vm.serial.send("ver\r");   // serial/PTY, NIE klawiatura
```

- `vm.serial.send(text)` → PTY/COM1; **nigdy** `keyboard.*` w Inspectorze; nie jest dowodem SDL/PS/2.
- Brak `sendKey`, brak `vm.input`, brak syntetycznych skancodów w publicznym API (Q9).
- `vm.serial.send` jest async; w workerze to RPC `serial.send` z zachowaniem kolejności.
- Mysz i klawiatura PS/2 pozostają wewnętrzne/niezweryfikowane; nie ma publicznego API do ich symulacji.
- `vm.on("serial", handler)` nadal dostarcza wyjście serialu (nie mylić z `send`).

---

## 7. Zdarzenia (Q14)

- **Subskrypcja przez `vm.on(name, handler)`**; `on` zwraca `unsubscribe`, `off` zwraca `this`, `emit(event, message, code=0)`.
- **Bez `vm.events`** i bez nowego envelope w pierwszej iteracji; `vm.on` pozostaje jedynym stylem.
- `*` zostaje jako jawny wildcard (uzasadniony: logowanie/debug i zbiorczy nasłuch); `emit` dostarcza do `name` i `*`.
- Pusty string `""` jest catch-all (decyzja użytkownika Q14): `vm.on("", cb)` nasłuchuje wszystkich zdarzeń. `*` również pozostaje jako jawny wildcard (alias/catch-all).
- Payload bez zmian: `{ type, name, code, message, msg }`.
- Nowe nazwy zdarzeń mogą być tylko dodawane (np. `worker.error`, `display.mode` w przyszłości); istniejące 10 nazw bez zmian.
- Inspector (`forge-inspector.event/v1`) pozostaje odrębnym strumieniem; nie miesza się z `vm.on`.
- W workerze eventy są kopiowane z `seq`; main thread mapuje je na dotychczasowy payload.

---

## 8. `runtime.info()` i workery

- Vnext: `vm.runtime.info()` → `{ runtime:"vnext", backend:"qemu-wasm", execution:"worker", crossOriginIsolated:boolean, mainThreadBlocking:"possible"|"none"|"unknown" }`.
- Publiczne API **nie eksponuje** surowych `Worker`, `SharedArrayBuffer`, `MessagePort` ani wskaźników WASM.
- `vnext.js` zarządza workerami wewnętrznie; klient widzi tylko fasadę, eventy i `runtime.info()`.
- `execution` jest zawsze `"worker"` w vnext (Q5); brak trybu main-thread w vnext. Jeśli środowisko nie wspiera Worker/SAB/COOP+COEP → jawny błąd, bez fallbacku.

---

## 9. Błędy

**Istniejące 1.x (FROZEN):** `ForgeError` (`FORGE_ERROR`), `ForgeConfigError` (`FORGE_CONFIG_ERROR`), `ForgeResourceError` (`FORGE_RESOURCE_ERROR`), `ForgeUnsupportedError` (`FORGE_UNSUPPORTED`), `ForgeDiagnosticsError` (`FORGE_DIAG_*`); `FORGE_START_ERROR`, `FORGE_PAUSE_ERROR`, `FORGE_RESUME_ERROR`, `FORGE_STOP_ERROR`, `FORGE_ENGINE_ERROR`.

**Vnext (ZDECYDOWANE/PLANOWANE):**

| Klasa / element | Bazuje na | Kod | Kiedy |
| --- | --- | --- | --- |
| `ForgeManifestError` | `ForgeConfigError` | `FORGE_MANIFEST_ERROR` | Pobranie/parsowanie/walidacja manifestu; legacy `forge-system/v1`; `template`. |
| `ForgeBackendError` | `ForgeError` | `FORGE_BACKEND_ERROR` | Inicjalizacja/rejestracja backendu. |
| `ForgeWorkerError` | `ForgeError` | `FORGE_WORKER_ERROR` | Brak Workera/SAB/COOP+COEP, awaria workera. |
| `ForgeResetUnsupportedError` | `ForgeUnsupportedError` | `FORGE_RESET_UNSUPPORTED` | `vm.reset()` dziś zawsze, bo `module.exit` jest nieodwracalne. |
| `Forge.isForgeError(error)` | helper | - | Sprawdza `instanceof ForgeError` (z ostrożnością cross-realm). |

- `code` stabilny; `message` może się zmieniać; `details` bez sekretów i tokenów URL.
- Błąd backendu/workera nie może zostawić działającego timera/pthreada/workera.
- Brak capability → `ForgeUnsupportedError`, nie ciche podstawienie.

---

## 10. TypeScript - definicje vnext

```ts
export type RuntimeId = "vnext";
export type BackendType = "qemu-wasm" | (string & {});

export interface ForgeStatic {
  readonly version: string;
  create(options: ForgeCreateOptions): Promise<ForgeVM>;
  validateManifest(input: unknown, context?: ValidationContext): ValidationResult<ForgeManifest>;
  registerBackend(definition: BackendDefinition): void;
  backends(): readonly BackendType[];
  readonly diagnostics: ForgeDiagnosticsApi;
  readonly errors: {
    ForgeError: typeof ForgeError;
    ForgeConfigError: typeof ForgeConfigError;
    ForgeResourceError: typeof ForgeResourceError;
    ForgeUnsupportedError: typeof ForgeUnsupportedError;
    ForgeManifestError: typeof ForgeManifestError;
    ForgeBackendError: typeof ForgeBackendError;
    ForgeWorkerError: typeof ForgeWorkerError;
    ForgeResetUnsupportedError: typeof ForgeResetUnsupportedError;
    ForgeDiagnosticsError: typeof ForgeDiagnosticsError;
  };
  readonly limit: {
    readonly systemBytes: number;
    readonly resources: Readonly<{ firmware: number; kernel: number; initrd: number; media: number }>;
  };
}

export interface ForgeCreateOptions {
  manifest: string | ForgeManifest;
  runtime?: RuntimeId;                 // default "vnext"
  backend?: BackendRef;                // default { type: "qemu-wasm" }
  baseUrl?: string | URL;
  signal?: AbortSignal;
  diagnostics?: boolean | DiagnosticsAttachOptions;
}

export interface BackendRef {
  type: BackendType;
  module?: string;                     // tylko origin SDK / allowlista
  options?: Record<string, unknown>;
}

export interface BackendDefinition {
  type: BackendType;
  apiVersion: 1;
  capabilities: BackendCapabilities;
  create(context: BackendContext): Promise<BackendInstance>;
}

export interface BackendCapabilities {
  display: Array<"sdl" | "none">;
  input: { keyboard: "sdl" | false; mouse: boolean; serialText: boolean };
  filesystem: { stagedRuntimeAssets: boolean; guestFilesystem: boolean };
  workers: boolean;
  reset: boolean;
  gop: boolean;
}

export interface BackendInstance {
  start(): Promise<void>; pause(): Promise<void>; resume(): Promise<void>;
  stop(): Promise<void>; destroy(): Promise<void>; reset(): Promise<void>;
  state(): VmState;
  event(name: ForgeEventName, listener: (payload: ForgeEventPayload) => void): () => void;
  mount(kind: "display", element?: HTMLElement): Promise<void> | void;
  fs?: { read(path: string): Promise<Uint8Array> };
}

export interface ValidationContext { base?: string | URL; systemUrl?: string | URL; }
export interface ValidationResult<T> { valid: boolean; errors: string[]; value: T | null; }

export interface ForgeManifest {
  schema: "forge-manifest/v1";
  name: string;
  description?: string;
  notes?: string;
  memory: number;
  template?: boolean;
  bootOrder?: "auto" | "floppy" | "cdrom" | "hdd";
  firmware?: "bios" | "uefi";
  uefi?: { backend?: "u-boot" | "ovmf"; rom?: string; code?: string; vars?: string };
  kernel?: string;
  initrd?: string;
  cmdline?: string;
  ovmfCode?: string;
  ovmfVars?: string;
  media?: ForgeMedia[];
  display?: ForgeDisplayConfig;
  input?: ForgeInputConfig;
}

export interface ForgeMedia {
  type: "fda" | "fdb" | "cdrom" | "hda" | "hdb" | "multiboot";
  url: string;
  async?: boolean;
  interface?: "virtio" | "ide";
  transport?: "transitional" | "modern";
}

export interface ForgeDisplayConfig {
  width?: number; height?: number; depth?: 8 | 16 | 24 | 32;
  backend?: "sdl" | "none";
}

export interface ForgeInputConfig {
  keyboard?: "sdl" | "none";
  mouse?: "sdl" | "none";
}

export type VmState = "new" | "ready" | "running" | "paused" | "stopped" | "error" | "unknown";
export type ForgeEventName = "ready" | "warning" | "error" | "state" | "boot" | "display" | "input" | "backend" | "serial" | "*";

export interface ForgeEventPayload {
  readonly type: string;
  readonly name: string;
  readonly code: number;
  readonly message: string;
  readonly msg: string;
}

export interface ForgeVM {
  readonly display: DisplayApi;
  readonly fs: FsApi;
  readonly serial: SerialApi;
  readonly runtime: RuntimeInfoApi;
  start(): Promise<this>;
  pause(): Promise<this>;
  resume(): Promise<this>;
  stop(): Promise<this>;
  destroy(): Promise<this>;
  reset(): Promise<this>;                 // dziś zawsze FORGE_RESET_UNSUPPORTED
  state(): VmState;
  manifest(): Readonly<ForgeManifest>;
  on(event: ForgeEventName, listener: (event: ForgeEventPayload) => void): () => void;
  off(event: ForgeEventName, listener: (event: ForgeEventPayload) => void): this;
  emit(event: string, message: string, code?: number): this;
}

export interface DisplayApi {
  readonly capabilities: Readonly<{ framebuffer: boolean; serialConsole: boolean; keyboard: boolean; mouse: boolean; gop: boolean }>;
  mount(element: HTMLElement): this;
  unmount(): this;
}

export interface FsApi {
  readonly capabilities: Readonly<{ guestFilesystem: false; readdir: false; getFile: false; stagedRuntimeAssets: true }>;
  readdir(path: string): Promise<never>;
  getFile(path: string): Promise<never>;
  readStagedAsset(path: string): Promise<Uint8Array>;
}

export interface SerialApi {
  readonly capabilities: Readonly<{ text: true; route: "serial-pty" }>;
  send(text: string): Promise<void>;
}

export interface RuntimeInfoApi {
  info(): Readonly<{
    runtime: RuntimeId; backend: BackendType;
    execution: "worker";
    crossOriginIsolated: boolean;
    mainThreadBlocking: "possible" | "none" | "unknown";
  }>;
}

export declare class ForgeError extends Error {
  code: string; details: Record<string, unknown>; cause?: unknown;
  constructor(message: string, code?: string, details?: Record<string, unknown>);
}
export declare class ForgeConfigError extends ForgeError { constructor(message: string, details?: Record<string, unknown>); }
export declare class ForgeResourceError extends ForgeError { constructor(message: string, details?: Record<string, unknown>); }
export declare class ForgeUnsupportedError extends ForgeError { constructor(operation: string, reason: string); }
export declare class ForgeManifestError extends ForgeConfigError { constructor(message: string, details?: Record<string, unknown>); }
export declare class ForgeBackendError extends ForgeError { constructor(message: string, details?: Record<string, unknown>); }
export declare class ForgeWorkerError extends ForgeError { constructor(message: string, details?: Record<string, unknown>); }
export declare class ForgeResetUnsupportedError extends ForgeUnsupportedError {
  readonly code: "FORGE_RESET_UNSUPPORTED";
}
export declare class ForgeDiagnosticsError extends ForgeError {
  operation?: string; module?: string; recoverable?: boolean;
}
```

Typy diagnostyczne (`ForgeDiagnosticsApi`, `InspectorSession`, schematy) pozostają jak w `docs/INSPECTOR.md` i ADR P0.

---

## 11. Przykłady

### 11.1 Vnext - minimalny (bez displayu, Q8)

```js
import Forge from "https://forge.launchpage.pl/forge.js";

const vm = await Forge.create({
  manifest: "/systems/efi-shell-canvas-vga.json",
  runtime: "vnext",
  backend: { type: "qemu-wasm" },
});

vm.on("warning", (e) => console.warn(e.message)); // np. "no display found"
vm.on("serial", (e) => console.log("[serial]", e.message));

await vm.start();          // bez canvasu: warning + serial/headless
await vm.serial.send("ver\r");

await vm.stop();
await vm.destroy();
```

### 11.2 Vnext - canvas w workerze (kierunek Q8)

```js
const vm = await Forge.create({
  manifest: {
    schema: "forge-manifest/v1",
    name: "efi-shell",
    memory: 134217728,
    firmware: "uefi",
    uefi: { backend: "u-boot", rom: "../machine/firmware/u-boot-x86_64-qfwvga.rom" },
    kernel: "../machine/firmware/shellx64-bzimage.bin",
    display: { width: 1024, height: 768, depth: 32, backend: "sdl" },
    input: { keyboard: "sdl", mouse: "sdl" },
  },
  baseUrl: "/systems/",
  runtime: "vnext",
  backend: { type: "qemu-wasm" },
});

vm.display.mount(document.querySelector("#screen")); // worker: OffscreenCanvas
await vm.start();

const session = await Forge.diagnostics.attach(vm, { modules: ["keyboard"] });
session.onEvent((batch) => console.log(batch.events));

await vm.stop();
await vm.destroy();
```

### 11.3 `reset()` (Q13)

```js
try {
  await vm.reset(); // dziś zawsze ForgeUnsupportedError / FORGE_RESET_UNSUPPORTED
} catch (error) {
  if (error.code === "FORGE_RESET_UNSUPPORTED") {
    // oczekiwane: brak natywnego restartu (module.exit)
  }
}
```

---

## 12. Zmiany względem 1.x (breaking, zgodnie z Q3)

| Obszar | 1.x | Vnext |
| --- | --- | --- |
| Tworzenie | `{system, baseUrl?, qemuModule?, engineFactory?}` | `{manifest, runtime?, backend?, baseUrl?, signal?, diagnostics?}` |
| Schemat | `forge-system/v1` z `engine` | `forge-manifest/v1` bez `engine`; `system` odrzucone |
| Silnik | `engine` w systemie | `backend.type`; `registerBackend` |
| Runtime | brak pojęcia | `runtime:"vnext"` domyślnie; tylko vnext |
| `vm.system()` | istnieje | usunięte; `vm.manifest()` |
| `vm.reset()` | brak | istnieje; dziś `FORGE_RESET_UNSUPPORTED` |
| Display | canvas wymagany do canvasu; start bez canvasu bez warningu | canvas opcjonalny; brak → warning `no display found`; OffscreenCanvas w workerze (kierunek) |
| Wejście | brak publiczne; wewnętrzny `sendText` | `vm.serial.send()`; bez `sendKey`/`vm.input` |
| Zdarzenia | `vm.on/off/emit`, 10 nazw | ten sam styl; bez `vm.events`; `*` zostaje |
| Workery | brak publiczne; pump 40 ms | `vnext.js` zarządza Workerami; SAB/COOP+COEP; brak surowych handle |
| Diagnostyka | ABI v1 konsument na main | ABI v1 konsument w workerze + RPC; bez sync wait |
| Błędy | 5 klas | + `ForgeManifestError`, `ForgeBackendError`, `ForgeWorkerError`; reset code |
| `vm.fs` | `readStagedAsset`, `readdir/getFile` unsupported | bez zmian |
| TypeScript | brak | pełne definicje vnext |

---

## 13. Ryzyka i niespójności decyzji (ważne dla Developera)

1. **Q5/Q6 worker + SAB:** przeniesienie QEMU+pthread+SDL do Web Workera jest niezweryfikowane; `qemu.worker.js` dziś nie eksportuje funkcji na main. `SharedArrayBuffer` wymaga COOP+COEP, co zmienia deployment (nagłówki, hosting, iframe). Brak izolacji musi być jawnym `ForgeWorkerError`, nie cichym fallbackiem.
2. **Q8 canvas/OffscreenCanvas:** dziś QEMU rysuje w `Module.canvas`; `OffscreenCanvas` wymaga zmian w module QEMU/SDL. Start bez canvasu jest możliwy, ale obecny kod nie emituje `no display found`; vnext musi dodać warning i zdefiniować, czy QEMU SDL startuje bez canvasu (do weryfikacji). Mount canvasu po starcie w workerze jest kierunkiem, nie faktem.
3. **Q14 eventy (domknięte):** zgodnie z dosłowną decyzją użytkownika `vm.on("", cb)` jest catch-all (nasłuch wszystkich zdarzeń); `*` również zostaje. Implementacja/kod muszą to odzwierciedlać.
4. **Q7 ABI v1 w workerze:** ABI v1 zakłada konsumenta na głównym wątku; przeniesienie konsumenta do workera jest wykonalne, ale wymaga mostu i testu, że kopie eventów nie gubią `seq`/overflow. Pełne ABI v2 odłożone.
5. **Q13 reset:** `module.exit` jest nieodwracalne; `reset()` może tylko rzucać `FORGE_RESET_UNSUPPORTED`. Nie udawać restartu przez `destroy` + `create` (zmiana tożsamości VM/listenerów).
6. **Q9 serial:** `vm.serial.send` to PTY, nie klawiatura; Inspector nie może generować `keyboard.*`. PS/2 pozostaje niezweryfikowane.
7. **Q3 breaking:** usunięcie `system`, `engine`, `qemuModule`, `engineFactory`, `vm.system()` wymaga migracji wszystkich stron i testów; obecny 1.x zostaje jako osobna gałąź, ale vnext nie może go cicho udawać.
8. **Q10 ścieżki:** `backend.module` musi być z `/machine/`/allowlisty; stary `qemuModule` nie był walidowany `safeUrl`, więc vnext nie może powtórzyć tej luki.
9. **Q11 input:** deklaracja `input` w manifeście może zostać zawężona/odrzucona przez backend; trzeba zdefiniować czytelne kody błędów i nie obiecywać `sdl`, jeśli backend go nie ma.
10. **`vm.fs`:** `readdir`/`getFile` zawsze `FORGE_UNSUPPORTED`; `readStagedAsset` tylko Emscripten FS; nie nazywać tego FS gościa.
11. **PS/2 E2E:** nadal otwarte; brak dowodu = `unsupported`/`inconclusive`, nigdy `pass`/`fail`.

---

## 14. Decyzje użytkownika Q1-Q15 (zamknięte)

| ID | Decyzja | Konsekwencja w dokumencie |
| --- | --- | --- |
| Q1 | `manifest` jako **obiekt LUB URL** do JSON. | Sekcja 2.4: oba warianty; obiekt zaufany, `baseUrl` dla ścieżek względnych. |
| Q2 | **Bez `engine`** w manifeście. | `forge-manifest/v1` nie ma `engine`; nieznany klucz → błąd. |
| Q3 | **Zero kompatybilności wstecznej**, `system` ucięte. | Vnext tylko `manifest`; `system`, `validateSystem`, `vm.system()` usunięte; 1.x osobno. |
| Q4 | Domyślnie `runtime: "vnext"`. | Sekcja 3.2; inne runtime → błąd. |
| Q5 | `vnext.js` zarządza Web Workerami. | Sekcja 4: fasada main + worker backend; brak surowych handle. |
| Q6 | Współdzielona pamięć (`SharedArrayBuffer`, COOP+COEP). | Sekcja 4: SAB/Atomics; brak izolacji → jawny błąd. |
| Q7 | A+: ABI v1 konsument w workerze + cienka wersjonowana warstwa RPC; ABI v2 później; bez sync wait; limity kolejki/overflow; test UI nie blokuje się. | Sekcje 1.7, 4.2, 4.3, 13. |
| Q8 | Canvas niewymagany; brak displayu → warning `no display found`; canvas w workerze przez OffscreenCanvas (kierunek). | Sekcje 1.4, 4.4, 5, 13. |
| Q9 | Usunąć `sendKey`; zamiast tego `vm.serial.send()`. | Sekcja 6; brak `vm.input`/`sendKey`. |
| Q10 | Bez kształtu `sendKey`; `qemuModule`/`engineFactory` ucięte. | Sekcje 1.2, 3.2, 12. |
| Q11 | Manifest niesie `display`/`input` (bez `engine`); backend może zawęzić/odrzucić z błędem. | Sekcja 2.2; `input` w schemacie. |
| Q12 | Usunąć `vm.system()`; tylko `vm.manifest()`. | Sekcje 1.3, 10, 12. |
| Q13 | `reset()` już teraz, nawet jeśli rzuca UNSUPPORTED. | Sekcje 1.3, 9, 11.3; kod `FORGE_RESET_UNSUPPORTED`. |
| Q14 | Zdarzenia przez `vm.on("", () => {})` jako catch-all; `*` też zachowany. | Sekcja 7; bez `vm.events`; `""` i `*` = catch-all. |
| Q15 | Przewidzieć rejestrację własnych backendów. | Sekcja 3.3 `registerBackend`/`backends`. |

**Brak otwartych pytań produktowych.** Pozostałe niewiadome są techniczne i opisane w sekcji 13 (worker/SAB/OffscreenCanvas, zachowanie QEMU bez canvasu, interpretacja pustego eventu, E2E PS/2).

---

## 15. Plan wdrożenia (bez implementacji w tym dokumencie)

| Faza | Zakres | Wyjście |
| --- | --- | --- |
| 0 | Zamknięte Q1-Q15, kontrakt dla Developera | Ten dokument |
| 1 | `manifest` (URL/obiekt), `validateManifest`, `runtime`, `backend`, `registerBackend`; błędy; breaking cleanup | `vnext.js` szkielet + testy kontraktowe |
| 2 | `vnext.js` worker: RPC, SAB/COOP+COEP, event stream, lifecycle, `serial.send`, `reset()` unsupported | Prototyp workera; test UI non-blocking; brak regresji 1.x |
| 3 | `OffscreenCanvas`/framebuffer w workerze; Inspector ABI v1 konsument w workerze; `vm.manifest()` | Dowód E2E/renderu; `unsupported` tam, gdzie brak dowodu |
| 4 | GOP/display.frame/screenshot, ABI v2 (jeśli wymuszone), TypeScript/docs | Osobne ADR/wycena |

**Uwaga koordynacyjna:** Developer równolegle pisze `vnext.js`; ten dokument jest kontraktem wejściowym. Implementacja nie może zmienić decyzji Q1-Q15 bez uzgodnienia.

---

## 16. Źródła i zgodność

**Odczytane w repo (HEAD `fc40047`):**
- `js/forge-runtime.js` - `Forge`, `ForgeVM`, `safeUrl`, `fetchLimited`, `validateSystem`, `toEngineConfig`, `createQemuEngine`, klasy błędów.
- `systems/schema.json` - pełny `forge-system/v1`.
- `js/eos.js` - `sendText` (PTY), `fs.read`, `state()`, `setInterval(pump, 40)`, eventy.
- `devtools.js` - `forgeTools.init`, helpery, `detect`, `help`.
- `docs/INSPECTOR.md`, `docs/native-probe-abi.md`, `js/inspector-core.js` - P0/ABI v1.
- `README.md` - lifecycle i ograniczenia (`fs`, firmware, E2E).

**Potwierdzone przez Developera (2026-12-22):**
- main thread blokuje `PROXY_TO_PTHREAD` futex; `sendText` async przez PTY, skancody synchroniczne;
- `reset()` bez przeładowania modułu niewykonalny (`destroy` → `module.exit`);
- canvas przed start wymuszany tylko przy montowaniu canvasu; start bez canvasu dozwolony;
- `sendText` → serial-pty; `machine.keyboard_send_scancodes()` → osobna ścieżka PS/2;
- `safeUrl` i `additionalProperties:false`; `backend.module`/zasoby workerów z `/machine/`;
- brak publicznego `backend` w 1.x; `system.display.backend` wybiera `sdl|none`;
- API nie eksponuje Workerów; obecnie `setInterval(pump, 40)`;
- przeniesienie QEMU/pthread do Web Workera przez `postMessage`/`MessageChannel` niezweryfikowane, wymaga zmian w modułach;
- `OffscreenCanvas` dziś nieadekwatny (QEMU rysuje w `Module.canvas`); kierunek vnext to zmiana (Q8);
- „display kick (auto-Enter)” to hack hosta przez PTY;
- GOP nie istnieje publicznie; PS/2 → guest E2E niezweryfikowane.

**Czego nie zweryfikowano:** E2E SDL→PS/2→gość, wykonalność workerowego renderu/Inspectora, zachowanie QEMU SDL bez canvasu. Wszystkie takie punkty są oznaczone jako NIEZWERYFIKOWANE/PRZYSZŁE.
