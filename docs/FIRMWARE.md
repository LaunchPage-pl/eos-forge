# Firmware: BIOS and UEFI (Das U-Boot)

This document describes the two firmware paths in eos-forge and the
currently verified state of U-Boot x86_64 boot in QEMU WASM. Das U-Boot is the
**only UEFI firmware**; OVMF pflash has been removed from the contract,
validation, runtime, assets and distribution.

## 1. Architecture (no separate runtimes)

Forge has **one** QEMU WASM backend. Firmware selection happens only through the
manifest JSON - there is no separate runtime for BIOS and UEFI.

| `firmware` | Firmware source | How QEMU loads it | Notes |
| --- | --- | --- | --- |
| `bios` | SeaBIOS (`pc-bios/bios-256k.bin`) | `-bios` | Existing, working path. Unchanged. |
| `uefi` + `uefi.backend: "u-boot"` | `u-boot-x86_64.rom` | `-bios` | Only UEFI path for EFI Shell (U-Boot EFI loader). `backend` is optional and defaults to `"u-boot"`. |

The storage-free QFW variant uses `u-boot-x86_64-qfwprobe.rom` with the same
`u-boot` backend and is described in section 5.

The legacy OVMF pflash fields (`uefi.backend: "ovmf"`, `uefi.code`/`uefi.vars`,
top-level `ovmfCode`/`ovmfVars`) are no longer accepted. Both validators reject
them with the migration error
`OVMF backend removed; use firmware:"uefi" with uefi.rom`.
There is no pflash option in `js/qemu-wasm-module.js`, and no `OVMF*.fd` assets
ship in `dist/machine/firmware/`.

U-Boot in `qemu-x86_64` mode is a ROM loaded with `-bios`. Its `uefi.rom` file
is staged into `/pack/uefi-rom.bin` and passed with `-bios`.
Optionally, `vgabios-stdvga.bin` is attached as an option ROM. The runtime
rejects `firmware: "uefi"` without a UEFI ROM instead of falling back to
SeaBIOS.

### Manifest JSON schema

```json
{
  "schema": "forge-manifest/v1",
  "name": "my-uboot-efi",
  "memory": 134217728,
  "firmware": "uefi",
  "uefi": {
    "backend": "u-boot",
    "rom": "../machine/firmware/u-boot-x86_64.rom"
  },
  "media": [
    {
      "type": "hda",
      "url": "../machine/firmware/efi-superfloppy.img",
      "transport": "modern"
    }
  ],
  "display": { "width": 1024, "height": 768, "depth": 32 }
}
```

This is the FAT-disk EFI Shell configuration in `systems/efi-shell.json`:
U-Boot as the only UEFI backend, a FAT superfloppy disk in `media`, and
`transport: "modern"`. The GPT image described in section 3 remains available
for tests. This FAT-disk path is **not a confirmed boot**: its block-device
reads fail in this qemu-wasm build (section 4). A working `Shell>` prompt is
confirmed on the separate storage-free QFW serial path (section 5).

Validation (public `forge-manifest/v1` in `js/vnext.js` +
`systems/manifest.schema.json`; legacy `forge-system/v1` in
`js/forge-runtime.js` + `systems/schema.json`):

- `firmware: "uefi"` requires `uefi.rom` (Das U-Boot); `uefi.backend`, if
  present, must be `"u-boot"`.
- The legacy `forge-system/v1` validator rejects UEFI fields when `firmware` is
  not `uefi`; both validators reject unknown keys.
- The removed OVMF fields (`uefi.backend: "ovmf"`, `uefi.code`, `uefi.vars`,
  top-level `ovmfCode`/`ovmfVars`) are rejected with the migration error
  `OVMF backend removed; use firmware:"uefi" with uefi.rom`.
- A manifest cannot inject engine/executable URLs or an `engine` key - the SDK
  owns the engine and URLs under `/machine/`.
- A manifest without a boot source is accepted only as an unbootable template
  whose `name` ends with `-template`; `Forge.validateManifest` accepts it,
  `Forge.create` rejects it, and `template: true` is always rejected.
- Optional `media[].interface` accepts `"virtio"` (default, no change to the
  SeaBIOS/Linux paths) or `"ide"`. IDE mode is for U-Boot `load ide ...`
  diagnostics and is not required for ordinary systems.
- Optional `media[].transport` accepts `"transitional"` (default, equivalent to
  the existing `-drive if=virtio`) or `"modern"`. Mode `"modern"` emits an
  explicit `-device virtio-blk-pci,disable-legacy=on` and is intended only for
  U-Boot diagnostics with `CONFIG_VIRTIO_PCI_LEGACY=n`.

## 2. Building U-Boot (reproducible)

`npm run firmware` (`scripts/build-firmware.sh`) builds all firmware assets in
dependency order: the stock U-Boot ROM, the UEFI Shell and FAT disk images, the
QFW probe ROM plus `shellx64-bzimage.bin`, and (when the guest `bzImage` from
`npm run qemu-assets` is staged) the QFW Linux `zboot` ROM
`u-boot-x86_64-qfwlinux.rom`. It needs Docker and network access; every pinned
input is SHA256-verified and existing artifacts are reused. The individual
steps can still be run directly:

`scripts/build-u-boot-firmware.sh` builds Das U-Boot in an isolated Docker
container (`ubuntu:24.04`) and writes:

- `vendor/qemu_wasm/firmware/u-boot-x86_64.rom`
- `vendor/qemu_wasm/firmware/u-boot-x86_64.meta.json`

The script:

- clones the official source `https://github.com/u-boot/u-boot.git`
  (the canonical upstream is `https://source.denx.de/u-boot/u-boot.git`;
  `U_BOOT_REPO` overrides it),
- pins tag `v2024.10` by default (variables `U_BOOT_REF`, `U_BOOT_COMMIT`),
- uses `make qemu-x86_64_defconfig`; `U_BOOT_CONFIG=qemu-x86_defconfig` builds
  an alternative 32-bit version (according to U-Boot Kconfig, x86_32 is older
  and more complete than the experimental x86_64), and `U_BOOT_ARTIFACT`
  changes the output file name,
- explicitly enables `CONFIG_EFI_LOADER`, `CONFIG_CMD_BOOTEFI`,
  `CONFIG_CMD_BOOTEFI_HELLO`,
- optionally sets `CONFIG_BOOTCOMMAND` through `U_BOOT_BOOTCMD`,
- records repository, ref, commit, config, boot command, size, SHA256 and license
  in the metadata.

Run it with:

```bash
bash scripts/build-u-boot-firmware.sh
# forced rebuild with an explicit boot command:
U_BOOT_BOOTCMD='load virtio 0:0 0x1000000 EFI/BOOT/BOOTX64.EFI && bootefi 0x1000000' \
  FORCE=1 bash scripts/build-u-boot-firmware.sh
```

Docker on Linux does not work in this environment (`protocol not available`);
the script detects this and uses `docker.exe` from Windows. Required packages in
the container:
`build-essential bc bison flex python3 python3-dev python3-setuptools swig
uuid-dev libssl-dev libgnutls28-dev pkg-config git ca-certificates make`.

Current artifact (built with modern VirtIO transport only, an explicit
`CONFIG_BOOTCOMMAND` that loads EFI Shell from FAT, explicit console
assignment to `serial,vidconsole`, and `U_BOOT_REPRODUCIBLE=1` with
`SOURCE_DATE_EPOCH=1797714433`):

- source commit: `f919c3a889f0ec7d63a48b5d0ed064386b0980bd` (`v2024.10`),
- size: `2097152` bytes,
- SHA256: `1f63ce8fd2dab5ef4aa9b92b6ddb4638724a0ece190c53576bf2082a2e693afe`,
- `boot_command`: `setenv stdout serial,vidconsole; setenv stderr serial,vidconsole; virtio scan; load virtio 0:0 0x1000000 EFI/BOOT/BOOTX64.EFI && bootefi 0x1000000`.
- additionally: `CONFIG_SPL_VIDEO=n`, `CONFIG_SPL_SYS_MALLOC_F_LEN=0x10000`,
  `CONFIG_SYS_MALLOC_F_LEN=0x10000` (fixes `alloc_simple() alloc space
  exhausted` in SPL) and `CONFIG_VIRTIO_PCI_LEGACY=n` with
  `CONFIG_VIRTIO_PCI=y` still set.

`npm run firmware` sets that boot command, `U_BOOT_REPRODUCIBLE=1` and
`U_BOOT_SOURCE_DATE_EPOCH=1797714433` for the stock ROM so the rebuilt bytes
match the pinned SHA256 above (the timestamp string embedded in the image).
Override `U_BOOT_SOURCE_DATE_EPOCH` for a custom build.

Note: `scripts/config --set-str` passes its value through `sed`, where `&` means
the whole match. The script escapes `&` and `\` before writing, so `&&` in the
boot command is preserved literally.

### QFW Linux `zboot` ROM (`u-boot-x86_64-qfwlinux.rom`)

`scripts/build-uboot-qfw-linux-firmware.sh` builds the experimental UEFI-path
ROM (manifest `systems/linux-uefi.json`) and is also invoked as step 4/4 of
`npm run firmware` when `vendor/qemu_wasm/guest/bzImage` is staged. It pins the
reference guest kernel by size and SHA256 (the build fails loudly if
`npm run qemu-assets` produced a different `bzImage`), then builds U-Boot with
`U_BOOT_VIDEO_BOCHS=1` (1024x768x32), `U_BOOT_SCREEN_INFO=1` and
`U_BOOT_PIRQ_VIRTIO=1`. `qfw load` receives the kernel and cmdline through QEMU
fw_cfg and `zboot` starts the bzImage via the legacy x86 boot protocol because
the reference kernel has no `CONFIG_EFI_STUB`.

Current pinned inputs and output:

- guest kernel (`GUEST_REVISION=linux-ps2-atkbd-fbcon-v2` in
  `scripts/fetch-qemu-assets.sh`): `vendor/qemu_wasm/guest/bzImage`,
  `3391616` bytes, SHA256
  `8c69737516203bf6d0d58ed326719b5d3974edab2d23866550ed4250781ca5c6`.
- ROM: `vendor/qemu_wasm/firmware/u-boot-x86_64-qfwlinux.rom`,
  `2097152` bytes, SHA256
  `855e23075afded0b3aef932541f523390c63819cecc23af4fef8bb182bc0dc45`
  (recorded with the build metadata in `u-boot-x86_64-qfwlinux.meta.json`).

**Updating the pinned `bzImage`:** run `npm run qemu-assets` (or
`bash scripts/fetch-qemu-assets.sh`) to rebuild the guest kernel and rootfs,
then update `KERNEL_BYTES_EXPECTED` and `KERNEL_SHA256_EXPECTED` in
`scripts/build-uboot-qfw-linux-firmware.sh` to the new `bzImage` size and
SHA256. Rebuild the ROM with `FORCE=1 bash
scripts/build-uboot-qfw-linux-firmware.sh` so the new `BOOTCOMMAND` carries the
exact `zboot` size hex (`0x...`), and refresh the pinned ROM size/SHA256 above.
Then run `npm run build:dist` to stage the ROM into
`dist/machine/firmware/`. The build intentionally refuses a mismatched
`bzImage` instead of passing a stale size to `zboot`.

**`U_BOOT_SCREEN_INFO=1` (VGA/framebuffer handoff to Linux, qfwlinux only):**
when `U_BOOT_VIDEO_BOCHS=1` is set, `scripts/build-u-boot-firmware.sh` patches
`drivers/pci/pci_rom.c` `setup_video()` (marker `FORGE_SCREEN_INFO`). The patch
reads `UCLASS_VIDEO` device 0 (`bochs_video`), takes `xsize`/`ysize`/
`line_length` from `video_priv` and `plat->base` from the Bochs VBE BAR0 (the
physical framebuffer address, `0xd0000000`), and fills Linux `screen_info` as
`VIDEO_TYPE_VLFB`, 1024x768x32, stride 4096, XRGB8888 (`red 8@16`, `green 8@8`,
`blue 8@0`, `rsvd 0@0`), with
`lfb_size = ALIGN(stride * height, 64K) >> 16 = 0x30`. U-Boot calls
`setup_video()` from `setup_zimage()` in `arch/x86/lib/zimage.c` during
`zboot_setup()`, before `zboot_go()`. This is needed because
`CONFIG_VIDEO_VESA` is disabled for Bochs VBE, so stock `setup_video()` leaves
`screen_info` empty and Linux 6.1's `sysfb`/`simplefb`/`fbcon` never binds to
`tty0`. Linux 6.1 `sysfb_parse_mode` requires the exact
`SIMPLEFB_FORMATS` entry `'x8r8g8b8'` and
`lfb_size << 16 >= height * stride` (`0x300000 == 0x300000`). The ROM metadata
records this as `Linux screen_info handoff` in the `video` field. The guest
kernel side of the handoff is `GUEST_REVISION=linux-ps2-atkbd-fbcon-v2`, which
enables `CONFIG_SYSFB`, `CONFIG_SYSFB_SIMPLEFB`, `CONFIG_FB_SIMPLE`, the CFB
fillrect/copyarea/imageblit helpers, `CONFIG_FRAMEBUFFER_CONSOLE`,
`CONFIG_VT_HW_CONSOLE_BINDING`, `CONFIG_FONT_8x8` and `CONFIG_FONT_8x16`, along
with `CONFIG_INPUT_KEYBOARD`, `CONFIG_KEYBOARD_ATKBD`, `CONFIG_SERIO_LIBPS2`
and `CONFIG_INPUT_EVDEV` for PS/2 input. Browser-runtime `tty0`/VGA + PS/2
operation is confirmed by the live in-browser QA smoke described below
(`qa/20261224-uefi-fbcon-v2/` under the shared investigation folder).

**`disable_mtrr_trim` (required kernel cmdline parameter):** U-Boot leaves the
x86 MTRRs unset, so Linux 6.1 warns `CPU MTRRs don't cover all of memory` and
rewrites e820 to reserve all RAM (`last_pfn = 0x0`), then panics before VFS
(`No sub-1M memory is available for the trampoline` / NULL pointer
dereference). `systems/linux-uefi.json` includes `disable_mtrr_trim` to prevent
this; removing it reproduces the early panic.

**UEFI console configuration:** the ROM's `CONFIG_BOOTCOMMAND` is
`setenv stdout vidconsole,serial; setenv stderr vidconsole,serial; setenv bootargs; echo QFW_BOOT; qfw cpus; qfw load 0x1000000 0x2000000; zboot 0x1000000 0x33c080`.
`0x33c080` is the pinned `bzImage` size in hex (`3391616` bytes); `qfw load`
sets `filesize` to the payload without the setup header, so `zboot` receives the
full size explicitly. `systems/linux-uefi.json` uses
`earlyprintk=ttyS0,115200n8 console=ttyS0,115200n8 console=tty0` (plus
`root=/dev/vda rootwait ro ... disable_mtrr_trim`), matching the BIOS manifest
`systems/linux.json`: `earlyprintk=ttyS0` provides early boot output,
`console=ttyS0,115200n8` keeps the kernel log on serial, and `console=tty0` is
last so BusyBox init opens `/dev/console` on `tty0` (VGA/fbcon + PS/2).

**Verification status for this console path (native QEMU and browser live QA):**
native QEMU with ROM
`855e23075afded0b3aef932541f523390c63819cecc23af4fef8bb182bc0dc45` and
`bzImage` `8c69737516203bf6d0d58ed326719b5d3974edab2d23866550ed4250781ca5c6`
confirms `simple-framebuffer simple-framebuffer.0: framebuffer at 0xd0000000,
0x300000 bytes`, `format=x8r8g8b8, mode=1024x768x32, linelength=4096`,
`Console: switching to colour frame buffer device 128x48`, `fb0: simplefb
registered!`, `VFS: Mounted root`, and `AT Translated Set 2 keyboard`, with no
`can't find IRQ` / `-28` error (virtio-blk at 00:04.0). An HMP `screendump`
plus `sendkey` test on that 1024x768 Bochs VBE display shows the fbcon kernel
log and `Please press Enter to activate this console.`, then PS/2 Enter and
`uname -a` on `tty0` produce
`Linux localhost 6.1.0 #1 SMP PREEMPT_DYNAMIC Thu Dec 24 14:25:24 UTC 2026
x86_64 GNU/Linux` and the `~ #` prompt (evidence: `serial.log` and `fb-02.png`
in `qa/20261224-uefi-fbcon/native/` under the shared investigation folder).
In-browser live QA (Playwright Chromium over HTTP from `dist`,
`crossOriginIsolated: true`, OffscreenCanvas in a worker) confirms the same path
with ROM `855e23075afded0b3aef932541f523390c63819cecc23af4fef8bb182bc0dc45`
and `bzImage`
`8c69737516203bf6d0d58ed326719b5d3974edab2d23866550ed4250781ca5c6` on
`systems/linux-uefi.json` (`disable_mtrr_trim`,
`console=ttyS0,115200n8 console=tty0`): `input: AT Translated Set 2 keyboard`,
`Console: switching to colour frame buffer device 128x48`,
`simple-framebuffer simple-framebuffer.0: fb0: simplefb registered!`,
`VFS: Mounted root (ext2) readonly on device 254:0`, and `Run /bin/init as init
process`, with no MTRR/e820 panic. PS/2 Enter and `uname -a` produced exactly
20 `INPUT_KEY_RPC`, 0 `serial.send` calls and 0 console errors; the 1024x768
canvas (real `putImageData`, no placeholder) shows the BusyBox prompt,
`~ # uname -a` and `Linux localhost 6.1.0 ...`. Note a known display size
split: the manifest `display` declares 720x400 (VGA text-mode CSS), whereas
fbcon switches the Bochs VBE frame buffer to 1024x768 (`128x48` characters of
8x16); the smoke canvas uses 1024x768 and renders the full fbcon text without
clipping. The shared `bzImage` v2 also shows no BIOS regression (both cmdline
variants, Q0-Q10). Evidence: `result.md` and `smoke/` (`serial.txt`,
`console.log`, canvas PNGs) in `qa/20261224-uefi-fbcon-v2/` under the shared
investigation folder.

`U_BOOT_PIRQ_VIRTIO=1` injects one extra `intel,pirq-routing` entry into
`arch/x86/dts/qemu-x86_i440fx.dts` before building:
`PCI_BDF(0, 4, 0) INTA PIRQD` (marker `FORGE_VIRTIO_PIRQ`). QEMU's i440FX
PIRQ router maps slot 4 INTA to PIRQD (`(0 + 4 - 1) & 3`), shared with UHCI.
Without ACPI (`CONFIG_ACPI=n`) the Linux guest relies on the `$PIR` table and
U-Boot's PIIX `INTERRUPT_LINE` programming; upstream U-Boot routes only UHCI
(00:01.2) and e1000 (00:03.0). In the browser harness virtio-blk sits at
00:03.0 (already covered by the e1000 entry), but native QEMU with its default
e1000 NIC places it at 00:04.0, where the missing PIRQ entry makes `virtio_blk`
probe fail with `virtio-pci: can't find IRQ for PCI INT A` / `error -28`. The
ROM metadata records the applied patch as `"pirq_routing"`.

## 3. FAT disk with a real EFI Shell

`scripts/build-efi-shell-image.sh` creates a reproducible GPT/FAT16 image:

- downloads `shellx64.efi` from the `26H2` release of the
  [pbatard/UEFI-Shell](https://github.com/pbatard/UEFI-Shell) project,
- verifies SHA256
  `4922d9885ac92d8ab58e5da4eb8ad6cbfbe651ea9cdc03a1ba67355e5ede83b1`,
  and stages the verified file as `vendor/qemu_wasm/firmware/shellx64.efi`
  for the QFW generator,
- creates a 32 MiB GPT with one `EF00` partition (EFI System Partition),
  written deterministically in Python (no host `sgdisk` dependency),
- places `EFI/BOOT/BOOTX64.EFI` on it,
- writes `vendor/qemu_wasm/firmware/efi-shell-disk.img` and the metadata file
  `efi-shell-disk.meta.json` (SHA256 of the whole image; current image:
  `b12074f3c3ada2efa1ae746a44543e9144d0e5154284c8c7626b63029efb582c`).

`efi-superfloppy.img` is also used for `bootefi` tests — a non-partitioned
16 MiB FAT16 volume with the same EFI Shell file (U-Boot `virtio 0:0` reads it
as the whole device). The script writes its metadata as well; the current image
is exactly `16777216` bytes with SHA256
`10514544b3bbb3b2d91c45a46d5e9e32bde5318a295fc31dccfc15a8bb55b732`.
Two generator bugs were fixed: the `EFI-SHELL` volume label had 9 characters,
which lengthened the 11-byte FAT 8.3 directory entry and the whole image by one
byte; and the sector count was written into a 32-bit field even though both
images fit in the FAT16 16-bit field (`tot16`). A further fix moved the file
data to cluster 4 directly after the `EFI`/`BOOT` directories — the previous
generator left two dead clusters marked EOC, which could confuse FAT readers.
Despite these fixes, U-Boot qemu-x86_64 still does not read the FAT directory
through AHCI in qemu-wasm.

The EFI Shell used is a real EFI application (not an emulation, not a synthetic
test).

## 4. FAT-disk path: runtime verification status (as of 2026-12-19)

The results below are **historical**: they describe the FAT-disk U-Boot path
before the QFW and canvas/VBE work. Current confirmed behaviour is in sections 2,
5 and 6. Results from real QEMU WASM in a browser (CDP/Chrome, canvas mounted
before `vm.start()`):

### What works

- `npm test` passes (63/63 Node tests reported across host, SDK and Inspector
  suites, including firmware, IDE and provenance tests).
- U-Boot `v2024.10` **boots** as `-bios` in QEMU WASM: SPL reports
  `Video: 1024x768x32`, and U-Boot proper reaches `Hit any key to stop
  autoboot` and the console. After disabling `CONFIG_SPL_VIDEO` and enlarging
  both malloc arenas, `alloc_simple() alloc space exhausted` no longer appears
  in the current log (build 8).
- The QEMU framebuffer bridge **works**: a direct read from WASM returns
  `ForgeFramebuffer {magic=0x464f5247 ("FORG"), width=640, height=480,
  data_ptr>0, sequence}` with an increasing `sequence`. The same applies to the
  Linux/SeaBIOS path. Pixel data is still black until the guest draws something
  on VGA (booting in WASM/TCG takes much longer than in native QEMU).
- The ROM build script and the EFI image build script are reproducible and
  record the commit and SHA256 in metadata.
- SeaBIOS remains untouched; OVMF pflash was removed from the contract,
  runtime and distributed assets.
- Optional `media[].interface: "ide"` validates correctly and generates
  `-drive if=ide,...` (covered by a unit test); the default `virtio` is
  unchanged.

### What does not work / remains open

- **The canvas stays black** (zero non-black pixels in the WASM data and on the
  canvas), even though the framebuffer bridge returns a valid `FORG` 640x480.
  U-Boot reports `Video: 1024x768x0`, but the QEMU VGA surface remains in the
  default 640x480 mode and is not populated.
- A marker test (`echo BEFORE;virtio scan;echo SCAN_DONE;...`) shows that the
  hang happens **inside `virtio scan`**: `BEFORE` appears but `SCAN_DONE` never
  does (not even after 105 s). This applies to both the default `transitional`
  transport (`-drive if=virtio`) and explicitly modern mode
  (`-device virtio-blk-pci,disable-legacy=on`). There is no `load`, no `bootefi`
  and no EFI Shell output. This is a VirtIO emulation limitation of this
  qemu-wasm build, not a FAT or partition-index error.
- Without `virtio scan`, the explicit `CONFIG_BOOTCOMMAND` with
  `load virtio 0:0 ... && bootefi ...` fails with
  `** Bad device specification virtio 0 **` /
  `Couldn't find partition virtio 0:0` / `do_load() Can't set block device`,
  because the device was never probed.
- IDE diagnostics with explicit `ide reset; ide info` prove that the disk is
  detected: `Bus 0: OK`, `Device 0: QEMU HARDDISK`, correct capacity
  (16 MiB for the superfloppy, 32 MiB for GPT). ATA PIO reads still fail:
  `Error (no IRQ) dev 0 blk 0: status 0xd0`,
  `IDE read: device 0 not ready`, `fs_devread() ** fs_devread read error -
  block`. For the GPT image, `** No partition table - ide 0 **` also appears
  because GPT sectors cannot be read. This is an IDE/ATA emulation limitation of
  this qemu-wasm build, not an error in the `0:0` / `0:1` partition index.
- A rebuild with `CONFIG_VIRTIO_PCI_LEGACY=n` (SHA256
  `1f63ce8fd2dab5ef4aa9b92b6ddb4638724a0ece190c53576bf2082a2e693afe`)
  was performed and does remove the earlier state of "no characters after the
  countdown", but it does not remove the `virtio scan` hang itself.
- AHCI diagnostics (`-device ich9-ahci` + `scsi scan`) confirm disk detection
  and capacity (`QEMU HARDDISK`, `Capacity: 16.0 MB`), but `fatls` returns
  `0 file(s), 0 dir(s)` and `load scsi 0:0 ...` ends with
  `do_load() Failed to load 'EFI/BOOT/BOOTX64.EFI'`. Neither the FAT16 BPB fix
  (`tot16`) nor a valid cluster chain starting at cluster 4 changed this result.
  For the GPT image, `part list` recognises the EFI type from PMBR, but
  `invalid partition 1` means the GPT data is not accepted by `find_valid_gpt()`
  in U-Boot. This is an AHCI/ATA and sector-read emulation limitation in this
  qemu-wasm build, not a defect in the EFI application itself (the `scsi 0:0`
  syntax was also verified as a valid whole-device FAT read).
- Automatic U-Boot bootflow (without a custom bootcmd) reports:
  `efi_set_blk_dev_to_system_partition() No EFI system partition`,
  `efi_var_to_file() Failed to persist EFI variables`,
  `fatal: no kernel available`.
- The CD-ROM/ISO path fails in this qemu-wasm build:
  `Error (no IRQ) dev 2 blk 10: status 0x41`,
  `ATAPI_ISSUE: (no DRQ)`, `device 2 not ready status 80`.

**We do not declare the criterion successful** ("U-Boot displays a console on
the canvas and runs a real EFI application from FAT") until a real browser test
confirms it.

### Next steps

1. Document the failure of every real block bus (VirtIO, IDE/ATA, ATAPI/AHCI) in
   this qemu-wasm; the AHCI path has already been checked and does not read the
   FAT directory. A 32-bit U-Boot was also built
   (`qemu-x86_defconfig`, SHA256
   `12921b74dfc068ba61a24edb7dde3b1f3c3954aff88a5e758d470adcbe6861f6`)
   together with an image containing `shellia32.efi`; it is the correct
   architecture for `bootefi`, but 32-bit U-Boot also stops at `virtio scan` in
   this qemu-wasm.
2. If EFI Shell starts but the canvas is black, investigate video configuration:
   `CONFIG_VIDEO`, `CONFIG_VGA`, `CONFIG_BOCHS_VBE`, other `-vga` modes
   supported by this qemu-wasm build, and console selection in
   `forgen_capture_framebuffer` (currently it takes the first console with a
   surface).
3. Regression tests for artifact metadata and EFI image structure are already
   added.

## 5. QFW path: verified EFI Shell over fw_cfg (2026-12-20)

The block-device paths above remain historical. A storage-free path now boots
the real EFI Shell in the browser: U-Boot reads the Shell from QEMU fw_cfg.
The QFW system is serial-only (`-nographic`), so it does not mount a canvas.

- `scripts/build-uboot-qfw-firmware.sh` verifies the stock `u-boot-x86_64.rom`
  (`1f63ce8fd2dab5ef4aa9b92b6ddb4638724a0ece190c53576bf2082a2e693afe`) and
  `shellx64.efi`
  (`4922d9885ac92d8ab58e5da4eb8ad6cbfbe651ea9cdc03a1ba67355e5ede83b1`), then
  writes `vendor/qemu_wasm/firmware/u-boot-x86_64-qfwprobe.rom`
  (`214d8cee6120d9b1d2ad22a8d7a2d5ad9c6e5ced3014bf672b7f7975b4307af4`) and
  `shellx64-bzimage.bin`
  (`7c38ac2aaf5868c3fc41491039f045bb16b83ec9d4738053b3bc7597ef468f28`) with
  adjacent `.meta.json` files.
- The ROM patches only `CONFIG_BOOTCOMMAND` and the default serial console
  variables. The boot command is:
  `setenv stdout serial; setenv stderr serial; setenv bootargs; echo QFW_BOOT; qfw cpus; qfw load 0x1000000 0x2000000; bootefi 0x1000400:11c000`.
  Clearing `bootargs` prevents the Shell from trying to run `init=/sbin/init`
  as a command at startup.
- `shellx64-bzimage.bin` is a fake Linux bzImage: a 1024-byte setup header
  followed by the raw `shellx64.efi`. QEMU exposes the payload as
  `FW_CFG_KERNEL_DATA`; `qfw load` copies it to `0x1000400`, and `bootefi`
  starts it with explicit size `0x11c000`.
- `systems/efi-shell-uboot-qfw-probe.json` wires that kernel and ROM with no
  block media. It remains a serial-only diagnostic manifest, not an
  example page (`display.backend: "none"`, no canvas backend, serial console
  only); the shipped example is the canvas Linux demo in
  `examples/forge/index.html`.
- Browser serial transcript captured from `vm.on('serial')` (the actual EDK2
  prompt is `Shell>`, not `EFI Shell>`; the prompt ends with a space):

```text
Shell> ver
UEFI Interactive Shell v2.2
edk2-stable202608 (https://github.com/pbatard/UEFI-Shell)
UEFI v2.100 (Das U-Boot, 0x20241000)
Shell>
```

The same runtime changes fix two host issues: `js/qemu-wasm-module.js` now
shares one initialization promise per machine (no duplicate QEMU instance) and
`js/eos.js` delivers serial bytes synchronously (no dropped bytes during a boot
burst). `npm run build:dist` regenerates the QFW artifacts when the pinned
inputs are present and copies them into `dist/machine/firmware/`.

## 6. Canvas/VBE variant (experimental)

`systems/efi-shell-canvas-vga.json` is the canvas counterpart of the QFW probe:
the same storage-free fw_cfg Shell payload with a U-Boot ROM built by
`scripts/build-uboot-qfw-vga-firmware.sh` (`CONFIG_VIDEO_BOCHS=y`, 1024x768x32,
EFI GOP). The guest framebuffer is copied from QEMU's VGA surface into the
`<canvas>` mounted by `examples/forge/index.html`.

Status:

- A non-empty framebuffer / GOP mode is reported for this variant, and serial
  diagnostics indicate the `Shell>` prompt renders on the canvas. The exact
  browser transcript or screenshot is **not stored in the repository**, so treat
  the visible canvas prompt as reported rather than independently documented.
- **Interactive keyboard input is not verified for this EFI Shell canvas
  variant** (`systems/efi-shell-canvas-vga.json`). There is no proven full
  `DOM keydown → Emscripten/SDL2 → QEMU input → PS/2 enqueue → IRQ1` chain with
  a `KEY_PATH_OBSERVED` finding for the Shell GOP path. Do not confuse this with
  the QFW Linux `tty0`/fbcon + PS/2 path in section 2, which is confirmed by
  live browser QA. The text in `examples/forge/index.html` describing key
  forwarding states the intended path, not a verified result for this variant.
  Use `Forge.diagnostics` (see [INSPECTOR.md](INSPECTOR.md)) to investigate;
  the stock QEMU WASM build reports `unsupported` (`QEMU_PROBE_UNAVAILABLE`).

## 7. License and distribution

- Das U-Boot: **GPL-2.0+** (upstream `Licenses/`). The ROM is built from source
  and may be distributed as a separate firmware component; the distributor must
  provide source access under GPLv2 §3.
- UEFI Shell (pbatard/edk2 release 26H2): distributed as a separate firmware
  asset; keep the upstream UEFI Shell license notice.
- QEMU remains GPLv2 as a separate component — see
  [`../THIRD-PARTY.md`](../THIRD-PARTY.md). Forge (GPL-3.0) does not relicense
  QEMU or the firmware.
- Metadata in `vendor/qemu_wasm/firmware/*.meta.json` is the authoritative
  source for versions and hashes of every artifact.
