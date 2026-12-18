# Konwencje współtworzenia (CONTRIBUTING)

## Język dokumentacji

Wszystka dokumentacja użytkownika i deweloperska w tym repozytorium
musi być napisana **po polsku**. Dotyczy to w szczególności:

- plików `*.md` w katalogu głównym i w `docs/`;
- komentarzy w plikach konfiguracyjnych i skryptach powłoki;
- opisów w `README.md`, `IMPLEMENTATION.md`, `ARCHITECTURE.md`,
  `ABI.md`, `RCSM.md`, `LICENSES.md`, `THIRD_PARTY_LICENSES.md`;
- plików pomocy w `examples/` i `tests/`.

Dokumentacja po angielsku jest niedozwolona (z wyjątkiem nazw własnych,
identyfikatorów technicznych i cytatów z licencji).

## Język kodu

Wszystki kod źródłowy (źródła C3, JavaScript, NASM, konfiguracja budowania)
musi być pisany **po angielsku**. Dotyczy to w szczególności:

- nazw zmiennych, funkcji, struktur, enumów i stałych w `src/*.c3`;
- identyfikatorów w `js/*.js`;
- etykiet i instrukcji w `*.asm`;
- kluczy w plikach `*.json` (config, package, project);
- komentarzy w kodzie źródłowym.

Kod po polsku jest niedozwolony.

## Podsumowanie

| Element | Wymagany język |
|---------|----------------|
| Dokumentacja (`*.md`) | Polski |
| Kod źródłowy (`*.c3`, `*.js`, `*.asm`, `*.json`) | Angielski |
| Nazwy plików i ścieżki | Angielskie |
| Komunikaty błędów w kodzie | Angielskie |

## Proces zatwierdzania zmian

Każde pull request musi spełniać powyższe konwencje językowe.
Recenzent odrzuca zmiany, w których dokumentacja nie jest po polsku,
a kod nie jest po angielsku.
