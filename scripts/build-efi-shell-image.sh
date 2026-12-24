#!/usr/bin/env bash
# Build a small GPT/FAT disk image containing a real UEFI Shell, for the
# U-Boot firmware prototype. The boot filename follows EFI_SHELL_ARCH:
# x64 (default) embeds EFI/BOOT/BOOTX64.EFI, ia32 embeds
# EFI/BOOT/BOOTIA32.EFI.
#
# Output:
#   vendor/qemu_wasm/firmware/shellx64.efi
#   vendor/qemu_wasm/firmware/efi-shell-disk.img
#   vendor/qemu_wasm/firmware/efi-shell-disk.meta.json
#   vendor/qemu_wasm/firmware/efi-superfloppy.img
#   vendor/qemu_wasm/firmware/efi-superfloppy.meta.json
#
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT"

EFI_SHELL_ARCH="${EFI_SHELL_ARCH:-x64}"
case "$EFI_SHELL_ARCH" in
x64)
	SHELL_FILE="shellx64.efi"
	BOOT_FILE="BOOTX64.EFI"
	SHELL_URL_DEFAULT="https://github.com/pbatard/UEFI-Shell/releases/download/26H2/shellx64.efi"
	SHELL_SHA256_DEFAULT="4922d9885ac92d8ab58e5da4eb8ad6cbfbe651ea9cdc03a1ba67355e5ede83b1"
	;;
ia32)
	SHELL_FILE="shellia32.efi"
	BOOT_FILE="BOOTIA32.EFI"
	SHELL_URL_DEFAULT="https://github.com/pbatard/UEFI-Shell/releases/download/26H2/shellia32.efi"
	SHELL_SHA256_DEFAULT="b19f3b8425e4b2f6f935d7fd659f552da93137a2d0def8f0c866eb15be84c968"
	;;
*)
	echo "error: unsupported EFI_SHELL_ARCH '$EFI_SHELL_ARCH' (expected x64 or ia32)" >&2
	exit 1
	;;
esac
EFI_PATH="EFI/BOOT/$BOOT_FILE"
SHELL_URL="${SHELL_URL:-$SHELL_URL_DEFAULT}"
SHELL_SHA256="${SHELL_SHA256:-$SHELL_SHA256_DEFAULT}"
DISK_MIB="${DISK_MIB:-32}"
SUPERFLOPPY_MIB="${SUPERFLOPPY_MIB:-16}"
PART_START_LBA=2048
# Leave room for the GPT backup partition array and header at the end of the disk.
TAIL_RESERVE=34

OUT_DIR="$ROOT/vendor/qemu_wasm/firmware"
OUT_SHELL="$OUT_DIR/$SHELL_FILE"
OUT_DISK="$OUT_DIR/efi-shell-disk.img"
OUT_META="$OUT_DIR/efi-shell-disk.meta.json"
OUT_FLOPPY="$OUT_DIR/efi-superfloppy.img"
OUT_FLOPPY_META="$OUT_DIR/efi-superfloppy.meta.json"

command -v python3 >/dev/null || { echo "error: python3 is required" >&2; exit 1; }
mkdir -p "$OUT_DIR"

TMP="$(mktemp -d /tmp/eos-efi-shell.XXXXXX)"
trap 'rm -rf "$TMP" >/dev/null 2>&1 || true' EXIT

echo "Downloading UEFI Shell ($EFI_SHELL_ARCH): $SHELL_URL"
curl -fsSL -o "$TMP/$SHELL_FILE" "$SHELL_URL"
ACTUAL_SHA="$(sha256sum "$TMP/$SHELL_FILE" | awk '{print $1}')"
if [[ "$ACTUAL_SHA" != "$SHELL_SHA256" ]]; then
	echo "error: $SHELL_FILE SHA256 mismatch: expected $SHELL_SHA256, got $ACTUAL_SHA" >&2
	exit 1
fi
cp "$TMP/$SHELL_FILE" "$OUT_SHELL"
echo "Staged $OUT_SHELL"

echo "Creating ${DISK_MIB} MiB GPT image with an EFI System Partition..."
dd if=/dev/zero of="$TMP/disk.img" bs=1M count="$DISK_MIB" status=none
# Write a deterministic protective MBR + primary/backup GPT. Using Python
# avoids a host sgdisk/gdisk dependency on Windows Git Bash and makes the
# GUIDs and image bytes reproducible across machines.
python3 - "$TMP/disk.img" "$DISK_MIB" "$PART_START_LBA" "$TAIL_RESERVE" <<'PY'
import pathlib, struct, sys, zlib

path = pathlib.Path(sys.argv[1])
disk_mib, start_lba, tail_reserve = map(int, sys.argv[2:5])
sector = 512
disk = bytearray(path.read_bytes())
total = len(disk) // sector
if total != disk_mib * 1024 * 1024 // sector:
    raise SystemExit(f"unexpected disk size: {len(disk)} bytes")

part_sectors = total - start_lba - tail_reserve
part_first = start_lba
part_last = part_first + part_sectors - 1

entries_lba = 2
num_entries = 128
entry_size = 128
entry_bytes = num_entries * entry_size
entries_sectors = (entry_bytes + sector - 1) // sector
first_usable = entries_lba + entries_sectors
backup_entries_lba = total - 1 - entries_sectors
backup_header_lba = total - 1
last_usable = backup_entries_lba - 1

# Deterministic GUIDs (stored in on-disk mixed-endian byte order).
disk_guid = bytes.fromhex("c7e107a5fbc2574fab244ce9d641f111")
part_guid = bytes.fromhex("fd33e45195e9ce43a3b6706e28110ad3")
esp_type = bytes.fromhex("28732ac11ff8d211ba4b00a0c93ec93b")

entry = bytearray(entry_size)
entry[0:16] = esp_type
entry[16:32] = part_guid
struct.pack_into("<QQ", entry, 32, part_first, part_last)
name = "EFI-SHELL".encode("utf-16le")
entry[56:56 + len(name)] = name
entries = bytearray(entry_bytes)
entries[:entry_size] = entry
entries_crc = zlib.crc32(entries) & 0xffffffff

def gpt_header(current_lba, backup_lba, entries_lba):
    header = bytearray(sector)
    header[0:8] = b"EFI PART"
    struct.pack_into("<I", header, 8, 0x00010000)
    struct.pack_into("<I", header, 12, 92)
    struct.pack_into("<I", header, 16, 0)  # header CRC placeholder
    struct.pack_into("<I", header, 20, 0)
    struct.pack_into("<Q", header, 24, current_lba)
    struct.pack_into("<Q", header, 32, backup_lba)
    struct.pack_into("<Q", header, 40, first_usable)
    struct.pack_into("<Q", header, 48, last_usable)
    header[56:72] = disk_guid
    struct.pack_into("<Q", header, 72, entries_lba)
    struct.pack_into("<I", header, 80, num_entries)
    struct.pack_into("<I", header, 84, entry_size)
    struct.pack_into("<I", header, 88, entries_crc)
    crc = zlib.crc32(header[:92]) & 0xffffffff
    struct.pack_into("<I", header, 16, crc)
    return header

mbr = bytearray(sector)
struct.pack_into(
    "<B3sB3sII", mbr, 446,
    0x00, b"\x00\x02\x00", 0xEE, b"\xff\xff\xff",
    1, min(total - 1, 0xFFFFFFFF),
)
mbr[510:512] = b"\x55\xaa"

disk[0:sector] = mbr
disk[sector:2 * sector] = gpt_header(1, backup_header_lba, entries_lba)
disk[entries_lba * sector:entries_lba * sector + entry_bytes] = entries
disk[backup_entries_lba * sector:backup_entries_lba * sector + entry_bytes] = entries
disk[backup_header_lba * sector:(backup_header_lba + 1) * sector] = gpt_header(
    backup_header_lba, 1, backup_entries_lba
)
path.write_bytes(disk)
print(f"  GPT partition LBA {part_first}..{part_last} ({part_sectors} sectors)")
PY

cat > "$TMP/make-fat.py" <<'PY'
import struct, sys
src, out, disk_mib, start_lba, tail_reserve, boot_file = (
	sys.argv[1], sys.argv[2], int(sys.argv[3]), int(sys.argv[4]), int(sys.argv[5]), sys.argv[6])
data = open(src, 'rb').read()
sector = 512
# Partition size; GPT images reserve 34 backup sectors, superfloppy reserves 0.
part_sectors = disk_mib * 1024 * 1024 // sector - start_lba - tail_reserve
part_size = part_sectors * sector
cluster_size = sector * 8
reserved = 1
fats = 2
root_entries = 512
root_dir_sectors = (root_entries * 32 + sector - 1) // sector
fat_sectors = 128
img = bytearray(part_size)
bs = bytearray(sector)
bs[0:3] = b'\xEB\x3C\x90'
bs[3:11] = b'MSDOS5.0'
struct.pack_into('<H', bs, 11, sector)
struct.pack_into('<B', bs, 13, cluster_size // sector)
struct.pack_into('<H', bs, 14, reserved)
struct.pack_into('<B', bs, 16, fats)
struct.pack_into('<H', bs, 17, root_entries)
# FAT16 stores the total sector count in the 16-bit field when it fits;
# only larger volumes use the FAT32-style field at offset 32.
if part_sectors < 0x10000:
    struct.pack_into('<H', bs, 19, part_sectors)
else:
    struct.pack_into('<I', bs, 32, part_sectors)
struct.pack_into('<B', bs, 21, 0xF8)
struct.pack_into('<H', bs, 22, fat_sectors)
struct.pack_into('<H', bs, 24, 63)
struct.pack_into('<H', bs, 26, 255)
struct.pack_into('<I', bs, 28, start_lba)
struct.pack_into('<B', bs, 36, 0x80)
struct.pack_into('<B', bs, 38, 0x29)
struct.pack_into('<I', bs, 39, 0xDEADBEEF)
bs[43:54] = b'EFI-SHELL  '
bs[54:62] = b'FAT16   '
bs[510] = 0x55
bs[511] = 0xAA
img[0:512] = bs

def fat_off(fi, c):
    return (reserved + fi * fat_sectors) * sector + c * 2

def set_fat(c, v):
    for i in range(fats):
        struct.pack_into('<H', img, fat_off(i, c), v)

set_fat(0, 0xFFF8)
set_fat(1, 0xFFFF)
root_base = (reserved + fats * fat_sectors) * sector
data_base = root_base + root_dir_sectors * sector

def cl_off(c):
    # Note: FAT data clusters start at 2, so cluster 2 is the first one.
    return data_base + (c - 2) * cluster_size

def wdir(base, idx, name83, attr, first, size):
    off = base + idx * 32
    e = bytearray(32)
    e[0:11] = name83
    e[11] = attr
    struct.pack_into('<H', e, 26, first & 0xFFFF)
    struct.pack_into('<I', e, 28, size)
    img[off:off + 32] = e

def n83(name, ext):
    # FAT short names are strictly 8.3; an over-long label silently grows
    # the bytearray on slice assignment and made the image one byte too large.
    return (name.upper()[:8].ljust(8) + ext.upper()[:3].ljust(3)).encode('ascii')

wdir(root_base, 0, n83('EFI-SHELL', ''), 0x08, 0, 0)

# Reserve directory clusters first, then file data. FAT cluster numbers start
# at 2; earlier versions began file data at cluster 4, leaving two EOC-marked
# clusters so FAT readers saw an empty/broken chain.
next_c = 2
efi_c, boot_c = next_c, next_c + 1
next_c += 2
set_fat(efi_c, 0xFFFF)
set_fat(boot_c, 0xFFFF)
wdir(root_base, 1, n83('EFI', ''), 0x10, efi_c, 0)
efi_dir = cl_off(efi_c)
wdir(efi_dir, 0, n83('.', ''), 0x10, efi_c, 0)
wdir(efi_dir, 1, n83('..', ''), 0x10, 0, 0)
wdir(efi_dir, 2, n83('BOOT', ''), 0x10, boot_c, 0)
boot_dir = cl_off(boot_c)
wdir(boot_dir, 0, n83('.', ''), 0x10, boot_c, 0)
wdir(boot_dir, 1, n83('..', ''), 0x10, efi_c, 0)

remaining = data
first_c = next_c
chains = []
while remaining:
    chunk = remaining[:cluster_size]
    remaining = remaining[cluster_size:]
    chains.append((next_c, chunk))
    next_c += 1
for i, (c, chunk) in enumerate(chains):
    img[cl_off(c):cl_off(c) + len(chunk)] = chunk
    set_fat(c, 0xFFFF if i == len(chains) - 1 else chains[i + 1][0])
boot_name, boot_ext = boot_file.rsplit('.', 1)
wdir(boot_dir, 2, n83(boot_name, boot_ext), 0x20, first_c, len(data))
assert len(img) == part_size, (len(img), part_size)
open(out, 'wb').write(img)
PY

python3 "$TMP/make-fat.py" "$TMP/$SHELL_FILE" "$TMP/part.img" \
	"$DISK_MIB" "$PART_START_LBA" "$TAIL_RESERVE" "$BOOT_FILE"

dd if="$TMP/part.img" of="$TMP/disk.img" bs=512 seek="$PART_START_LBA" conv=notrunc status=none
cp "$TMP/disk.img" "$OUT_DISK"
SIZE="$(wc -c < "$OUT_DISK" | tr -d ' ')"
DISK_SHA="$(sha256sum "$OUT_DISK" | awk '{print $1}')"
cat > "$OUT_META" <<META
{
  "artifact": "efi-shell-disk.img",
  "shell_url": "$SHELL_URL",
  "shell_sha256": "$ACTUAL_SHA",
  "architecture": "$EFI_SHELL_ARCH",
  "disk_sha256": "$DISK_SHA",
  "size_bytes": $SIZE,
  "partition": "GPT, single EFI System Partition (EF00), FAT16",
  "efi_path": "$EFI_PATH"
}
META
echo "Built $OUT_DISK ($SIZE bytes, sha256 $DISK_SHA)"

echo "Creating ${SUPERFLOPPY_MIB} MiB FAT16 superfloppy with hidden sectors = 0..."
python3 "$TMP/make-fat.py" "$TMP/$SHELL_FILE" "$OUT_FLOPPY" \
	"$SUPERFLOPPY_MIB" 0 0 "$BOOT_FILE"
FLOPPY_SIZE="$(wc -c < "$OUT_FLOPPY" | tr -d ' ')"
FLOPPY_SHA="$(sha256sum "$OUT_FLOPPY" | awk '{print $1}')"
cat > "$OUT_FLOPPY_META" <<META
{
  "artifact": "efi-superfloppy.img",
  "shell_url": "$SHELL_URL",
  "shell_sha256": "$ACTUAL_SHA",
  "architecture": "$EFI_SHELL_ARCH",
  "disk_sha256": "$FLOPPY_SHA",
  "size_bytes": $FLOPPY_SIZE,
  "partition": "unpartitioned FAT16 superfloppy, hidden sectors 0",
  "efi_path": "$EFI_PATH"
}
META
echo "Built $OUT_FLOPPY ($FLOPPY_SIZE bytes, sha256 $FLOPPY_SHA)"
