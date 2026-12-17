# RCSM — odwrotny CSM w C3

RCSM (*Reverse Compatibility Support Module*) to biblioteka źródłowa C3 w
`lib/rcsm.c3l`. Modeluje warstwę firmware, którą musiałby dostarczyć odwrotny
CSM: zamiast UEFI udającego BIOS (klasyczny CSM), BIOS ładuje mały shim, który
udostępnia gościowi usługi w stylu UEFI.

```
BIOS/SeaBIOS → boot sector → RCSM shim → Boot Services + protocol database
                                      → obraz EFI → ExitBootServices → OS
```

## Co jest zaimplementowane

| Moduł | Element |
| --- | --- |
| `rcsm::status` | `EFI_STATUS`, bit błędu, nazwy statusów |
| `rcsm::guid` | `EFI_GUID` oraz GUID-y protokołów z nagłówków EDK II |
| `rcsm::memory` | `EFI_MEMORY_DESCRIPTOR`, mapa pamięci, `map key` |
| `rcsm::protocols` | rejestr `LocateProtocol()` |
| `rcsm::capabilities` | macierz możliwości backendu i bramka Windows 11 |
| `rcsm::services` | tabele Boot Services / Runtime Services |
| `rcsm::shim` | maszyna stanów bootu w stylu DUET |

Biblioteka jest czystym C3: nie importuje emulatora, nie startuje gościa i nie
udaje OVMF. Statusy nieobsługiwanych operacji są zwracane jako
`EFI_UNSUPPORTED` / `EFI_NOT_FOUND`, zamiast pustych danych.

### Interfejs C3

```c3
import rcsm;

RcsmContext ctx;
rcsm::rcsm_init(&ctx, RcsmBackendKind.V86_64_SEABIOS);

EfiMemoryMap map;
EfiStatus status = ctx.boot.get_memory_map(&ctx, &map);

void* fs = null;
status = ctx.boot.locate_protocol(&ctx,
    rcsm::EFI_SIMPLE_FILE_SYSTEM_PROTOCOL_GUID, &fs);
```

`RcsmContext` zawiera własny arena allocator, mapę pamięci, bazę protokołów
oraz tabele usług. `RcsmSimpleFs.read_file` domyślnie zwraca
`EFI_UNSUPPORTED`; host może podmienić wskaźnik funkcji i połączyć go z mostem
9p (`vm.fs.read()`).

### Eksporty WASM dla hosta JS

| Eksport | Opis |
| --- | --- |
| `eos_rcsm_caps() -> uint` | bitowa macierz możliwości v86_64 |
| `eos_rcsm_windows11_ready(bits) -> int` | `1` tylko gdy wszystkie wymagania są spełnione |
| `eos_rcsm_status_name(code, out, len) -> int` | nazwa statusu do logów |

Host JS udostępnia to jako `vm.rcsm`:

```js
vm.rcsm.caps                 // np. BIOS_DISK | FS9P
vm.rcsm.names.OVMF_FIRMWARE  // 64
vm.rcsm.windows11Ready       // false dla v86_64
vm.rcsm.statusName(3)        // 'EFI_UNSUPPORTED'
```

Bity: `BIOS_VIDEO=1`, `BIOS_DISK=2`, `BIOS_KEYBOARD=4`, `FS9P=8`,
`GPT_DISK=16`, `GOP_FRAMEBUFFER=32`, `OVMF_FIRMWARE=64`, `SECURE_BOOT=128`,
`TPM20=256`, `RUNTIME_SERVICES=512`, `ACPI=1024`.

## Dlaczego to nie uruchamia Windows 11

`RcsmBackendKind.V86_64_SEABIOS` ustawia tylko `INT 10h/13h/16h` oraz 9p.
Wymagania Windows 11 — natywny UEFI/OVMF, GPT, GOP, zmienne Secure Boot
(`PK`/`KEK`/`db`/`dbx`), TPM 2.0 z measured boot, runtime services i ACPI — są
jawnie oznaczone jako nieobecne. `rcsm_can_boot_windows11()` zwraca `false`,
a przejście boot flow do `IMAGE_LOADED` kończy się `EFI_UNSUPPORTED`.

Historyczny DUET/EDK2 robił krok BIOS → UEFI i potrafił uruchomić Windows 7 w
trybie UEFI-GPT, ale nie miał Secure Boot ani TPM 2.0 — więc nawet pełny port
DUET nie wystarcza dla Windows 11. Wymagany jest inny backend (np. zewnętrzny
hypervisor z OVMF i wirtualnym TPM); tego repozytorium nie rozszerzamy o QEMU.

Szablon `RcsmBackendKind.OVMF_FULL` opisuje docelową macierz możliwości, nie
implementację. Służy do testów bramki i do dokumentowania, czego brakuje.

## Przykład w przeglądarce

`examples/efi/index.html` (URL `http://127.0.0.1:8080/examples/efi/`) bootuje
tego samego gościa co `examples/basic/` i wypisuje `vm.rcsm`: obecne bity,
`windows11Ready` oraz nazwę statusu `EFI_UNSUPPORTED`. Pokazuje też, że
`ShellX64.EFI` nie jest uruchamiany — do prawdziwego EFI Shell potrzebny jest
OVMF/UEFI, którego v86_64 nie posiada. `npm run debug` otwiera ten przykład i
drukuje oba adresy.

## Budowa i testy

`lib/rcsm.c3l` jest podłączone przez `dependency-search-paths` i `dependencies`
w `project.json`. Testy C3 znajdują się w `tests/rcsm.test.c3` i są dodawane
przez `test-sources` targetu `eos-forge-native`.

```bash
c3c test eos-forge-native   # testy core + 9 testów rcsm
npm test                    # pełna weryfikacja (C3 + WASM + v86_64)
```

## Licencja i pochodzenie

Kod C3 biblioteki powstał na potrzeby EOS Forge. Wartości GUID protokołów
zostały odczytane z nagłówków TianoCore EDK II (`MdePkg/Include/Protocol/`,
BSD-2-Clause-Patent); skopiowano wyłącznie identyfikatory 128-bitowe, nie kod
źródłowy EDK II.
