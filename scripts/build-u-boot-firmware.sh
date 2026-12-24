#!/usr/bin/env bash
# Build Das U-Boot qemu-x86_64 bare-mode ROM for EOS Forge.
#
# Produces a ROM-style firmware image loadable by QEMU via `-bios`.
# This is the lightweight UEFI-capable candidate (U-Boot EFI loader), not OVMF.
#
# Output:
#   vendor/qemu_wasm/firmware/u-boot-x86_64.rom
#   vendor/qemu_wasm/firmware/u-boot-x86_64.meta.json
#
# Usage:
#   bash scripts/build-u-boot-firmware.sh
#   U_BOOT_REF=v2024.10 FORCE=1 bash scripts/build-u-boot-firmware.sh
#
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT"

# Official U-Boot mirror on GitHub (source.denx.de is the canonical upstream
# but is unreliable from some networks; override with U_BOOT_REPO if needed).
U_BOOT_REPO="${U_BOOT_REPO:-https://github.com/u-boot/u-boot.git}"
U_BOOT_REF="${U_BOOT_REF:-v2024.10}"
U_BOOT_COMMIT="${U_BOOT_COMMIT:-}" # optional exact commit override
# Optional explicit boot command. Useful for automated EFI application tests,
# e.g. load from a FAT image and run an EFI binary with bootefi.
U_BOOT_BOOTCMD="${U_BOOT_BOOTCMD:-}"
# qemu-x86_64_defconfig is the default. U-Boot documents 32-bit x86 mode as
# the recommended, more complete mode, so U_BOOT_CONFIG allows building the
# alternate qemu-x86_defconfig without editing this script.
U_BOOT_CONFIG="${U_BOOT_CONFIG:-qemu-x86_64_defconfig}"
U_BOOT_ARTIFACT="${U_BOOT_ARTIFACT:-u-boot-x86_64.rom}"
# Optional Bochs VBE framebuffer build (for the SDL/vidconsole EFI Shell ROM).
# Disabling VESA keeps it from claiming QEMU's PCI 1234:1111 bochs-display.
U_BOOT_VIDEO_BOCHS="${U_BOOT_VIDEO_BOCHS:-0}"
U_BOOT_BOCHS_X="${U_BOOT_BOCHS_X:-1024}"
U_BOOT_BOCHS_Y="${U_BOOT_BOCHS_Y:-768}"
# Optional Linux zboot screen_info handoff from the probed Bochs VBE video
# device. Because CONFIG_VIDEO_VESA is disabled for Bochs VBE, the stock
# pci_rom.c setup_video() reads an empty mode_info and leaves screen_info
# unset, so Linux 6.1's sysfb/simplefb/fbcon never binds to tty0.
U_BOOT_SCREEN_INFO="${U_BOOT_SCREEN_INFO:-0}"
# Optional QEMU i440FX PIRQ routing entry for the virtio-blk-pci slot used by
# the QFW Linux guest (00:04.0 INTA -> PIRQD). Without it U-Boot's $PIR table
# and PIIX INTERRUPT_LINE cover only UHCI and e1000, so a guest kernel without
# ACPI (CONFIG_ACPI=n) cannot route virtio INTx and virtio_blk probe fails.
U_BOOT_PIRQ_VIRTIO="${U_BOOT_PIRQ_VIRTIO:-0}"
# Pin the U-Boot version timestamp by default so repeated builds are
# bit-identical and match the hashes pinned by the QFW generators.
U_BOOT_REPRODUCIBLE="${U_BOOT_REPRODUCIBLE:-1}"
FORCE="${FORCE:-0}"

OUT_DIR="$ROOT/vendor/qemu_wasm/firmware"
OUT_ROM="$OUT_DIR/$U_BOOT_ARTIFACT"
OUT_META="${OUT_ROM%.rom}.meta.json"

if [[ "$FORCE" != "1" && -f "$OUT_ROM" ]]; then
	echo "U-Boot ROM already exists: $OUT_ROM"
	echo "Set FORCE=1 to rebuild."
	exit 0
fi

DOCKER="${DOCKER:-}"
if [[ -z "$DOCKER" ]]; then
	if command -v docker >/dev/null 2>&1 && docker version >/dev/null 2>&1; then
		DOCKER="docker"
	elif command -v docker.exe >/dev/null 2>&1 && docker.exe version >/dev/null 2>&1; then
		DOCKER="docker.exe"
	else
		echo "error: Docker is required for the isolated U-Boot build." >&2
		exit 1
	fi
fi

mkdir -p "$OUT_DIR"

TMP="$(mktemp -d /tmp/eos-u-boot.XXXXXX)"
cleanup() {
	rm -rf "$TMP" >/dev/null 2>&1 || true
}
trap cleanup EXIT

echo "== U-Boot firmware build =="
echo "Repo: $U_BOOT_REPO"
echo "Ref:  $U_BOOT_REF"
echo "Out:  $OUT_ROM"
echo

echo "Cloning U-Boot..."
git clone --quiet --depth 1 --branch "$U_BOOT_REF" "$U_BOOT_REPO" "$TMP/u-boot"
if [[ -n "$U_BOOT_COMMIT" ]]; then
	git -C "$TMP/u-boot" fetch --quiet --depth 1 origin "$U_BOOT_COMMIT"
	git -C "$TMP/u-boot" checkout --quiet --detach "$U_BOOT_COMMIT"
fi
ACTUAL_COMMIT="$(git -C "$TMP/u-boot" rev-parse HEAD)"
ACTUAL_DESC="$(git -C "$TMP/u-boot" describe --always --tags --dirty 2>/dev/null || echo "$ACTUAL_COMMIT")"
# SOURCE_DATE_EPOCH used for reproducible builds. Defaults to the U-Boot
# commit timestamp; override with U_BOOT_SOURCE_DATE_EPOCH to reproduce a
# specific upstream release binary (see scripts/build-firmware.sh).
SOURCE_DATE_EPOCH_VALUE="${U_BOOT_SOURCE_DATE_EPOCH:-$(git -C "$TMP/u-boot" log -1 --format=%ct)}"
echo "Commit: $ACTUAL_COMMIT ($ACTUAL_DESC)"
# U-Boot's scripts/setlocalversion runs `git status` over the source tree.
# On Docker Desktop Windows bind mounts that scan can take >10 minutes. The
# commit/version were already captured and the timestamp is passed explicitly,
# so drop .git before building to keep clean-clone builds practical.
rm -rf "$TMP/u-boot/.git"

# Docker volume paths: docker.exe on Windows needs Windows paths. Git Bash
# (MSYS) otherwise rewrites container paths such as `-w /src` into `C:/.../src`.
SRC_DIR="$TMP/u-boot"
if command -v cygpath >/dev/null 2>&1; then
	SRC_DIR="$(cygpath -w "$TMP/u-boot")"
elif command -v wslpath >/dev/null 2>&1; then
	SRC_DIR="$(wslpath -w "$TMP/u-boot")"
fi

# scripts/config --set-str routes the value through sed's replacement, where
# '&' expands to the whole match. Escape sed metacharacters here (outside the
# single-quoted docker shell payload) so commands like 'load ... && bootefi'
# are stored literally. The escaped value is passed to the container as-is.
ESCAPED_BOOTCMD=""
if [[ -n "$U_BOOT_BOOTCMD" ]]; then
	ESCAPED_BOOTCMD="$(printf '%s' "$U_BOOT_BOOTCMD" | sed -e 's/[\\&]/\\&/g')"
fi

# Bochs VBE quirk: U-Boot writes the VGA attribute-controller PAS bit (0x20)
# without first resetting the flip-flop. QEMU's VGA model interprets that
# write as palette data, leaves ar_index without 0x20 and blanks the display
# (GMODE_BLANK, no console resize). Reading 0x3da resets the flip-flop.
BOCHS_AR_PATCH_PY="$(cat <<'PY'
import pathlib
p = pathlib.Path('drivers/video/bochs.c')
s = p.read_text(encoding='utf-8')
if 'FORGE_AR_FIX' not in s:
    helper = ('static void bochs_vga_write(void *mmio, int index, uint8_t val)\n'
              '{\n\twriteb(val, mmio + VGA_BASE + index);\n}\n')
    if helper not in s:
        raise SystemExit('bochs_vga_write context not found')
    s = s.replace(helper, helper + '\nstatic uint8_t bochs_vga_read(void *mmio, int index)\n{\n\treturn readb(mmio + VGA_BASE + index);\n}\n', 1)
    blank = ('\t/* disable blanking */\n'
             '\tbochs_vga_write(mmio, VGA_ATT_W - VGA_INDEX, VGA_AR_ENABLE_DISPLAY);\n')
    if blank not in s:
        raise SystemExit('disable blanking context not found')
    fixed = ('\t/* disable blanking */\n'
             '\t/* FORGE_AR_FIX: reset the attribute-controller flip-flop (0x3da read)\n'
             '\t * before writing the PAS bit (0x20) to 0x3c0, otherwise QEMU treats\n'
             '\t * it as palette data and keeps the display blanked. */\n'
             '\t(void)bochs_vga_read(mmio, 0x3da - VGA_INDEX);\n'
             '\tbochs_vga_write(mmio, VGA_ATT_W - VGA_INDEX, VGA_AR_ENABLE_DISPLAY);\n')
    s = s.replace(blank, fixed, 1)
    p.write_text(s, encoding='utf-8', newline='')
    print('Patched bochs.c attribute-controller flip-flop reset')
PY
)"

# QFW Linux guest quirk: the upstream qemu-x86_i440fx.dts routes only the PIIX
# UHCI (00:01.2 INTD -> PIRQD) and e1000 (00:03.0 INTA -> PIRQC). The guest
# virtio-blk-pci sits at 00:04.0; QEMU's pc_pci_slot_get_pirq maps its INTA to
# PIRQD ((0 + slot 4 - 1) & 3 = 3), shared with UHCI. With ACPI disabled the
# reference Linux kernel has no other IRQ routing source, so publish this slot
# in the $PIR table and let U-Boot program the PIIX interrupt line register.
PIRQ_VIRTIO_PATCH_PY="$(cat <<'PY'
import pathlib
p = pathlib.Path('arch/x86/dts/qemu-x86_i440fx.dts')
s = p.read_text(encoding='utf-8')
if 'FORGE_VIRTIO_PIRQ' not in s:
    needle = ('\t\t\t\t\t/* e1000 NIC */\n'
              '\t\t\t\t\tPCI_BDF(0, 3, 0) INTA PIRQC\n')
    if needle not in s:
        raise SystemExit('qemu-x86_i440fx.dts pirq-routing context not found')
    extra = ('\t\t\t\t\t/* FORGE_VIRTIO_PIRQ: QFW Linux virtio-blk-pci slot */\n'
             '\t\t\t\t\tPCI_BDF(0, 4, 0) INTA PIRQD\n')
    s = s.replace(needle, needle + extra, 1)
    p.write_text(s, encoding='utf-8', newline='')
    print('Patched qemu-x86_i440fx.dts PIRQ routing for virtio 00:04.0 INTA -> PIRQD')
PY
)"

SCREEN_INFO_PATCH_PY="$(cat <<'PY'
import pathlib, re
p = pathlib.Path('drivers/pci/pci_rom.c')
s = p.read_text(encoding='utf-8')
if 'FORGE_SCREEN_INFO' not in s:
    start = s.index('void setup_video(struct screen_info *screen_info)\n{')
    end = s.index('\nint dm_pci_run_vga_bios(', start)
    replacement = '''void setup_video(struct screen_info *screen_info)
{
	/* FORGE_SCREEN_INFO: hand off the probed Bochs VBE framebuffer to
	 * Linux zboot as VIDEO_TYPE_VLFB so sysfb/simplefb/fbcon can bind
	 * to tty0 (stock mode_info stays empty without CONFIG_VIDEO_VESA).
	 */
	struct udevice *dev;
	struct video_priv *uc_priv;
	struct video_uc_plat *plat;

	if (uclass_get_device(UCLASS_VIDEO, 0, &dev))
		return;
	uc_priv = dev_get_uclass_priv(dev);
	plat = dev_get_uclass_plat(dev);
	if (!uc_priv->xsize || !uc_priv->ysize || !plat->base)
		return;

	screen_info->orig_video_isVGA = VIDEO_TYPE_VLFB;
	screen_info->lfb_width = uc_priv->xsize;
	screen_info->lfb_height = uc_priv->ysize;
	screen_info->lfb_depth = 32;
	screen_info->lfb_linelength = uc_priv->line_length;
	screen_info->lfb_base = plat->base;
	screen_info->lfb_size =
		((screen_info->lfb_linelength * screen_info->lfb_height + 65535)
		 & ~65535) >> 16;
	screen_info->red_size = 8;
	screen_info->red_pos = 16;
	screen_info->green_size = 8;
	screen_info->green_pos = 8;
	screen_info->blue_size = 8;
	screen_info->blue_pos = 0;
	screen_info->rsvd_size = 0;
	screen_info->rsvd_pos = 0;
}
'''
    s = s[:start] + replacement + s[end + 1:]
    p.write_text(s, encoding='utf-8', newline='')
    print('Patched pci_rom.c setup_video() for Bochs VBE Linux screen_info')
PY
)"

echo "Building in Docker..."
MSYS_NO_PATHCONV=1 MSYS2_ARG_CONV_EXCL='*' "$DOCKER" run --rm \
	-e "U_BOOT_BOOTCMD=$U_BOOT_BOOTCMD" \
	-e "U_BOOT_CONFIG=$U_BOOT_CONFIG" \
	-e "ESCAPED_BOOTCMD=$ESCAPED_BOOTCMD" \
	-e "U_BOOT_VIDEO_BOCHS=$U_BOOT_VIDEO_BOCHS" \
	-e "U_BOOT_BOCHS_X=$U_BOOT_BOCHS_X" \
	-e "U_BOOT_BOCHS_Y=$U_BOOT_BOCHS_Y" \
	-e "U_BOOT_SCREEN_INFO=$U_BOOT_SCREEN_INFO" \
	-e "U_BOOT_PIRQ_VIRTIO=$U_BOOT_PIRQ_VIRTIO" \
	-e "U_BOOT_REPRODUCIBLE=$U_BOOT_REPRODUCIBLE" \
	-e "SOURCE_DATE_EPOCH_VALUE=$SOURCE_DATE_EPOCH_VALUE" \
	-e "BOCHS_AR_PATCH_PY=$BOCHS_AR_PATCH_PY" \
	-e "SCREEN_INFO_PATCH_PY=$SCREEN_INFO_PATCH_PY" \
	-e "PIRQ_VIRTIO_PATCH_PY=$PIRQ_VIRTIO_PATCH_PY" \
	-v "$SRC_DIR:/src" -w /src ubuntu:24.04 bash -lc '
	set -euo pipefail
	export DEBIAN_FRONTEND=noninteractive
	apt-get update >/dev/null
	apt-get install -y --no-install-recommends \
		build-essential bc bison flex python3 python3-dev python3-setuptools \
		libssl-dev libgnutls28-dev uuid-dev pkg-config git ca-certificates make swig >/dev/null
	# Git for Windows without native symlink support checks out repository
	# symlinks as one-line text files (e.g. tools/binman/binman -> main.py).
	# Materialize the Python helper links inside the container so Git Bash
	# builds behave like a Linux clone.
	for link in tools/binman/binman tools/buildman/buildman tools/dtoc/dtoc tools/dtoc/test_fdt tools/patman/patman tools/u_boot_pylib/u_boot_pylib; do
		if [ -f "$link" ] && [ ! -L "$link" ]; then
			target="$(cat "$link" 2>/dev/null || true)"
			dir="$(dirname "$link")"
			if [ -n "$target" ] && [ -e "$dir/$target" ] && [ "$(wc -l < "$link")" -eq 0 ]; then
				rm -f "$link"
				ln -s "$target" "$link" 2>/dev/null || cp "$dir/$target" "$link"
				chmod +x "$link"
			fi
		fi
	done
	make "$U_BOOT_CONFIG"
	# The selected QEMU defconfig enables EFI loader support in modern U-Boot.
	# Keep config explicit/visible for audit.
	./scripts/config --enable CONFIG_EFI_LOADER || true
	./scripts/config --enable CONFIG_CMD_BOOTEFI || true
	./scripts/config --enable CONFIG_CMD_BOOTEFI_HELLO || true
	# The SPL 8 KiB simple-malloc arena is exhausted by VESA video setup in
	# qemu-wasm ("alloc_simple() alloc space exhausted"). Let U-Boot proper
	# initialise the video device itself and give both stages more early heap.
	./scripts/config --disable CONFIG_SPL_VIDEO || true
	./scripts/config --set-val CONFIG_SPL_SYS_MALLOC_F_LEN 0x10000 || true
	./scripts/config --set-val CONFIG_SYS_MALLOC_F_LEN 0x10000 || true
	# qemu-wasm hangs in `virtio scan` with the legacy PCI transport. Use
	# modern VirtIO only; the QEMU side still presents virtio-blk-pci.
	./scripts/config --disable CONFIG_VIRTIO_PCI_LEGACY || true
	./scripts/config --enable CONFIG_VIRTIO_PCI || true
	if [[ "${U_BOOT_REPRODUCIBLE:-0}" == "1" ]]; then
		EPOCH="${SOURCE_DATE_EPOCH_VALUE:-$(git log -1 --format=%ct 2>/dev/null || date +%s)}"
		export SOURCE_DATE_EPOCH="$EPOCH"
		export KBUILD_BUILD_TIMESTAMP="@$EPOCH"
		echo "Reproducible build timestamp: $KBUILD_BUILD_TIMESTAMP"
	fi
	if [[ "${U_BOOT_VIDEO_BOCHS:-0}" == "1" ]]; then
		printf "%s\n" "$BOCHS_AR_PATCH_PY" | python3 -
		if [[ "${U_BOOT_SCREEN_INFO:-0}" == "1" ]]; then
			printf "%s\n" "$SCREEN_INFO_PATCH_PY" | python3 -
		fi
		./scripts/config --enable CONFIG_VIDEO_BOCHS
		./scripts/config --set-val CONFIG_VIDEO_BOCHS_SIZE_X "$U_BOOT_BOCHS_X"
		./scripts/config --set-val CONFIG_VIDEO_BOCHS_SIZE_Y "$U_BOOT_BOCHS_Y"
		./scripts/config --disable CONFIG_VIDEO_VESA || true
	fi
	if [[ "${U_BOOT_PIRQ_VIRTIO:-0}" == "1" ]]; then
		printf "%s\n" "$PIRQ_VIRTIO_PATCH_PY" | python3 -
	fi
	if [[ -n "${U_BOOT_BOOTCMD:-}" ]]; then
		./scripts/config --set-str CONFIG_BOOTCOMMAND "$ESCAPED_BOOTCMD"
	fi
	make olddefconfig
	make -j"$(nproc)"
	test -f u-boot.rom
'

cp "$TMP/u-boot/u-boot.rom" "$OUT_ROM"
SIZE="$(wc -c < "$OUT_ROM" | tr -d ' ')"
SHA256="$(sha256sum "$OUT_ROM" | awk '{print $1}')"
PIRQ_FIELD=""
if [[ "$U_BOOT_PIRQ_VIRTIO" == "1" ]]; then
	PIRQ_FIELD=$',\n  "pirq_routing": "virtio-blk-pci 00:04.0 INTA -> PIRQD (qemu-x86_i440fx.dts patch)"'
fi

cat > "$OUT_META" <<META
{
  "artifact": "$U_BOOT_ARTIFACT",
  "source_repo": "$U_BOOT_REPO",
  "source_ref": "$U_BOOT_REF",
  "source_commit": "$ACTUAL_COMMIT",
  "source_describe": "$ACTUAL_DESC",
  "config": "$U_BOOT_CONFIG",
  "video": "$(if [[ "$U_BOOT_VIDEO_BOCHS" == "1" ]]; then echo "bochs-vbe ${U_BOOT_BOCHS_X}x${U_BOOT_BOCHS_Y}x32 (AR flip-flop reset, VESA disabled$(if [[ "$U_BOOT_SCREEN_INFO" == "1" ]]; then echo ", Linux screen_info handoff"; fi))"; else echo "stock"; fi)",
  "reproducible": $([[ "$U_BOOT_REPRODUCIBLE" == "1" ]] && echo true || echo false),
  "source_date_epoch": $SOURCE_DATE_EPOCH_VALUE,
  "boot_command": $(python3 -c 'import json,sys; print(json.dumps(sys.argv[1]))' "$U_BOOT_BOOTCMD")$PIRQ_FIELD,
  "build_env": "docker ubuntu:24.04",
  "size_bytes": $SIZE,
  "sha256": "$SHA256",
  "license": "GPL-2.0+ (U-Boot; see upstream Licenses/)",
  "notes": "Bare-mode x86 ROM for QEMU (-bios) built from $U_BOOT_CONFIG. $(if [[ "$U_BOOT_VIDEO_BOCHS" == "1" ]]; then echo "Bochs VBE framebuffer ${U_BOOT_BOCHS_X}x${U_BOOT_BOCHS_Y}x32 with the bochs.c VGA attribute-controller flip-flop reset patch; CONFIG_VIDEO_VESA disabled. Video output goes to vidconsole,serial as compiled into CONFIG_BOOTCOMMAND."; else echo "EFI loader enabled; verify GOP/EFI runtime behavior on target qemu-wasm build."; fi)"
}
META

echo
echo "Built: $OUT_ROM"
echo "Size:  $SIZE"
echo "SHA256:$SHA256"
echo "Meta:  $OUT_META"
