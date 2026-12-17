# RCSM64 — odwrotny CSM w gościu

RCSM64 (*Reverse Compatibility Support Module*, 64-bit) odwraca kierunek
klasycznego CSM: zamiast „UEFI udaje BIOS”, **BIOS ładuje shim, który przechodzi
do trybu długiego i udaje UEFI**. Łańcuch jest realny i działa na vendored
v86_64:

```
SeaBIOS → boot sector → RCSM64 w trybie 64-bit → „OS” z interfejsem EFI 2.x
```

Źródła warstwy leżą w `lib/rcsm.c3l/guest/`; skompilowany obraz gościa trafia do
`build/rcsm.flp`. `tests/` zawiera test, który ten obraz bootuje i sprawdza
komunikaty na COM1.

## Jak to działa

| Element | Adres / miejsce | Rola |
| --- | --- | --- |
| `boot.asm` | `0x7C00`, sektor 1 | BIOS ładuje sektor; INT 13h czyta 16 sektorów shimu (2..17) i skacze do `0x7E00`. |
| `shim.asm` | `0x7E00`, sektory 2..17 | Wylicza mapę E820 przez `INT 15h, AX=E820`, buduje tożsamościowe mapowanie 4 GiB (strony 2 MiB), przełącza vCPU na long mode, publikuje `EFI_SYSTEM_TABLE` i ładuje payload z sektorów 19..22. |
| `efi64.inc` | include NASM | Wspólne stałe i struktury UEFI 2.x: `EFI_STATUS`, `EFI_INPUT_KEY`, deskryptory pamięci, protokoły ConIn/ConOut, tabele usług. |
| `os.asm` | `0x30000`, sektory 19..22 | 64-bit „OS”: wejście w stylu UEFI (`RCX` = ImageHandle, `RDX` = SystemTable). Wywołuje prawdziwe usługi EFI-style z shimu; nie używa INT 10h/13h/16h. |

Sektor 19 jest adresowany CHS jako `CH=0`, `DH=1`, `CL=1` — dyskietka ma 18
sektorów na ścieżkę i dwie głowice.

Shim ustawia `EFER.LME`, `CR3`, `CR4.PAE` i `CR0.PE|PG`, po czym wykonuje
`o32 jmp 0x08:long_start` przez deskryptor kodu z bitem `L`. Od tego momentu
payload faktycznie wykonuje 64-bitowy kod z płaskim mapowaniem pamięci.

Tabela w `0x20000` ma sygnaturę `0x5453595320494249` (`IBI SYST`, czyli
`EFI_SYSTEM_TABLE_SIGNATURE`) i rewizję `0x00020000`. Usługi używają konwencji
Microsoft x64 (shadow space, 5. argument na stosie); prologi i epilogi shimu
zachowują rejestry `RBX`, `RBP`, `RDI`, `RSI`, `R12–R15`. Kody błędów mają
ustawiony bit 63 (`EFI_ERROR_BIT`), zgodnie z definicją `EFI_STATUS` w UEFI —
stałe trzeba ładować `mov rax, EFI_*`, nie `mov eax, EFI_*`.

## Usługi, które naprawdę działają

### `GetMemoryMap()`

Mapa nie jest już statyczną tablicą pięciu wpisów. Shim wykonuje
`INT 15h, AX=E820`, konwertuje typy firmware’u na typy EFI (zwykła pamięć →
`EFI_CONVENTIONAL_MEMORY`, ACPI reclaim/NVS → odpowiednie typy EFI, reszta →
`EFI_RESERVED_MEMORY_TYPE`), wyrównuje długości do stron i wycina własne regiony
jako `EFI_BOOT_SERVICES_DATA` albo `EFI_LOADER_DATA`:

| Zakres | Przeznaczenie |
| --- | --- |
| `0x7000..0x9F000` | boot sector i shim |
| `0x10000..0x18000` | tabele stron i GDT |
| `0x20000..0x22000` | `EFI_SYSTEM_TABLE` i protokoły |
| `0x22000..0x2F200` | sterta puli, stos i stan usług |
| `0x30000..0x32000` | 64-bitowy payload |

Wywołanie przebiega w dwóch fazach, jak w UEFI: pierwsze z `MemoryMap = NULL`
zwraca `EFI_BUFFER_TOO_SMALL` i wymagany rozmiar, drugie wypełnia bufor.
`DescriptorSize` to `sizeof(EFI_MEMORY_DESCRIPTOR)`. `MemoryMapVersion` (5.
argument) jest opcjonalny i zapisywany tylko gdy wskaźnik jest nie-NULL.
`MapKey` zmienia się przy każdej alokacji/zwolnieniu puli, więc bufor trzeba
odświeżyć przed `ExitBootServices()`.

### `AllocatePool()` / `FreePool()`

Sterta to `0x28000..0x2EE00` z blokami opisanymi nagłówkiem `POOL_BLOCK`
(magiczna wartość `POOLBLK!`, rozmiar, typ EFI, flaga `Free`). `AllocatePool()`
przechodzi listę, dzieli wolny blok i aktualizuje `MapKey`; `FreePool()`
oznacza blok jako wolny, scala sąsiednie wolne bloki i również zmienia
`MapKey`. Payload testuje realność mechanizmu: zwalnia blok, alokuje taką samą
pulę ponownie i sprawdza, że dostał ten sam adres.

### ConOut

`EFI_SIMPLE_TEXT_OUTPUT_PROTOCOL` operuje na buforze tekstowym VGA (`0xB8000`,
80×25) i na COM1:

- `Reset` — czyści ekran i ustawia tryb/attribute,
- `OutputString` — zapisuje UTF-16 jako ASCII na COM1 i znaki na VGA,
- `TestString`, `QueryMode`, `SetMode`, `GetMode`, `SetAttribute`,
  `ClearScreen`, `SetCursorPosition`, `EnableCursor`,
- przewijanie ekranu przy przepełnieniu ostatniego wiersza.

### ConIn

`EFI_SIMPLE_TEXT_INPUT_PROTOCOL` czyta bezpośrednio porty PS/2 `0x60`/`0x64` w
trybie długim (przerwania w gościu są wyłączone). `ReadKeyStroke()` dekoduje
scancody set 1, w tym modyfikatory Shift i sekwencje `E0`, do pola
`EFI_INPUT_KEY.UnicodeChar`/`ScanCode`. `Reset` zeruje stan modyfikatorów.
`WaitForKey()` jest blokującą wygodną metodą obecną w tablicy, **nie** pełną
bazą zdarzeń EFI.

### Pozostałe usługi

- `Stall()` wykorzystuje licznik PIT kanału 2 w trybie 0 i bit 5 portu `0x61`,
  z ograniczonym pollingiem na wypadek braku licznika.
- `ExitBootServices()` przyjmuje tylko aktualny `MapKey`; stary klucz daje
  `EFI_INVALID_PARAMETER`.
- `LocateProtocol()` porównuje prawdziwe GUID-y ConIn/ConOut
  (`3871773B-7B28-4F1A-A1B8-9F1E3F8C74B6` i
  `E9A4F03C-2A3C-4F4D-A0F0-526F820F920F`).
- `CopyMem()` i `SetMem()` działają w shimie. `CalculateCrc32()` jest obecny w
  tablicy, ale na razie tylko zwraca `EFI_SUCCESS` bez liczenia sumy. Część
  niezaimplementowanych Boot Services to stub zwracający `EFI_SUCCESS`, część
  zwraca `EFI_UNSUPPORTED`; wszystkie Runtime Services zwracają
  `EFI_UNSUPPORTED`.

## Wynik end-to-end (COM1)

```
RCSM64: BIOS -> long mode
RCSM64 LONG MODE OK
RCSM64 EFI TABLE OK
EFI MEMORY MAP OK
EFI POOL OK
EFI CONIN OK
EFI BOOT SERVICES OK
UEFI OS OK (via RCSM64)
```

Test hosta przed `vm.run()` rejestruje zdarzenia `serial`, a po starcie wstrzykuje
klawisz `a` (`vm.sendText('a')`), żeby `ReadKeyStroke()` miał co obsłużyć.

## Co to nie jest

- To **nie jest OVMF ani prawdziwe UEFI**. Vendored v86_64 dostarcza
  `seabios.bin`/`vgabios.bin`, nie firmware `OVMF.fd`. W upstream `copy/v86`
  issue [#263 – Support for UEFI BIOS](https://github.com/copy/v86/issues/263)
  z 2018 r. opisuje nieudany boot OVMF i nadal jest otwarty. To uzasadnienie
  naszej walidacji, nie oficjalna deklaracja README forkownia.
- „OS” w teście to własny 64-bitowy payload z `lib/rcsm.c3l/guest/os.asm`, nie
  Windows ani Linux. Prawdziwy system EFI wymaga firmware OVMF, GOP, zmiennych
  Secure Boot i TPM 2.0 — tego v86_64 nie dostarcza.
- Usługi Runtime (`GetVariable`, `SetVariable`, `ResetSystem`) i część Boot
  Services zwracają `EFI_UNSUPPORTED`; to świadoma, udokumentowana granica.
- `WaitForKey()` nie implementuje pełnego modelu zdarzeń EFI.
- Konfiguracja hosta nadal używa `firmware: "bios"`. Wartość `"uefi"` jest
  odrzucana przez walidator C3, bez cichego fallbacku do SeaBIOS.
- Nie ma API `vm.rcsm`, `eos_rcsm_*`, `RCSM_CAP` ani `windows11Ready`.
  RCSM64 jest warstwą w gościu, nie zestawem flag w hoście.

## Biblioteka C3

`lib/rcsm.c3l/src/*.c3` pozostaje modelowym opisem interfejsu (statusy z bitem
błędu 63, GUID-y, mapa pamięci, protokoły, tabele usług) i ma własne testy
`tests/rcsm.test.c3`. Jest to dokumentacja kontraktu po stronie C3 i model
podpisu EFI 2.x (`RCSM_SYSTEM_TABLE_SIGNATURE`), ale nie jest uruchamianym
shimem — tym jest `guest/*.asm`.

## Build i testy

```bash
npm run fixture   # boot.flp + build/rcsm.flp
npm test          # 15 testów C3 + 5 testów hosta, w tym łańcuch BIOS -> RCSM64 -> UEFI OS
npm run debug     # http://127.0.0.1:8080/examples/efi/
```

Asemblacja: `bash lib/rcsm.c3l/guest/build.sh` (NASM). Artefakt `build/rcsm.flp`
jest ignorowany przez Git — źródła są w `lib/rcsm.c3l/guest/`.

## Licencja

Kod C3 i assembly powstały na potrzeby EOS Forge. Identyfikatory GUID w
bibliotece C3 pochodzą z nagłówków TianoCore EDK II (BSD-2-Clause-Patent);
skopiowano tylko wartości 128-bitowe, nie kod źródłowy EDK II.
