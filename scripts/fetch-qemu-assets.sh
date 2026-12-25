#!/usr/bin/env bash
# Fetch/build QEMU WASM artifacts for EOS Forge (x86_64 guest).
#
# Supported (recommended): Docker Desktop / Docker Engine.
# This follows the official ktock/qemu-wasm build flow:
#   https://github.com/ktock/qemu-wasm
#
# Artifacts are NOT committed. Output goes to vendor/qemu_wasm/:
#   qemu-system-x86_64.wasm / .js / .worker.js
#   pc-bios/*               (SeaBIOS + VGA BIOS)
#   guest/bzImage, guest/rootfs.bin (small BusyBox Linux used by examples/basic)
#
# By default QEMU is built with SDL2 enabled so Forge can render a real VGA
# framebuffer into a <canvas>. Set QEMU_WASM_SDL=0 for the legacy headless
# (-nographic) build. Both modes keep the serial console via Module.pty.
#
# Usage:
#   bash scripts/fetch-qemu-assets.sh
#   QEMU_WASM_COMMIT=<commit-or-branch> FORCE=1 bash scripts/fetch-qemu-assets.sh
#
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT"

QEMU_WASM_REPO="${QEMU_WASM_REPO:-https://github.com/ktock/qemu-wasm.git}"
# Pinned so that a published Forge build can be reproduced exactly.
QEMU_WASM_COMMIT="${QEMU_WASM_COMMIT:-0ef7b4e2814b231705d8371dd7997f5b72e70baf}"
# SDL2 is Emscripten's canvas backend for QEMU's VGA console and guest input.
QEMU_WASM_SDL="${QEMU_WASM_SDL:-1}"
# Optional Forge Inspector native probe (ABI v1). Requires the SDL build:
# it records SDL input plus PS/2 enqueue/IRQ events into a static SPSC ring in
# WASM memory and exports _forgen_inspector_info(). A stock artifact has no
# export, so Forge.diagnostics reports the QEMU layer as `unsupported`.
QEMU_WASM_INSPECTOR="${QEMU_WASM_INSPECTOR:-0}"
VENDOR="$ROOT/vendor/qemu_wasm"
GUEST="$VENDOR/guest"

mkdir -p "$VENDOR" "$GUEST"

echo "== QEMU WASM artifact staging =="
echo "Repo:    $QEMU_WASM_REPO"
echo "Commit:  $QEMU_WASM_COMMIT"
echo "SDL:     $QEMU_WASM_SDL"
echo "Inspector probe: $QEMU_WASM_INSPECTOR"
echo "Target:  $VENDOR"
echo

fetch_pc_bios() {
	local base="https://raw.githubusercontent.com/ktock/qemu-wasm/${QEMU_WASM_COMMIT}/pc-bios"
	local dest="$VENDOR/pc-bios"
	mkdir -p "$dest"
	echo "== pc-bios =="
	local f
	for f in bios-256k.bin vgabios-stdvga.bin kvmvapic.bin linuxboot_dma.bin efi-e1000.rom; do
		if [[ -f "$dest/$f" ]]; then
			continue
		fi
		echo "  - $f"
		curl -fsSL -o "$dest/$f" "$base/$f"
	done
}

FORCE="${FORCE:-0}"
NEED_QEMU_BUILD=0
if [[ "$FORCE" == "1" || ! -f "$VENDOR/qemu-system-x86_64.wasm" || ! -f "$VENDOR/qemu-system-x86_64.js" ]]; then
	NEED_QEMU_BUILD=1
fi
NEED_GUEST=0
GUEST_REVISION="linux-guest-fs-v8"
GUEST_STAMP="$GUEST/.build-revision"
if [[ ! -f "$GUEST/bzImage" || ! -f "$GUEST/rootfs.bin" || ! -f "$GUEST_STAMP" || "$(cat "$GUEST_STAMP" 2>/dev/null || true)" != "$GUEST_REVISION" ]]; then
	NEED_GUEST=1
fi

if [[ "$NEED_QEMU_BUILD" == "0" && "$NEED_GUEST" == "0" ]]; then
	echo "QEMU artifacts and guest fixtures are already present."
	echo "Delete them or set FORCE=1 to force a rebuild."
	fetch_pc_bios
	echo "Done."
	exit 0
fi

if ! command -v docker >/dev/null 2>&1; then
	echo "error: docker not found." >&2
	echo "Building qemu-wasm requires Docker (it provides the wasm deps like glib/pixman)." >&2
	echo "Install Docker Desktop (Windows/macOS) or Docker Engine (Linux), then re-run:" >&2
	echo "  bash scripts/fetch-qemu-assets.sh" >&2
	exit 1
fi

JOBS="${JOBS:-$(nproc 2>/dev/null || sysctl -n hw.ncpu 2>/dev/null || echo 4)}"
TMP="$(mktemp -d)"
SRC="$TMP/qemu-wasm"
# Docker Desktop needs a Windows path for bind mounts, and Git Bash/MSYS would
# otherwise rewrite the container-side "/qemu" into "C:/Program Files/Git/qemu".
if command -v cygpath >/dev/null 2>&1; then
	SRC_DOCKER="$(cygpath -m "$SRC")"
else
	SRC_DOCKER="$SRC"
fi
cleanup() {
	docker rm -f build-qemu-wasm >/dev/null 2>&1 || true
	# Docker/meson may create root-owned files in the mounted source tree; clean via container.
	if [[ -d "$SRC" ]] && command -v docker >/dev/null 2>&1; then
		MSYS_NO_PATHCONV=1 docker run --rm -v "$SRC_DOCKER":/qemu alpine sh -c 'rm -rf /qemu/* /qemu/.[!.]* /qemu/..?* 2>/dev/null || true' >/dev/null 2>&1 \
			|| MSYS_NO_PATHCONV=1 docker run --rm -v "$SRC_DOCKER":/qemu eos-forge-qemu-wasm-build sh -c 'rm -rf /qemu/* /qemu/.[!.]* /qemu/..?* 2>/dev/null || true' >/dev/null 2>&1 \
			|| true
	fi
	chmod -R u+rwX "$TMP" >/dev/null 2>&1 || true
	rm -rf "$TMP" >/dev/null 2>&1 || true
}
trap cleanup EXIT

echo "Cloning $QEMU_WASM_REPO@$QEMU_WASM_COMMIT ..."
# `--branch` only accepts refs; pinned SHAs need an explicit fetch.
# Keep LF endings even when the host Git has core.autocrlf=true: QEMU's
# /qemu/configure is executed by its shebang inside the Linux build container,
# and a CRLF shebang makes exec fail with ENOENT.
git clone --quiet --depth 1 -c core.autocrlf=false -c core.eol=lf "$QEMU_WASM_REPO" "$SRC"
if [[ "$QEMU_WASM_COMMIT" != "master" && "$QEMU_WASM_COMMIT" != "main" ]]; then
	git -C "$SRC" fetch --quiet --depth 1 origin "$QEMU_WASM_COMMIT"
	git -C "$SRC" checkout --quiet --detach FETCH_HEAD
fi

# Meson fetches QEMU's pinned subprojects from gitlab.com, which can refuse
# connections. Use verified GitHub mirrors for the four subprojects needed by
# this build; the pinned revisions in the .wrap files stay unchanged.
echo "Patching QEMU Meson subproject URLs to GitHub mirrors ..."
python3 - "$SRC" <<'PY'
import os
import sys

root = sys.argv[1]
mirrors = {
    "berkeley-softfloat-3.wrap": (
        "https://gitlab.com/qemu-project/berkeley-softfloat-3.git",
        "https://github.com/qemu/berkeley-softfloat-3.git",
    ),
    "berkeley-testfloat-3.wrap": (
        "https://gitlab.com/qemu-project/berkeley-testfloat-3.git",
        "https://github.com/qemu/berkeley-testfloat-3.git",
    ),
    "dtc.wrap": (
        "https://gitlab.com/qemu-project/dtc.git",
        "https://github.com/qemu/dtc.git",
    ),
    "keycodemapdb.wrap": (
        "https://gitlab.com/qemu-project/keycodemapdb.git",
        "https://github.com/qemu/keycodemapdb.git",
    ),
}
for name, (old, new) in mirrors.items():
    path = os.path.join(root, "subprojects", name)
    with open(path, encoding="utf-8") as f:
        source = f.read()
    if old not in source:
        raise SystemExit(f"error: expected GitLab URL missing in {path}")
    with open(path, "w", encoding="utf-8", newline="\n") as f:
        f.write(source.replace(old, new, 1))
    print(f"  {name}: {new}")
PY

# The upstream reference guest kernel disables the AT keyboard input stack
# (CONFIG_INPUT_KEYBOARD, CONFIG_INPUT_EVDEV, CONFIG_SERIO_LIBPS2), so i8042
# raises IRQ1 but no atkbd/input device exists for the VT console. It also
# omits the framebuffer console, so under U-Boot's VIDEO_TYPE_VLFB screen_info
# tty0 falls back to a dummy console. Enable the built-in keyboard and
# simplefb/fbcon drivers so PS/2 Enter and typing reach BusyBox on tty1 both
# under SeaBIOS (vgacon) and U-Boot QFW (simplefb + fbcon).
echo "Patching guest Linux config to enable i8042 AT/PS2 keyboard and fbcon ..."
python3 - "$SRC/examples/x86_64/image/linux_x86_config" <<'PY'
import sys

path = sys.argv[1]
with open(path, encoding='utf-8') as f:
    lines = f.read().splitlines()

# The guest Dockerfile runs `make all` on .config directly (no olddefconfig),
# so Kconfig "select" and "default y" dependencies must be listed explicitly.
required = {
    "CONFIG_INPUT_KEYBOARD": "y",
    "CONFIG_KEYBOARD_ATKBD": "y",
    "CONFIG_SERIO_LIBPS2": "y",
    "CONFIG_INPUT_EVDEV": "y",
    "CONFIG_SYSFB": "y",
    "CONFIG_SYSFB_SIMPLEFB": "y",
    "CONFIG_FB_SIMPLE": "y",
    "CONFIG_FB_CFB_FILLRECT": "y",
    "CONFIG_FB_CFB_COPYAREA": "y",
    "CONFIG_FB_CFB_IMAGEBLIT": "y",
    "CONFIG_FRAMEBUFFER_CONSOLE": "y",
    "CONFIG_VT_HW_CONSOLE_BINDING": "y",
    "CONFIG_FONT_SUPPORT": "y",
    "CONFIG_FONT_8x8": "y",
    "CONFIG_FONT_8x16": "y",
}
out = []
seen = set()
for line in lines:
    matched = None
    for name in required:
        if line == f"# {name} is not set" or line.startswith(f"{name}="):
            matched = name
            break
    if matched is not None:
        if matched not in seen:
            out.append(f"{matched}={required[matched]}")
            seen.add(matched)
    else:
        out.append(line)
# Kconfig omits child symbols (e.g. KEYBOARD_ATKBD) while their parent menu
# is disabled; append any missing symbols so olddefconfig enables them too.
for name, value in required.items():
    if name not in seen:
        out.append(f"{name}={value}")
        seen.add(name)
with open(path, 'w', encoding='utf-8', newline='\n') as f:
    f.write('\n'.join(out) + '\n')
print("  enabled: " + ", ".join(f"{name}={required[name]}" for name in sorted(required)))
PY

if [[ "$NEED_QEMU_BUILD" == "1" ]]; then
	if [[ "$QEMU_WASM_INSPECTOR" == "1" && "$QEMU_WASM_SDL" != "1" ]]; then
		echo "error: QEMU_WASM_INSPECTOR=1 requires QEMU_WASM_SDL=1 (the probe records SDL input + PS/2)." >&2
		exit 1
	fi
	# Patch upstream Dockerfile for moved/unstable zlib URL (zlib.net removes old releases).
	# Use the stable GitHub release mirror / fossils path.
	if grep -q 'https://zlib.net/zlib-$ZLIB_VERSION.tar.xz' "$SRC/Dockerfile"; then
		echo "Patching Dockerfile zlib URL to stable mirror ..."
		sed -i 's|https://zlib.net/zlib-$ZLIB_VERSION.tar.xz|https://github.com/madler/zlib/releases/download/v$ZLIB_VERSION/zlib-$ZLIB_VERSION.tar.xz|g' "$SRC/Dockerfile"
	fi

	# Several Emscripten-specific SDL2 fixes are needed for a working canvas:
	#   1. QEMU runs as a proxied pthread, where SDL2's WebGL renderer crashes
	#      with createShader(). Force the software renderer and let JS blit the
	#      exported framebuffer into Module.canvas on animation frames.
	#   2. The console surface can be a 0x0 placeholder, so never pass 0
	#      dimensions to SDL: canvas blits would throw createImageData().
	#   3. Emscripten's HTML5 library must resolve SDL2's hardcoded "#canvas"
	#      target to Module.canvas, so a mounted canvas with any id works.
	# Only applied to the SDL build; the legacy -nographic build has no SDL UI.
	if [[ "$QEMU_WASM_SDL" == "1" ]] && ! grep -q 'SDL_RENDERER_SOFTWARE' "$SRC/ui/sdl2.c"; then
		echo "Patching QEMU SDL2 for Emscripten canvas (software renderer + nonzero window) ..."
		python3 - "$SRC/ui/sdl2.c" <<'PY'
import sys

path = sys.argv[1]
with open(path, encoding='utf-8') as f:
    source = f.read()

patches = [
    (
        '''        /* The SDL renderer is only used by sdl2-2D, when OpenGL is disabled */
        scon->real_renderer = SDL_CreateRenderer(scon->real_window, -1, 0);
''',
        '''        /* The SDL renderer is only used by sdl2-2D, when OpenGL is disabled.
         * Emscripten's WebGL renderer cannot be used from QEMU's proxied main
         * thread; the framebuffer is exported to JS for canvas blits. */
        SDL_SetHint(SDL_HINT_RENDER_DRIVER, "software");
        scon->real_renderer = SDL_CreateRenderer(scon->real_window, -1, SDL_RENDERER_SOFTWARE);
''',
    ),
    (
        '''void sdl2_window_create(struct sdl2_console *scon)
{
    int flags = 0;

    if (!scon->surface) {
        return;
    }
    assert(!scon->real_window);
''',
        '''void sdl2_window_create(struct sdl2_console *scon)
{
    int flags = 0;
    int width, height;

    if (!scon->surface) {
        return;
    }
    assert(!scon->real_window);

    width = surface_width(scon->surface);
    height = surface_height(scon->surface);
    /* The initial console surface can be a 0x0 placeholder. Emscripten's SDL2
     * video backend allocates its framebuffer surface once, at window
     * creation, and SDL_SetWindowSize does not recreate it. A 0x0 window
     * therefore makes every later canvas blit fail with createImageData().
     * Use a sane fallback; SDL_RenderSetLogicalSize scales guest pixels. */
    if (width <= 0) {
        width = 640;
    }
    if (height <= 0) {
        height = 400;
    }
''',
    ),
    (
        '''    scon->real_window = SDL_CreateWindow("", SDL_WINDOWPOS_UNDEFINED,
                                         SDL_WINDOWPOS_UNDEFINED,
                                         surface_width(scon->surface),
                                         surface_height(scon->surface),
                                         flags);
''',
        '''    scon->real_window = SDL_CreateWindow("", SDL_WINDOWPOS_UNDEFINED,
                                         SDL_WINDOWPOS_UNDEFINED,
                                         width, height, flags);
''',
    ),
    (
        '''void sdl2_window_resize(struct sdl2_console *scon)
{
    if (!scon->real_window) {
        return;
    }

    SDL_SetWindowSize(scon->real_window,
                      surface_width(scon->surface),
                      surface_height(scon->surface));
}
''',
        '''void sdl2_window_resize(struct sdl2_console *scon)
{
    int width, height;

    if (!scon->real_window) {
        return;
    }

    width = surface_width(scon->surface);
    height = surface_height(scon->surface);
    /* Emscripten recreates its window framebuffer surface on resize. Never
     * give it a 0x0 size: createImageData() would throw in the canvas blit. */
    if (width <= 0) {
        width = 640;
    }
    if (height <= 0) {
        height = 400;
    }
    SDL_SetWindowSize(scon->real_window, width, height);
}
''',
    ),
]

for old, new in patches:
    if old not in source:
        raise SystemExit(f'error: could not find SDL2 patch context in {path}')
    source = source.replace(old, new, 1)

with open(path, 'w', encoding='utf-8', newline='') as f:
    f.write(source)
PY
	fi

	if [[ "$QEMU_WASM_SDL" == "1" ]] && ! grep -q 'forgen_get_framebuffer' "$SRC/ui/console.c"; then
		echo "Patching QEMU console to export a guest RGBA framebuffer ..."
		python3 - "$SRC/ui/console.c" <<'PY'
import sys

path = sys.argv[1]
with open(path, encoding='utf-8') as f:
    source = f.read()

patches = [
    (
        '''#include "qemu/osdep.h"
#include "ui/console.h"
''',
        '''#include "qemu/osdep.h"
#ifdef __EMSCRIPTEN__
#include <emscripten.h>
#endif
#include "ui/console.h"
''',
    ),
    (
        '''void dpy_gfx_update(QemuConsole *con, int x, int y, int w, int h)
{
''',
        '''#ifdef __EMSCRIPTEN__
/* Forge framebuffer bridge: keep an RGBA copy of the guest VGA surface in
 * WASM memory. JS calls forgen_capture_framebuffer() from a canvas animation
 * frame and blits the buffer into Module.canvas. Avoiding calls from QEMU's
 * proxied pthread into JS prevents an Asyncify deadlock during early boot. */
typedef struct ForgeFramebuffer {
    uint32_t magic;
    uint32_t width;
    uint32_t height;
    uint32_t data_ptr;
    uint32_t sequence;
} ForgeFramebuffer;

#define FORGE_FB_MAGIC 0x464f5247U /* "FORG" */
static ForgeFramebuffer forge_fb;
static uint8_t *forge_fb_data;
static size_t forge_fb_data_size;

EMSCRIPTEN_KEEPALIVE
uintptr_t forgen_get_framebuffer(void)
{
    return (uintptr_t)&forge_fb;
}

static void forge_canvas_draw(QemuConsole *con)
{
    DisplaySurface *surf = con->surface;
    pixman_format_code_t fmt;
    uint8_t *src;
    uint8_t *dst;
    int w, h, stride, x, y;
    size_t needed;

    if (!surf || !surf->image || (surf->flags & QEMU_PLACEHOLDER_FLAG)) {
        return;
    }
    w = surface_width(surf);
    h = surface_height(surf);
    if (w <= 0 || h <= 0 || w > 4096 || h > 4096) {
        return;
    }
    needed = (size_t)w * h * 4;
    if (needed > forge_fb_data_size) {
        uint8_t *tmp = g_realloc(forge_fb_data, needed);
        if (!tmp) {
            return;
        }
        forge_fb_data = tmp;
        forge_fb_data_size = needed;
    }
    dst = forge_fb_data;
    src = surface_data(surf);
    stride = surface_stride(surf);
    fmt = surface_format(surf);

    switch (fmt) {
    case PIXMAN_x8r8g8b8:
    case PIXMAN_a8r8g8b8:
        for (y = 0; y < h; y++) {
            uint8_t *s = src + (size_t)y * stride;
            uint8_t *d = dst + (size_t)y * w * 4;
            for (x = 0; x < w; x++) {
                d[x * 4 + 0] = s[x * 4 + 2];
                d[x * 4 + 1] = s[x * 4 + 1];
                d[x * 4 + 2] = s[x * 4 + 0];
                d[x * 4 + 3] = 255;
            }
        }
        break;
    case PIXMAN_b8g8r8x8:
    case PIXMAN_b8g8r8a8:
        for (y = 0; y < h; y++) {
            uint8_t *s = src + (size_t)y * stride;
            uint8_t *d = dst + (size_t)y * w * 4;
            for (x = 0; x < w; x++) {
                d[x * 4 + 0] = s[x * 4 + 1];
                d[x * 4 + 1] = s[x * 4 + 2];
                d[x * 4 + 2] = s[x * 4 + 3];
                d[x * 4 + 3] = 255;
            }
        }
        break;
    case PIXMAN_x8b8g8r8:
    case PIXMAN_a8b8g8r8:
        for (y = 0; y < h; y++) {
            uint8_t *s = src + (size_t)y * stride;
            uint8_t *d = dst + (size_t)y * w * 4;
            for (x = 0; x < w; x++) {
                d[x * 4 + 0] = s[x * 4 + 0];
                d[x * 4 + 1] = s[x * 4 + 1];
                d[x * 4 + 2] = s[x * 4 + 2];
                d[x * 4 + 3] = 255;
            }
        }
        break;
    case PIXMAN_r8g8b8x8:
    case PIXMAN_r8g8b8a8:
        for (y = 0; y < h; y++) {
            uint8_t *s = src + (size_t)y * stride;
            uint8_t *d = dst + (size_t)y * w * 4;
            for (x = 0; x < w; x++) {
                d[x * 4 + 0] = s[x * 4 + 3];
                d[x * 4 + 1] = s[x * 4 + 2];
                d[x * 4 + 2] = s[x * 4 + 1];
                d[x * 4 + 3] = 255;
            }
        }
        break;
    case PIXMAN_r5g6b5:
        for (y = 0; y < h; y++) {
            uint16_t *s = (uint16_t *)(src + (size_t)y * stride);
            uint8_t *d = dst + (size_t)y * w * 4;
            for (x = 0; x < w; x++) {
                uint16_t px = s[x];
                d[x * 4 + 0] = ((px >> 11) & 0x1f) * 255 / 31;
                d[x * 4 + 1] = ((px >> 5) & 0x3f) * 255 / 63;
                d[x * 4 + 2] = (px & 0x1f) * 255 / 31;
                d[x * 4 + 3] = 255;
            }
        }
        break;
    case PIXMAN_x1r5g5b5:
        for (y = 0; y < h; y++) {
            uint16_t *s = (uint16_t *)(src + (size_t)y * stride);
            uint8_t *d = dst + (size_t)y * w * 4;
            for (x = 0; x < w; x++) {
                uint16_t px = s[x];
                d[x * 4 + 0] = ((px >> 10) & 0x1f) * 255 / 31;
                d[x * 4 + 1] = ((px >> 5) & 0x1f) * 255 / 31;
                d[x * 4 + 2] = (px & 0x1f) * 255 / 31;
                d[x * 4 + 3] = 255;
            }
        }
        break;
    default:
        return;
    }

    forge_fb.magic = FORGE_FB_MAGIC;
    forge_fb.width = (uint32_t)w;
    forge_fb.height = (uint32_t)h;
    forge_fb.data_ptr = (uint32_t)(uintptr_t)dst;
    forge_fb.sequence++;
}

/* JS calls this from requestAnimationFrame, i.e. on Emscripten's main thread.
 * Reading the surface there avoids calling into JS from QEMU's pthread while
 * an Asyncify unwind is in progress. */
EMSCRIPTEN_KEEPALIVE
uintptr_t forgen_capture_framebuffer(void)
{
    QemuConsole *con;

    /* Pick the first console that already has a real graphic surface. */
    QTAILQ_FOREACH(con, &consoles, next) {
        forge_fb.width = 0;
        forge_canvas_draw(con);
        if (forge_fb.width > 0 && forge_fb.height > 0 && forge_fb.data_ptr) {
            break;
        }
    }
    return (uintptr_t)&forge_fb;
}
#endif

void dpy_gfx_update(QemuConsole *con, int x, int y, int w, int h)
{
''',
    ),
    (
        '''    if (!qemu_console_is_visible(con)) {
        return;
    }
    dpy_gfx_update_texture(con, con->surface, x, y, w, h);
''',
        '''    if (!qemu_console_is_visible(con)) {
        return;
    }
#ifdef __EMSCRIPTEN__
    forge_canvas_draw(con);
#endif
    dpy_gfx_update_texture(con, con->surface, x, y, w, h);
''',
    ),
    (
        '''    surface = qemu_create_placeholder_surface(width, height, noinit);
    dpy_gfx_replace_surface(s, surface);
''',
        '''#ifdef __EMSCRIPTEN__
    /* SDL2 needs a real surface from the start; a placeholder never receives
     * dpy_gfx_update() calls and would leave the mounted canvas black. */
    surface = qemu_create_displaysurface(width, height);
#else
    surface = qemu_create_placeholder_surface(width, height, noinit);
#endif
    dpy_gfx_replace_surface(s, surface);
''',
    ),
]

for old, new in patches:
    if old not in source:
        raise SystemExit(f'error: could not find console.c patch context: {old[:80]!r}')
    source = source.replace(old, new, 1)

with open(path, 'w', encoding='utf-8', newline='') as f:
    f.write(source)
PY
	fi
	if [[ "$QEMU_WASM_INSPECTOR" == "1" ]]; then
		echo "Patching QEMU sources with the Forge Inspector probe (QEMU_WASM_INSPECTOR=1) ..."
		cp "$ROOT/scripts/qemu-inspector/forge-inspector.h" "$SRC/include/ui/forge-inspector.h"
		cp "$ROOT/scripts/qemu-inspector/forge-inspector.c" "$SRC/ui/forge-inspector.c"
		python3 - "$SRC" <<'PY'
import sys
from pathlib import Path

src = Path(sys.argv[1])

def patch(rel, pairs):
    path = src / rel
    text = path.read_text(encoding='utf-8')
    for old, new in pairs:
        count = text.count(old)
        if count != 1:
            raise SystemExit(f'error: QEMU Inspector patch context in {rel} matched {count} times: {old[:70]!r}')
        text = text.replace(old, new, 1)
    path.write_text(text, encoding='utf-8', newline='')

patch('ui/meson.build', [
    ("  'clipboard.c',\n", "  'clipboard.c',\n  'forge-inspector.c',\n"),
])

patch('ui/sdl2-input.c', [
    (
        '''#include "trace.h"

void sdl2_process_key(struct sdl2_console *scon,
                      SDL_KeyboardEvent *ev)
{
    int qcode;
    QemuConsole *con = scon->dcl.con;

    if (ev->keysym.scancode >= qemu_input_map_usb_to_qcode_len) {
        return;
    }
    qcode = qemu_input_map_usb_to_qcode[ev->keysym.scancode];
    trace_sdl2_process_key(ev->keysym.scancode, qcode,
                           ev->type == SDL_KEYDOWN ? "down" : "up");
    qkbd_state_key_event(scon->kbd, qcode, ev->type == SDL_KEYDOWN);
''',
        '''#include "trace.h"
#include "ui/forge-inspector.h"

void sdl2_process_key(struct sdl2_console *scon,
                      SDL_KeyboardEvent *ev)
{
    int qcode;
    QemuConsole *con = scon->dcl.con;

    if (ev->keysym.scancode >= qemu_input_map_usb_to_qcode_len) {
        forgen_inspector_record_input(Q_KEY_CODE_UNMAPPED, 0,
                                      ev->type == SDL_KEYDOWN, 0);
        return;
    }
    qcode = qemu_input_map_usb_to_qcode[ev->keysym.scancode];
    trace_sdl2_process_key(ev->keysym.scancode, qcode,
                           ev->type == SDL_KEYDOWN ? "down" : "up");
    /* Forge Inspector: native QEMU input observation, no JS calls here. */
    forgen_inspector_record_input((uint32_t)qcode,
                                  qcode != Q_KEY_CODE_UNMAPPED,
                                  ev->type == SDL_KEYDOWN,
                                  qcode != Q_KEY_CODE_UNMAPPED);
    qkbd_state_key_event(scon->kbd, qcode, ev->type == SDL_KEYDOWN);
''',
    ),
])

patch('hw/input/ps2.c', [
    (
        '''#include "ui/console.h"
#include "ui/input.h"
#include "sysemu/reset.h"
''',
        '''#include "ui/console.h"
#include "ui/input.h"
#include "ui/forge-inspector.h"
#include "sysemu/reset.h"
''',
    ),
    (
        '''/* keycode is the untranslated scancode in the current scancode set. */
static void ps2_put_keycode(void *opaque, int keycode)
''',
        '''/* Forge Inspector: observe the keyboard-only PS/2 queue path. Never calls
 * into JS from QEMU's pthread; writes two numeric records instead. */
static void forge_ps2_queue_key(PS2State *ps, int scancode)
{
    int before = ps->queue.count;
    int after;
    int coalesced;

    ps2_queue(ps, scancode);
    after = ps->queue.count;
    coalesced = before > 0;
    forgen_inspector_record_ps2_enqueue((uint32_t)scancode, (uint32_t)after,
                                        (uint32_t)coalesced);
    if (after > before) {
        forgen_inspector_record_ps2_irq((uint32_t)scancode, (uint32_t)after,
                                        (uint32_t)coalesced);
    }
}

/* keycode is the untranslated scancode in the current scancode set. */
static void ps2_put_keycode(void *opaque, int keycode)
''',
    ),
    ("ps2_queue(ps, translate_table[keycode] | 0x80);", "forge_ps2_queue_key(ps, translate_table[keycode] | 0x80);"),
    ("ps2_queue(ps, translate_table[keycode]);", "forge_ps2_queue_key(ps, translate_table[keycode]);"),
    ("ps2_queue(ps, keycode);", "forge_ps2_queue_key(ps, keycode);"),
])
PY
	fi
	echo "Building Docker image (qemu-wasm deps) ..."
	docker build -t eos-forge-qemu-wasm-build - < "$SRC/Dockerfile"

	echo "Starting build container ..."
	docker rm -f build-qemu-wasm >/dev/null 2>&1 || true
	# Mount as rw: meson may need to initialize subprojects (e.g. dtc) in the source tree.
	MSYS_NO_PATHCONV=1 docker run --rm -d --name build-qemu-wasm -v "$SRC_DOCKER":/qemu eos-forge-qemu-wasm-build >/dev/null

	if [[ "$QEMU_WASM_SDL" == "1" ]]; then
		# SDL2's Emscripten video driver hardcodes the target "#canvas". This
		# Emscripten build has offscreen-canvas support disabled, so the HTML5
		# library would resolve that with document.querySelector("#canvas") and
		# fail for any SDK canvas with a different id (giving SDL a 0x0 window).
		# Teach the library to resolve "#canvas" to Module.canvas, which Forge
		# sets to the canvas passed to vm.display.mount().
		echo "Patching Emscripten HTML5 library to honour Module.canvas ..."
		docker exec -i build-qemu-wasm python3 - <<'PY'
path = '/emsdk/upstream/emscripten/src/library_html5.js'
with open(path, encoding='utf-8') as f:
    source = f.read()
if 'QEMU_WASM_MODULE_CANVAS' not in source:
    old = """  $findEventTarget: (target) => {
    target = maybeCStringToJsString(target);
"""
    new = """  $findEventTarget: (target) => {
    target = maybeCStringToJsString(target);
    // QEMU_WASM_MODULE_CANVAS: SDL2 uses the literal "#canvas" target.
    if (target === '#canvas' && typeof Module !== 'undefined' && Module['canvas']) {
      return Module['canvas'];
    }
"""
    if old not in source:
        raise SystemExit(f'error: could not find Emscripten findEventTarget in {path}')
    with open(path, 'w', encoding='utf-8', newline='') as f:
        f.write(source.replace(old, new, 1))
PY
	fi
	if [[ "$QEMU_WASM_SDL" == "1" && "$QEMU_WASM_INSPECTOR" == "1" ]]; then
		# Forge Inspector: instrument Emscripten's registerKeyEventCallback so
		# the real keydown/keyup callback invocation on the browser main thread
		# is observable from JS. The hook only calls optional Module callbacks;
		# without them it is a no-op. It never calls WASM from the QEMU pthread.
		echo "Patching Emscripten SDL2/HTML5 libraries with the Forge Inspector key hook ..."
		docker exec -i build-qemu-wasm python3 - <<'PY'
path = '/emsdk/upstream/emscripten/src/library_html5.js'
with open(path, encoding='utf-8') as f:
    source = f.read()
if 'QEMU_WASM_INSPECTOR_HOOK' not in source:
    old_handler = """    var keyEventHandlerFunc = (e) => {
#if ASSERTIONS
      assert(e);
#endif
"""
    new_handler = """    var keyEventHandlerFunc = (e) => {
      // QEMU_WASM_INSPECTOR_HOOK: observe the real Emscripten key callback on
      // the browser main thread before SDL's callback is proxied to QEMU.
      try {
        if (typeof Module !== 'undefined' && typeof Module['forgenInspectorOnKey'] === 'function') {
          Module['forgenInspectorOnKey'](e, eventTypeString, findEventTarget(target));
        }
      } catch (err) { /* Inspector must never interfere with input */ }
#if ASSERTIONS
      assert(e);
#endif
"""
    old_return = """      handlerFunc: keyEventHandlerFunc,
      useCapture
    };
    return JSEvents.registerOrRemoveHandler(eventHandler);
  },

  // In DOM capturing and bubbling sequence"""
    new_return = """      handlerFunc: keyEventHandlerFunc,
      useCapture
    };
    var forgenRegistered = JSEvents.registerOrRemoveHandler(eventHandler);
    try {
      if (typeof Module !== 'undefined' && typeof Module['forgenInspectorHookReady'] === 'function') {
        Module['forgenInspectorHookReady']({ eventType: eventTypeString, target: eventHandler.target, useCapture: useCapture });
      }
    } catch (err) { /* Inspector must never interfere with input registration */ }
    return forgenRegistered;
  },

  // In DOM capturing and bubbling sequence"""
    if old_handler not in source:
        raise SystemExit(f'error: could not find Emscripten keyEventHandlerFunc in {path}')
    if old_return not in source:
        raise SystemExit(f'error: could not find Emscripten key event registration in {path}')
    source = source.replace(old_handler, new_handler, 1).replace(old_return, new_return, 1)
    with open(path, 'w', encoding='utf-8', newline='') as f:
        f.write(source)

# Emscripten's SDL2 port (QL library_sdl.js) does NOT use HTML5's
# registerKeyEventCallback: it registers SDL.receiveEvent directly on
# Module.keyboardListeningElement (document by default). QEMU's -display sdl
# goes through SDL2, so observe the real SDL2 event callback there as well.
sdl_path = '/emsdk/upstream/emscripten/src/library_sdl.js'
with open(sdl_path, encoding='utf-8') as f:
    sdl = f.read()
if 'QEMU_WASM_INSPECTOR_SDL2_HOOK' not in sdl:
    old_receive = """    receiveEvent: (event) => {
      function unpressAllPressedKeys() {
"""
    new_receive = """    receiveEvent: (event) => {
      // QEMU_WASM_INSPECTOR_SDL2_HOOK: observe the real Emscripten SDL2 event
      // callback on the browser main thread before SDL forwards it to QEMU.
      try {
        if (typeof Module !== 'undefined' && typeof Module['forgenInspectorOnKey'] === 'function') {
          Module['forgenInspectorOnKey'](event, event.type, SDL.forgenInspectorKeyboardTarget || document);
        }
      } catch (err) { /* Inspector must never interfere with input */ }
      function unpressAllPressedKeys() {
"""
    old_listen = """      var keyboardListeningElement = Module['keyboardListeningElement'] || document;
      keyboardListeningElement.addEventListener("keydown", SDL.receiveEvent);
"""
    new_listen = """      var keyboardListeningElement = Module['keyboardListeningElement'] || document;
      SDL.forgenInspectorKeyboardTarget = keyboardListeningElement;
      try {
        if (typeof Module !== 'undefined' && typeof Module['forgenInspectorHookReady'] === 'function') {
          Module['forgenInspectorHookReady']({ eventType: 'keydown', target: keyboardListeningElement, useCapture: false });
        }
      } catch (err) { /* Inspector must never interfere with input registration */ }
      keyboardListeningElement.addEventListener("keydown", SDL.receiveEvent);
"""
    if old_receive not in sdl:
        raise SystemExit(f'error: could not find SDL.receiveEvent in {sdl_path}')
    if old_listen not in sdl:
        raise SystemExit(f'error: could not find SDL keyboard listener registration in {sdl_path}')
    sdl = sdl.replace(old_receive, new_receive, 1).replace(old_listen, new_listen, 1)
    with open(sdl_path, 'w', encoding='utf-8', newline='') as f:
        f.write(sdl)
PY
	fi

	echo "Configuring + building qemu-system-x86_64 (this takes a while) ..."
	EXTRA_CFLAGS="-O3 -g -Wno-error=unused-command-line-argument -matomics -mbulk-memory -DNDEBUG -DG_DISABLE_ASSERT -D_GNU_SOURCE -sASYNCIFY=1 -pthread -sPROXY_TO_PTHREAD=1 -sFORCE_FILESYSTEM -sALLOW_TABLE_GROWTH -sTOTAL_MEMORY=2300MB -sWASM_BIGINT -sMALLOC=mimalloc --js-library=/build/node_modules/xterm-pty/emscripten-pty.js -sEXPORT_ES6=1 -sASYNCIFY_IMPORTS=ffi_call_js"
	if [[ "$QEMU_WASM_INSPECTOR" == "1" ]]; then
		# Native SPSC ring + Emscripten HTML5 key callback hook. Both flags are
		# compiled in: the JS side only activates when Forge.diagnostics attaches.
		EXTRA_CFLAGS="$EXTRA_CFLAGS -DFORGE_INSPECTOR=1 -DFORGE_INSPECTOR_EMSCRIPTEN_HOOK=1"
	fi
	# Keep flags identical to upstream's x86_64 example. Extra flags such as
	# --with-coroutine=fiber change timer/coroutine behaviour and prevent the
	# guest kernel from completing PIT/TSC calibration.
	SDL_OPTION=()
	if [[ "$QEMU_WASM_SDL" == "1" ]]; then
		SDL_OPTION=(--enable-sdl)
	fi
	# sdl2-config lives in Emscripten's sysroot/bin; QEMU's configure uses it
	# to discover the SDL2 port (which provides the canvas framebuffer).
	# Git Bash/MSYS rewrites `-e PATH=/emsdk/...` into a Windows path, which
	# makes `emconfigure` disappear inside the container. Disable argument
	# conversion for the docker exec calls so PATH and /qemu paths stay POSIX.
	EMSDK_PATH="/emsdk/upstream/emscripten/cache/sysroot/bin:/emsdk:/emsdk/upstream/emscripten:/emsdk/node/16.20.0_64bit/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin"
	# Emscripten 3.1.50 has a known deadlock: _emscripten_run_callback_on_thread()
	# proxies HTML5 input callbacks (mouse/keyboard/resize/focus) to the target
	# thread with emscripten_proxy_sync(). With -sPROXY_TO_PTHREAD the browser
	# main thread can block in a futex while the pthread waits for main, hanging
	# the guest early in boot (Emscripten #22442; fixed upstream in PR #22443 /
	# commit 5f0643b, but not in this pinned emsdk). Apply the upstream async
	# proxying workaround so real mouse input stays live and cannot deadlock.
	echo "Patching Emscripten HTML5 callbacks to async proxying (Emscripten #22442) ..."
	MSYS_NO_PATHCONV=1 docker exec -i -e PATH="$EMSDK_PATH" build-qemu-wasm python3 - <<'PY'
path = '/emsdk/upstream/emscripten/system/lib/html5/callback.c'
with open(path, encoding='utf-8') as f:
    source = f.read()
if 'QEMU_WASM_ASYNC_HTML5_CALLBACK' not in source:
    old = """  em_proxying_queue* q = emscripten_proxy_get_system_queue();
  callback_args_t arg = {
    .callback = f,
    .event_type = event_type,
    .event_data = event_data,
    .user_data = user_data,
  };

  if (!emscripten_proxy_sync(q, t, do_callback, &arg)) {
    assert(false && "emscripten_proxy_sync failed");
  }
"""
    new = """  em_proxying_queue* q = emscripten_proxy_get_system_queue();
  // QEMU_WASM_ASYNC_HTML5_CALLBACK: args are heap-allocated because the async
  // proxy invokes the callback after this function returns (do_callback frees it).
  callback_args_t* arg = malloc(sizeof(callback_args_t));
  arg->callback = f;
  arg->event_type = event_type;
  arg->event_data = event_data;
  arg->user_data = user_data;

  // Temporary workaround for Emscripten #22442 mouse callback deadlock (PROXY_TO_PTHREAD); replace with proper upstream fix.
  if (!emscripten_proxy_async(q, t, do_callback, arg)) {
    assert(false && "emscripten_proxy_async failed");
  }
"""
    if old not in source:
        raise SystemExit(f'error: could not find Emscripten callback.c proxy context in {path}')
    with open(path, 'w', encoding='utf-8', newline='') as f:
        f.write(source.replace(old, new, 1))
PY
	# libhtml5.a is prebuilt in emsdk's cache. Force a rebuild so the patched
	# callback.c is actually linked into the final WASM (not the stale archive).
	MSYS_NO_PATHCONV=1 docker exec -i -e PATH="$EMSDK_PATH" build-qemu-wasm python3 /emsdk/upstream/emscripten/embuilder.py build libhtml5 --force
	# Emscripten 3.1.50's libc JS __syscall_poll ignores its timeout when asking
	# stream_ops.poll(): it always passes -1 (wait forever). xterm-pty's TTY poll
	# then parks QEMU's main-loop thread on PTY input even for timeout=0
	# (nonblocking), starving timers and dispatch. Forward the real timeout so
	# timeout=0 returns immediately and positive timeouts stay bounded and
	# interruptible (PTY readable/signal or timeout wake).
	echo "Patching Emscripten __syscall_poll to forward timeout ..."
	MSYS_NO_PATHCONV=1 docker exec -i -e PATH="$EMSDK_PATH" build-qemu-wasm python3 - <<'PY'
path = '/emsdk/upstream/emscripten/src/library_syscall.js'
with open(path, encoding='utf-8') as f:
    source = f.read()
if 'QEMU_WASM_POLL_TIMEOUT_FORWARD' not in source:
    old = """      if (stream) {
        mask = SYSCALLS.DEFAULT_POLLMASK;
        if (stream.stream_ops.poll) {
          mask = stream.stream_ops.poll(stream, -1);
        }
      }
"""
    new = """      if (stream) {
        mask = SYSCALLS.DEFAULT_POLLMASK;
        if (stream.stream_ops.poll) {
          // QEMU_WASM_POLL_TIMEOUT_FORWARD: honour the caller's poll timeout
          // instead of forcing an unbounded wait in xterm-pty's TTY handler.
          mask = stream.stream_ops.poll(stream, timeout);
        }
      }
"""
    if source.count(old) != 1:
        raise SystemExit(f'error: could not find Emscripten __syscall_poll timeout context in {path}')
    with open(path, 'w', encoding='utf-8', newline='') as f:
        f.write(source.replace(old, new, 1))
PY
	MSYS_NO_PATHCONV=1 docker exec \
		-e PATH="$EMSDK_PATH" \
		build-qemu-wasm emconfigure /qemu/configure --static --target-list=x86_64-softmmu --cpu=wasm32 --cross-prefix= \
		--without-default-features --enable-system "${SDL_OPTION[@]}" \
		--extra-cflags="$EXTRA_CFLAGS" --extra-cxxflags="$EXTRA_CFLAGS" \
		--extra-ldflags="-sEXPORTED_RUNTIME_METHODS=getTempRet0,setTempRet0,addFunction,removeFunction,TTY,FS"

	MSYS_NO_PATHCONV=1 docker exec \
		-e PATH="$EMSDK_PATH" \
		build-qemu-wasm emmake make -j"$JOBS" qemu-system-x86_64

	echo "Copying artifacts ..."
	# Emscripten output names can vary by version/options; copy what exists.
	docker cp build-qemu-wasm:/build/qemu-system-x86_64.wasm "$VENDOR/qemu-system-x86_64.wasm"
	docker cp build-qemu-wasm:/build/qemu-system-x86_64 "$VENDOR/qemu-system-x86_64.js" 2>/dev/null || \
		docker cp build-qemu-wasm:/build/qemu-system-x86_64.js "$VENDOR/qemu-system-x86_64.js"
	docker cp build-qemu-wasm:/build/qemu-system-x86_64.worker.js "$VENDOR/qemu-system-x86_64.worker.js" 2>/dev/null || true
	if [[ "$QEMU_WASM_INSPECTOR" == "1" ]]; then
		# Provenance is copied to dist/machine/ by scripts/build-dist.sh so a
		# deployed build can be checked against the exact WASM bytes.
		WASM_SHA="$(sha256sum "$VENDOR/qemu-system-x86_64.wasm" | awk '{print $1}')"
		JS_SHA="$(sha256sum "$VENDOR/qemu-system-x86_64.js" | awk '{print $1}')"
		WASM_BYTES="$(stat -c%s "$VENDOR/qemu-system-x86_64.wasm")"
		JS_BYTES="$(stat -c%s "$VENDOR/qemu-system-x86_64.js")"
		cat > "$VENDOR/inspector-provenance.json" <<JSON
{
  "schema": "forge-inspector.native-provenance/v1",
  "abiVersion": 1,
  "magic": "FINP",
  "qemuWasmCommit": "$QEMU_WASM_COMMIT",
  "buildFlag": "QEMU_WASM_INSPECTOR=1",
  "defines": ["FORGE_INSPECTOR=1", "FORGE_INSPECTOR_EMSCRIPTEN_HOOK=1"],
  "artifacts": {
    "qemu-system-x86_64.wasm": { "sha256": "$WASM_SHA", "bytes": $WASM_BYTES },
    "qemu-system-x86_64.js": { "sha256": "$JS_SHA", "bytes": $JS_BYTES }
  }
}
JSON
	else
		# Never leave provenance from an older inspector build next to a stock build.
		rm -f "$VENDOR/inspector-provenance.json"
	fi
else
	echo "QEMU artifacts already present; skipping emulator build."
fi

if [[ "$NEED_GUEST" == "1" ]]; then
	echo "== guest fixtures =="
	echo "Building small BusyBox Linux image (bzImage + rootfs.bin) ..."
	GUEST_TMP="$TMP/guest"
	mkdir -p "$GUEST_TMP"
	# Install the binary-safe guest FS agent into the rootfs image so it is
	# available at /usr/sbin/eos-fs-agent inside the guest. A static C binary
	# is required: the FORG frame header contains NUL bytes that BusyBox sh
	# cannot hold in shell variables.
	cp "$ROOT/scripts/guest-fs-agent.c" "$SRC/examples/x86_64/image/guest-fs-agent.c"
	# Patch the guest Dockerfile: compile the agent in the rootfs-dev stage
	# (ubuntu, which has gcc), NOT in the final FROM scratch stage.
	# Insert before the mke2fs step.
	GUEST_DOCKERFILE="$SRC/examples/x86_64/image/Dockerfile"
	if [[ -f "$GUEST_DOCKERFILE" ]]; then
		sed -i '/RUN mke2fs -d \/rootfs rootfs.bin/i\    COPY guest-fs-agent.c \/work\/guest-fs-agent.c\n    RUN mkdir -p /rootfs/usr/sbin && gcc -static -O2 -o /rootfs/usr/sbin/eos-fs-agent /work/guest-fs-agent.c\n' "$GUEST_DOCKERFILE"
	fi
	# Patch rcS to auto-start the agent on ttyS0 (BusyBox init).
	RC_S="$SRC/examples/x86_64/image/rcS"
	if [[ -f "$RC_S" ]]; then
		sed -i '/eos-fs-agent/d' "$RC_S"
		cat >> "$RC_S" <<'EOF'

# Start eos-forge guest filesystem agent on ttyS0 (serial console).
cd /tmp
stty -F /dev/ttyS0 raw -echo 2>/dev/null || true
/usr/sbin/eos-fs-agent < /dev/ttyS0 > /dev/ttyS0 2>/tmp/eos-fs-agent.log &
EOF
	fi
	docker build --output=type=local,dest="$GUEST_TMP" "$SRC/examples/x86_64/image"
	cp "$GUEST_TMP/bzImage" "$GUEST/bzImage"
	cp "$GUEST_TMP/rootfs.bin" "$GUEST/rootfs.bin"
	printf '%s\n' "$GUEST_REVISION" > "$GUEST_STAMP"
fi

fetch_pc_bios

echo
echo "QEMU WASM staging complete:"
ls -lh "$VENDOR"/qemu-system-x86_64.* "$VENDOR"/pc-bios/bios-256k.bin "$VENDOR"/pc-bios/vgabios-stdvga.bin "$GUEST"/* 2>/dev/null || true
