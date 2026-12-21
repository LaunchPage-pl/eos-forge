# Forge Inspector native probe ABI v1

The QEMU WASM keyboard probe is optional and compiled in only when
`scripts/fetch-qemu-assets.sh` runs with `QEMU_WASM_INSPECTOR=1`. Stock QEMU
artifacts do not contain `_forgen_inspector_info`; Forge reports the `qemu`
layer as `unavailable` (`QEMU_PROBE_UNAVAILABLE` / `EXPORT_MISSING`) and the
keyboard module as `unsupported`. It never invents `pass` or `fail` evidence.

Sources live in `scripts/qemu-inspector/` and are copied into the pinned QEMU
source tree by the build script. `docs/LICENSES.md` and `THIRD-PARTY.md` cover
QEMU; the probe itself is part of the Forge SDK sources.

**Status:** the metadata/provenance of the stock and probe-enabled artifacts is
consistent, and the Node test suites pass (63/63 reported). A full browser
keyboard end-to-end trace is **not yet verified**; a probe-enabled build only
makes the chain observable, it does not by itself prove delivery to the guest.

## Producer / consumer

- **Producer:** QEMU's proxied pthread (`-sPROXY_TO_PTHREAD=1`). It writes only
  numbers into static WASM linear memory. It never calls JavaScript, allocates,
  logs, or blocks on the ring.
- **Consumer:** the browser main thread through
  `QemuMachine.inspectorNative()` in `js/qemu-wasm-module.js`. The header
  pointer from `_forgen_inspector_info()` is resolved once after module load;
  polling only reads `HEAPU32` (with `Atomics.load` when the memory buffer is a
  `SharedArrayBuffer`) and copies records to JS.
- There is one ring per WASM module. The Core native hub shares one consumer
  (`head`/`tail`) per VM across sessions so two sessions cannot steal each
  other's records.
- No WASM export is called from `requestAnimationFrame`, a DOM event listener,
  or QEMU's pthread. `setEnabled(false/true)` is called from the main thread
  only; QEMU only atomically loads the `enabled` word.

## Header (`ForgeInspectorHeader`, 64 bytes, 16 x uint32)

`_forgen_inspector_info()` returns a pointer to this structure in WASM memory
(little-endian). All offsets are in 32-bit words from the header pointer.

| Word | Offset | Field | Value / meaning |
| --- | --- | --- | --- |
| 0 | 0 | `magic` | `0x504E4946` (memory bytes `FINP`) |
| 1 | 4 | `abiVersion` | `1` |
| 2 | 8 | `headerSize` | `64` |
| 3 | 12 | `flags` | bit 0 = native SDL/input/PS2 probe, bit 1 = Emscripten JS key hook compiled in |
| 4 | 16 | `capacity` | ring slots, `1024` (power of two) |
| 5 | 20 | `recordSize` | `64` bytes |
| 6 | 24 | `recordsPtr` | WASM address of record 0 (4-byte aligned) |
| 7 | 28 | `head` | monotonic producer index; written with release semantics |
| 8 | 32 | `tail` | monotonic consumer index; written by JS on the main thread |
| 9 | 36 | `dropped` | number of records discarded because the ring was full |
| 10 | 40 | `enabled` | `0` / `1`; atomically set by JS after attach, cleared on detach |
| 11..15 | 44..60 | `reserved` | zero in ABI v1 |

Validation performed once by the JS wrapper before exposing the probe:

1. export `_forgen_inspector_info` is a function and returns a non-zero,
   4-byte-aligned pointer inside the current heap with at least 64 bytes;
2. `magic === 0x504E4946`, `abiVersion === 1`, `headerSize >= 64`,
   `recordSize === 64`;
3. `capacity` is a power of two in `1..1048576`;
4. `recordsPtr` is non-zero, 4-byte aligned, and `recordsPtr + capacity *
   recordSize` fits in the current heap.

Any failure yields `available: false` with a reason such as `EXPORT_MISSING`,
`MAGIC_MISMATCH`, `ABI_VERSION_MISMATCH`, or `RING_OUT_OF_BOUNDS`; the data is
never parsed as records.

## Record (`ForgeInspectorRecord`, 64 bytes, 16 x uint32)

Each slot starts at `recordsPtr + (index & (capacity - 1)) * recordSize`.

| Word | Offset | Field | Meaning |
| --- | --- | --- | --- |
| 0 | 0 | `type` | `1` = QEMU SDL input, `2` = PS/2 enqueue, `3` = PS/2 IRQ raise |
| 1 | 4 | `a` | type 1: QKeyCode enum index; type 2/3: translated scancode low 8 bits |
| 2 | 8 | `b` | type 1: `mapped` (0/1); type 2/3: PS/2 queue length after enqueue |
| 3 | 12 | `c` | type 1: `down` (0/1); type 2/3: `coalesced` (queue was non-empty before the byte) |
| 4 | 16 | `d` | type 1: `accepted` (0/1); type 2/3: `0` |
| 5..7 | 20..28 | `reserved0` | zero |
| 8 | 32 | `timeLo` | low 32 bits of the C monotonic clock timestamp in milliseconds |
| 9 | 36 | `timeHi` | high 32 bits of the same timestamp |
| 10..15 | 40..60 | `reserved1` | zero |

Record types and stages as emitted by the keyboard module:

- **type 1 `keyboard.qemu.input`** — `ui/sdl2-input.c::sdl2_process_key`. The
  QKeyCode index order matches `FORGE_KEYBOARD_QKEYCODES` in
  `js/inspector-keyboard.js` (verified against `qapi/ui.json`). An unmapped SDL
  scancode is recorded with index `0` (`unmapped`), `mapped = 0`.
- **type 2 `keyboard.qemu.ps2` stage `enqueue`** — `hw/input/ps2.c` keyboard
  queue path (`ps2_put_keycode` → `ps2_queue`). `queueLength` and `coalesced`
  describe the PS/2 queue state; they are informational and do not change the
  finding verdict.
- **type 3 `keyboard.qemu.ps2` stage `irq-raise`** — written immediately after
  type 2 when the queue length grew, i.e. when `ps2_queue` raised the keyboard
  IRQ1 line.

`timeLo`/`timeHi` come from `clock_gettime(CLOCK_MONOTONIC)` inside QEMU. They
are exposed as `sourceTs` with `sourceClock: 'qemu.clock'` and are intentionally
never compared with `performance.now()`. Cross-layer correlation in the
keyboard module uses the main-thread arrival time and the key identity
(QKeyCode) and is always marked `evidence.kind = 'correlated'`.

## Ring protocol

- Producer: with `enabled != 0`, load `tail` (acquire), load `head` (relaxed),
  if `head - tail >= capacity` increment `dropped` (relaxed) and return; else
  fill the slot then store `head + 1` (release).
- Consumer (main thread): load `head` (acquire), load `tail`, copy slots
  `tail..head-1`, then store `tail = head` (release). If `dropped` changed
  since the previous poll, the Core marks affected traces invalid with
  `BUFFER_OVERFLOW` and never turns overflowed traces into `pass`/`fail`.
- Attach primes the ring on the main thread: disable, drain stale records and
  record the initial dropped count, then re-enable. Detach clears `enabled` and
  stops the 100 ms polling interval.

## Building with the probe

```bash
QEMU_WASM_INSPECTOR=1 FORCE=1 bash scripts/fetch-qemu-assets.sh
```

Requirements:

- `QEMU_WASM_SDL=1` (the default); `QEMU_WASM_INSPECTOR=1` rejects a headless
  build because there is no SDL input path to observe.
- Docker with the QEMU WASM build image; the script clones pinned
  `ktock/qemu-wasm@0ef7b4e2814b231705d8371dd7997f5b72e70baf`, applies the
  existing SDL2/Emscripten patches, copies `scripts/qemu-inspector/*` into the
  source tree, patches `ui/meson.build`, `ui/sdl2-input.c`, `hw/input/ps2.c`,
  and the Emscripten `library_html5.js` key callback registration, and compiles
  with `-DFORGE_INSPECTOR=1 -DFORGE_INSPECTOR_EMSCRIPTEN_HOOK=1`.
- After copying `qemu-system-x86_64.wasm/.js/.worker.js`, the script writes
  `vendor/qemu_wasm/inspector-provenance.json` with the QEMU commit, defines,
  byte sizes and SHA-256 hashes. `scripts/build-dist.sh` copies it to
  `dist/machine/inspector-provenance.json`.

### Emscripten hook semantics

`forgenInspectorOnKey(domEvent, eventType, target)` is called from the real
Emscripten keyboard callback on the browser main thread, before the event is
forwarded to the QEMU pthread. For QEMU's `-display sdl` this is SDL2's
`SDL.receiveEvent` in `library_sdl.js`, which listens on `document` by default;
the hook is also added to the HTML5 library's `keyEventHandlerFunc`. It reports
the actual callback invocation (`keyboard.emscripten.callback`, with
`listenerTarget: 'document'` for SDL2), not just listener registration.
`forgenInspectorHookReady({ eventType, target, useCapture })` is called when
the SDL2 keyboard listener is registered; the JS side treats the Emscripten
probe as present only after that registration is observed. Both are optional
`Module` callbacks; without them the patch is a no-op and input delivery is
unchanged. The hook only calls JS from JS; the QEMU pthread path never calls
into JS.

### Verifying a build

1. `sha256sum vendor/qemu_wasm/qemu-system-x86_64.wasm` matches
   `inspector-provenance.json`.
2. `grep -c '_forgen_inspector_info' vendor/qemu_wasm/qemu-system-x86_64.js`
   is non-zero (and for `QEMU_WASM_INSPECTOR=1`, `forgenInspectorOnKey` /
   `forgenInspectorHookReady` appear in the generated QEMU JS).
3. Attaching `Forge.diagnostics.attach(vm)` reports the `keyboard` module with
   coverage `dom`, `emscripten`, `qemu` observed on a capable browser, or
   `unsupported` with a reason code when the artifact lacks the export.
4. On a stock artifact (no rebuild) the module stays `unsupported` with
   `QEMU_PROBE_UNAVAILABLE`; a completed trace is `KEY_INSTRUMENTATION_INCOMPLETE`
   (`QEMU_PROBE_UNAVAILABLE`), never `pass`/`fail`.
5. A real `PASS` additionally needs a focused page/canvas and a trusted browser
   key event producing `KEY_PATH_OBSERVED` in a browser trace. This end-to-end
   step has not been closed in this repository; do not infer it from steps 1–4.
