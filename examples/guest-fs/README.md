# Podgląd systemu plików gościa (guest FS preview)

Prosta strona demonstracyjna dla `vm.fs.readdir()` i `vm.fs.getFile()` przez most szeregowy ttyS0.

## Jak działa

1. Start VM z manifestem `/systems/linux.json`.
2. Kliknij **PING** — wysyłana jest ramka PING do agenta gościa przez ttyS0.
3. Po pomyślnym PONG, `vm.fs.capabilities.guestSystem` przełącza się na `true`.
4. Użyj drzewa, by przeglądać katalogi (`readdir`) i pliki (`getFile`).

## Wymagania

W gościu musi być zainstalowany sterownik plików gościa:

```
/driver/linux-x64.sh
```

Zainstaluj w gościu (np. przez serial lub wbudowaną konsolę):

```sh
wget http://<host>/driver/linux-x64.sh -O /tmp/linux-x64.sh
sh /tmp/linux-x64.sh
```

Sterownik uruchamia agenta na ttyS0, który odpowiada na ramki PING/LIST/READ. Bez agenta `vm.fs.readdir()` i `vm.fs.getFile()` rzucają `ForgeUnsupportedError` z komunikatem:

> Guest Driver not found. Install here: /driver/linux-x64.sh

## Pliki

- `index.html` — strona podglądu (drzewo katalogów, podgląd/pobieranie plików, komunikat braku sterownika)
- `README.md` — ten plik
