# rcsm — odwrotny CSM (RCSM64)

Ta biblioteka ma dwie części:

| Katalog | Zawartość |
| --- | --- |
| `src/*.c3` | model interfejsu RCSM w C3: `EFI_STATUS`, GUID-y, mapa pamięci, protokoły, tabele usług, maszyna stanów |
| `guest/*.asm` | **uruchamiany** łańcuch BIOS → RCSM64 w long mode → 64-bit „OS”: boot sector, przejście do trybu 64-bit, fałszywa tabela `EFI_SYSTEM_TABLE` (EFI 2.x) pod `0x20000`, payload wywołujący ConOut i Boot Services zamiast BIOS-int |

`guest/build.sh` asembluje źródła NASM do `build/rcsm.flp` (artefakt w `build/`,
nie w `lib/`). Shim zajmuje sektory 2..9, payload 16..19. Test hosta bootuje ten
obraz na v86_64 i sprawdza na COM1:

```
RCSM64: BIOS -> long mode
RCSM64 LONG MODE OK
RCSM64 EFI TABLE OK
EFI BOOT SERVICES OK
UEFI OS OK (via RCSM64)
```

Szczegóły i ograniczenia: `docs/RCSM.md` w katalogu głównym repozytorium.

## Użycie modelu C3

```c3
import rcsm;

RcsmContext ctx;
rcsm::rcsm_init(&ctx, RcsmBackendKind.V86_64_SEABIOS);

void* volume = null;
EfiStatus status = rcsm::rcsm_locate_protocol(
    &ctx, rcsm::EFI_SIMPLE_FILE_SYSTEM_PROTOCOL_GUID, &volume);
```

Model nie jest API hosta — nie ma eksportów `eos_rcsm_*` ani `vm.rcsm`.
Prawdziwa warstwa działa w gościu (`guest/`). Stała
`RCSM_SYSTEM_TABLE_SIGNATURE` w modelu odpowiada sygnaturze EFI 2.x
używanej przez uruchamiany shim.

## Licencja

Kod powstał na potrzeby EOS Forge. Wartości GUID protokołów odczytano z
nagłówków TianoCore EDK II (BSD-2-Clause-Patent); nie skopiowano kodu EDK II.
