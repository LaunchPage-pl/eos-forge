# RCSM — odwrotny CSM w gościu

RCSM (*Reverse Compatibility Support Module*) odwraca kierunek klasycznego CSM:
zamiast „UEFI udaje BIOS”, **BIOS ładuje shim, który udaje UEFI**. Łańcuch jest
realny i działa na vendored v86_64:

```
SeaBIOS → boot sector → shim RCSM → „OS” z interfejsem EFI
```

Źródła warstwy leżą w `lib/rcsm.c3l/guest/`; skompilowany obraz gościa trafia do
`build/rcsm.flp`. `tests/` zawiera tylko test, który ten obraz bootuje.

## Jak to działa

| Element | Adres / miejsce | Rola |
| --- | --- | --- |
| `boot.asm` | `0x7C00`, sektor 1 | BIOS ładuje sektor; INT 13h czyta shim z sektorów 2..5 i skacze do `0x7E00`. |
| `shim.asm` | `0x7E00`, sektory 2..5 | Buduje fałszywą `EFI_SYSTEM_TABLE` pod `0x9000`, ładuje payload z sektora 9 i przekazuje sterowanie. |
| `os.asm` | `0xA000`, sektor 9 | „OS”: sprawdza sygnaturę tabeli i woła `OutputString` przez wskaźnik w tabeli. Nie używa INT 10h/13h/16h. |

Tabela w `0x9000` ma sygnaturę `RCSM_EFI`, wersję i 4-bajtowy wskaźnik `far`
do usługi `OutputString`. Usługa ta zapisuje znaki na COM1 i w buforze VGA,
czyli korzysta z maszyny BIOS pod spodem. Payload widzi interfejs w stylu EFI,
a nie BIOS.

Wynik end-to-end (przez emulowany COM1):

```
RCSM SHIM OK
EFI OS OK (via RCSM)
```

## Co to nie jest

- To **nie jest OVMF ani prawdziwe UEFI**. v86 (bazowy silnik v86_64) ma
  otwarty issue [#263 – Support for UEFI BIOS](https://github.com/copy/v86/issues/263)
  od 2018 r. i nie bootuje OVMF.
- „OS” w teście to własny payload z `lib/rcsm.c3l/guest/os.asm`, nie Windows
  ani Linux. Prawdziwy system EFI wymaga firmware OVMF, GOP, zmiennych Secure
  Boot i TPM 2.0 — tego v86_64 nie dostarcza.
- Nie ma już API `vm.rcsm`, `eos_rcsm_*`, `RCSM_CAP` ani `windows11Ready`.
  RCSM jest warstwą w gościu, nie zestawem flag w hoście.

## Biblioteka C3

`lib/rcsm.c3l/src/*.c3` pozostaje modelowym opisem interfejsu (statusy, GUID-y,
mapa pamięci, protokoły, tabele usług) i ma własne testy
`tests/rcsm.test.c3`. Jest to dokumentacja kontraktu po stronie C3, ale
nie jest uruchamianym shimem — tym jest `guest/*.asm`.

## Build i testy

```bash
npm run fixture   # boot.flp + build/rcsm.flp
npm test          # 15 testów C3 + host, w tym łańcuch BIOS -> RCSM -> OS
npm run debug     # http://127.0.0.1:8080/examples/efi/
```

Asemblacja: `bash lib/rcsm.c3l/guest/build.sh` (NASM). Artefakt `build/rcsm.flp`
jest ignorowany przez Git — źródła są w `lib/rcsm.c3l/guest/`.

## Licencja

Kod C3 i assembly powstały na potrzeby EOS Forge. Identyfikatory GUID w
bibliotece C3 pochodzą z nagłówków TianoCore EDK II (BSD-2-Clause-Patent);
skopiowano tylko wartości 128-bitowe, nie kod źródłowy EDK II.
