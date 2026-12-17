# RCSM64 — odwrotny CSM w gościu

RCSM64 (*Reverse Compatibility Support Module*, 64-bit) odwraca kierunek
klasycznego CSM: zamiast „UEFI udaje BIOS”, **BIOS ładuje shim, który przechodzi
do trybu długiego i udaje UEFI**. Łańcuch jest realny i działa na vendored
v86_64:

```
SeaBIOS → boot sector → RCSM64 w trybie 64-bit → „OS” z interfejsem EFI 2.x
```

Źródła warstwy leżą w `lib/rcsm.c3l/guest/`; skompilowany obraz gościa trafia do
`build/rcsm.flp`. `tests/` zawiera tylko test, który ten obraz bootuje.

## Jak to działa

| Element | Adres / miejsce | Rola |
| --- | --- | --- |
| `boot.asm` | `0x7C00`, sektor 1 | BIOS ładuje sektor; INT 13h czyta shim z sektorów 2..9 i skacze do `0x7E00`. |
| `shim.asm` | `0x7E00`, sektory 2..9 | Buduje mapowanie tożsamościowe 4 GiB (2 MiB strony), przełącza vCPU na long mode, publikuje `EFI_SYSTEM_TABLE` pod `0x20000`, ładuje payload z sektorów 16..19 i przekazuje sterowanie. |
| `efi64.inc` | include NASM | Wspólne struktury i stałe UEFI 2.x dla shimu i payloadu. |
| `os.asm` | `0x30000`, sektory 16..19 | 64-bit „OS”: wejście w stylu UEFI (`RCX` = ImageHandle, `RDX` = SystemTable); sprawdza sygnaturę i wersję tabeli oraz wywołuje ConOut i Boot Services. Nie używa INT 10h/13h/16h. |

Shim ustawia `EFER.LME`, `CR3`, `CR4.PAE` i `CR0.PE|PG`, po czym wykonuje
`o32 jmp 0x08:long_start` przez deskryptor kodu z bitem `L`. Od tego momentu
payload faktycznie wykonuje 64-bitowy kod, z płaskim mapowaniem pamięci.

Tabela w `0x20000` ma sygnaturę `0x5453595320494249` (`IBI SYST`, czyli
`EFI_SYSTEM_TABLE_SIGNATURE`) i rewizję `0x00020000`. Zawiera wskaźniki do:

- `EFI_SIMPLE_TEXT_OUTPUT_PROTOCOL` — `OutputString` zapisuje UTF-16 na COM1 i w
  buforze tekstowym VGA,
- `EFI_BOOT_SERVICES` — `GetMemoryMap`, `AllocatePool`, `Stall`,
  `ExitBootServices`, `LocateProtocol`, `CalculateCrc32`, `CopyMem`, `SetMem`,
- `EFI_RUNTIME_SERVICES` — procedury zwracające `EFI_UNSUPPORTED`,
- pięciu `EFI_MEMORY_DESCRIPTOR`-ów.

Wszystkie usługi są implementowane w shimie i korzystają z maszyny BIOS pod
spodem. Payload widzi interfejs w stylu EFI, a nie BIOS.

Wynik end-to-end (przez emulowany COM1):

```
RCSM64: BIOS -> long mode
RCSM64 LONG MODE OK
RCSM64 EFI TABLE OK
EFI BOOT SERVICES OK
UEFI OS OK (via RCSM64)
```

## Co to nie jest

- To **nie jest OVMF ani prawdziwe UEFI**. v86 (bazowy silnik v86_64) ma
  otwarty issue [#263 – Support for UEFI BIOS](https://github.com/copy/v86/issues/263)
  od 2018 r. i nie bootuje OVMF.
- „OS” w teście to własny 64-bitowy payload z `lib/rcsm.c3l/guest/os.asm`, nie
  Windows ani Linux. Prawdziwy system EFI wymaga firmware OVMF, GOP, zmiennych
  Secure Boot i TPM 2.0 — tego v86_64 nie dostarcza.
- Usługi Runtime (`GetVariable`, `SetVariable`, `ResetSystem`) i część Boot
  Services zwracają `EFI_UNSUPPORTED`; to świadoma, udokumentowana granica.
- Konfiguracja hosta nadal używa `firmware: "bios"`. Wartość `"uefi"` jest
  odrzucana przez walidator C3, bez cichego fallbacku do SeaBIOS.
- Nie ma API `vm.rcsm`, `eos_rcsm_*`, `RCSM_CAP` ani `windows11Ready`.
  RCSM64 jest warstwą w gościu, nie zestawem flag w hoście.

## Biblioteka C3

`lib/rcsm.c3l/src/*.c3` pozostaje modelowym opisem interfejsu (statusy, GUID-y,
mapa pamięci, protokoły, tabele usług) i ma własne testy
`tests/rcsm.test.c3`. Jest to dokumentacja kontraktu po stronie C3 i model
podpisu EFI 2.x (`RCSM_SYSTEM_TABLE_SIGNATURE`), ale nie jest uruchamianym
shimem — tym jest `guest/*.asm`.

## Build i testy

```bash
npm run fixture   # boot.flp + build/rcsm.flp
npm test          # 15 testów C3 + host, w tym łańcuch BIOS -> RCSM64 -> UEFI OS
npm run debug     # http://127.0.0.1:8080/examples/efi/
```

Asemblacja: `bash lib/rcsm.c3l/guest/build.sh` (NASM). Artefakt `build/rcsm.flp`
jest ignorowany przez Git — źródła są w `lib/rcsm.c3l/guest/`.

## Licencja

Kod C3 i assembly powstały na potrzeby EOS Forge. Identyfikatory GUID w
bibliotece C3 pochodzą z nagłówków TianoCore EDK II (BSD-2-Clause-Patent);
skopiowano tylko wartości 128-bitowe, nie kod źródłowy EDK II.
