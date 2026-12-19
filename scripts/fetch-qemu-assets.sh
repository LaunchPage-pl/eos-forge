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
VENDOR="$ROOT/vendor/qemu_wasm"
GUEST="$VENDOR/guest"

mkdir -p "$VENDOR" "$GUEST"

echo "== QEMU WASM artifact staging =="
echo "Repo:    $QEMU_WASM_REPO"
echo "Commit:  $QEMU_WASM_COMMIT"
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
if [[ ! -f "$GUEST/bzImage" || ! -f "$GUEST/rootfs.bin" ]]; then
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
cleanup() {
	docker rm -f build-qemu-wasm >/dev/null 2>&1 || true
	# Docker/meson may create root-owned files in the mounted source tree; clean via container.
	if [[ -d "$SRC" ]] && command -v docker >/dev/null 2>&1; then
		docker run --rm -v "$SRC":/qemu alpine sh -c 'rm -rf /qemu/* /qemu/.[!.]* /qemu/..?* 2>/dev/null || true' >/dev/null 2>&1 \
			|| docker run --rm -v "$SRC":/qemu eos-forge-qemu-wasm-build sh -c 'rm -rf /qemu/* /qemu/.[!.]* /qemu/..?* 2>/dev/null || true' >/dev/null 2>&1 \
			|| true
	fi
	chmod -R u+rwX "$TMP" >/dev/null 2>&1 || true
	rm -rf "$TMP" >/dev/null 2>&1 || true
}
trap cleanup EXIT

echo "Cloning $QEMU_WASM_REPO@$QEMU_WASM_COMMIT ..."
# `--branch` only accepts refs; pinned SHAs need an explicit fetch.
git clone --quiet --depth 1 "$QEMU_WASM_REPO" "$SRC"
if [[ "$QEMU_WASM_COMMIT" != "master" && "$QEMU_WASM_COMMIT" != "main" ]]; then
	git -C "$SRC" fetch --quiet --depth 1 origin "$QEMU_WASM_COMMIT"
	git -C "$SRC" checkout --quiet --detach FETCH_HEAD
fi

if [[ "$NEED_QEMU_BUILD" == "1" ]]; then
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
	echo "Building Docker image (qemu-wasm deps) ..."
	docker build -t eos-forge-qemu-wasm-build - < "$SRC/Dockerfile"

	echo "Starting build container ..."
	docker rm -f build-qemu-wasm >/dev/null 2>&1 || true
	# Mount as rw: meson may need to initialize subprojects (e.g. dtc) in the source tree.
	docker run --rm -d --name build-qemu-wasm -v "$SRC":/qemu eos-forge-qemu-wasm-build >/dev/null

	if [[ "$QEMU_WASM_SDL" == "1" ]]; then
		# SDL2's Emscripten video driver hardcodes the target "#canvas". This
		# Emscripten build has offscreen-canvas support disabled, so the HTML5
		# library would resolve that with document.querySelector("#canvas") and
		# fail for any SDK canvas with a different id (giving SDL a 0x0 window).
		# Teach the library to resolve "#canvas" to Module.canvas, which Forge
		# sets to the canvas passed to vm.display.mount().
		echo "Patching Emscripten HTML5 library to honour Module.canvas ..."
		docker exec build-qemu-wasm python3 - <<'PY'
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

	echo "Configuring + building qemu-system-x86_64 (this takes a while) ..."
	EXTRA_CFLAGS="-O3 -g -Wno-error=unused-command-line-argument -matomics -mbulk-memory -DNDEBUG -DG_DISABLE_ASSERT -D_GNU_SOURCE -sASYNCIFY=1 -pthread -sPROXY_TO_PTHREAD=1 -sFORCE_FILESYSTEM -sALLOW_TABLE_GROWTH -sTOTAL_MEMORY=2300MB -sWASM_BIGINT -sMALLOC=mimalloc --js-library=/build/node_modules/xterm-pty/emscripten-pty.js -sEXPORT_ES6=1 -sASYNCIFY_IMPORTS=ffi_call_js"
	# Keep flags identical to upstream's x86_64 example. Extra flags such as
	# --with-coroutine=fiber change timer/coroutine behaviour and prevent the
	# guest kernel from completing PIT/TSC calibration.
	SDL_OPTION=()
	if [[ "$QEMU_WASM_SDL" == "1" ]]; then
		SDL_OPTION=(--enable-sdl)
	fi
	# sdl2-config lives in Emscripten's sysroot/bin; QEMU's configure uses it
	# to discover the SDL2 port (which provides the canvas framebuffer).
	docker exec \
		-e PATH="/emsdk/upstream/emscripten/cache/sysroot/bin:/emsdk:/emsdk/upstream/emscripten:/emsdk/node/16.20.0_64bit/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin" \
		build-qemu-wasm emconfigure /qemu/configure --static --target-list=x86_64-softmmu --cpu=wasm32 --cross-prefix= \
		--without-default-features --enable-system "${SDL_OPTION[@]}" \
		--extra-cflags="$EXTRA_CFLAGS" --extra-cxxflags="$EXTRA_CFLAGS" \
		--extra-ldflags="-sEXPORTED_RUNTIME_METHODS=getTempRet0,setTempRet0,addFunction,removeFunction,TTY,FS"

	docker exec build-qemu-wasm emmake make -j"$JOBS" qemu-system-x86_64

	echo "Copying artifacts ..."
	# Emscripten output names can vary by version/options; copy what exists.
	docker cp build-qemu-wasm:/build/qemu-system-x86_64.wasm "$VENDOR/qemu-system-x86_64.wasm"
	docker cp build-qemu-wasm:/build/qemu-system-x86_64 "$VENDOR/qemu-system-x86_64.js" 2>/dev/null || \
		docker cp build-qemu-wasm:/build/qemu-system-x86_64.js "$VENDOR/qemu-system-x86_64.js"
	docker cp build-qemu-wasm:/build/qemu-system-x86_64.worker.js "$VENDOR/qemu-system-x86_64.worker.js" 2>/dev/null || true
else
	echo "QEMU artifacts already present; skipping emulator build."
fi

if [[ "$NEED_GUEST" == "1" ]]; then
	echo "== guest fixtures =="
	echo "Building small BusyBox Linux image (bzImage + rootfs.bin) ..."
	GUEST_TMP="$TMP/guest"
	mkdir -p "$GUEST_TMP"
	docker build --output=type=local,dest="$GUEST_TMP" "$SRC/examples/x86_64/image"
	cp "$GUEST_TMP/bzImage" "$GUEST/bzImage"
	cp "$GUEST_TMP/rootfs.bin" "$GUEST/rootfs.bin"
fi

fetch_pc_bios

echo
echo "QEMU WASM staging complete:"
ls -lh "$VENDOR"/qemu-system-x86_64.* "$VENDOR"/pc-bios/bios-256k.bin "$VENDOR"/pc-bios/vgabios-stdvga.bin "$GUEST"/* 2>/dev/null || true
