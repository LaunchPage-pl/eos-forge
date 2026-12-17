# rcsm — odwrotny CSM

Ta biblioteka ma dwie części:

| Katalog | Zawartość |
| --- | --- |
| `src/*.c3` | model interfejsu RCSM w C3: `EFI_STATUS`, GUID-y, mapa pamięci, protokoły, tabele usług, maszyna stanów |
| `guest/*.asm` | **uruchamiany** łańcuch BIOS → shim RCSM → „OS”: boot sector, fałszywa tabela EFI w `0x9000`, payload wywołujący usługę EFI zamiast BIOS-int |

`guest/build.sh` asembluje źródła NASM do `build/rcsm.flp` (artefakt w `build/`,
nie w `lib/`). Test hosta bootuje ten obraz na v86_64 i sprawdza na COM1:

```
RCSM SHIM OK
EFI OS OK (via RCSM)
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
Prawdziwa warstwa działa w gościu (`guest/`).

## Licencja

Kod powstał na potrzeby EOS Forge. Wartości GUID protokołów odczytano z
nagłówków TianoCore EDK II (BSD-2-Clause-Patent); nie skopiowano kodu EDK II.
