/*
 * Forge Inspector native probe ABI (QEMU WASM build, ABI v1).
 *
 * Compiled into QEMU only when the build is configured with
 * QEMU_WASM_INSPECTOR=1. QEMU's proxied pthread is the single producer; the
 * browser main thread is the only consumer. The producer never calls into JS.
 *
 * This header is also included by the small instrumentation hooks in
 * ui/sdl2-input.c and hw/input/ps2.c. Without -DFORGE_INSPECTOR the macros
 * below compile to nothing, so a stock QEMU build is unaffected.
 */
#ifndef UI_FORGE_INSPECTOR_H
#define UI_FORGE_INSPECTOR_H

#include <stdint.h>

#define FORGE_INSPECTOR_MAGIC        0x504E4946u /* "FINP" in little-endian memory */
#define FORGE_INSPECTOR_ABI_VERSION  1u
#define FORGE_INSPECTOR_HEADER_SIZE  64u
#define FORGE_INSPECTOR_RECORD_SIZE  64u
#define FORGE_INSPECTOR_CAPACITY     1024u
#define FORGE_INSPECTOR_FLAG_NATIVE  0x1u
#define FORGE_INSPECTOR_FLAG_JS_HOOK 0x2u

/* Record types, mirrored in js/inspector-keyboard.js. */
#define FORGE_INSPECTOR_REC_INPUT    1u
#define FORGE_INSPECTOR_REC_PS2_QUEUE 2u
#define FORGE_INSPECTOR_REC_PS2_IRQ  3u

/*
 * Header layout, 16 x uint32 = 64 bytes. Offsets are part of ABI v1 and are
 * documented in docs/native-probe-abi.md.
 */
typedef struct ForgeInspectorHeader {
    uint32_t magic;
    uint32_t abiVersion;
    uint32_t headerSize;
    uint32_t flags;
    uint32_t capacity;
    uint32_t recordSize;
    uint32_t recordsPtr;
    uint32_t head;
    uint32_t tail;
    uint32_t dropped;
    uint32_t enabled;
    uint32_t reserved[5];
} ForgeInspectorHeader;

/*
 * Record layout, 16 x uint32 = 64 bytes.
 *
 * type 1 (QEMU SDL input): a=qcode, b=mapped, c=down, d=accepted
 * type 2 (PS/2 enqueue):   a=scancode, b=queueLength, c=coalesced, d=0
 * type 3 (PS/2 IRQ raise): a=scancode, b=queueLength, c=coalesced, d=0
 *
 * timeLo/timeHi are a 64-bit millisecond timestamp from the C monotonic clock
 * (QEMU thread clock). JS must never compare it with performance.now().
 */
typedef struct ForgeInspectorRecord {
    uint32_t type;
    uint32_t a;
    uint32_t b;
    uint32_t c;
    uint32_t d;
    uint32_t reserved0[3];
    uint32_t timeLo;
    uint32_t timeHi;
    uint32_t reserved1[6];
} ForgeInspectorRecord;

#ifdef FORGE_INSPECTOR
void forgen_inspector_record_input(uint32_t qcode, uint32_t mapped,
                                   uint32_t down, uint32_t accepted);
void forgen_inspector_record_ps2_enqueue(uint32_t scancode, uint32_t queueLength,
                                         uint32_t coalesced);
void forgen_inspector_record_ps2_irq(uint32_t scancode, uint32_t queueLength,
                                     uint32_t coalesced);
#else
#define forgen_inspector_record_input(qcode, mapped, down, accepted) \
    do { (void)(qcode); (void)(mapped); (void)(down); (void)(accepted); } while (0)
#define forgen_inspector_record_ps2_enqueue(scancode, queueLength, coalesced) \
    do { (void)(scancode); (void)(queueLength); (void)(coalesced); } while (0)
#define forgen_inspector_record_ps2_irq(scancode, queueLength, coalesced) \
    do { (void)(scancode); (void)(queueLength); (void)(coalesced); } while (0)
#endif

#endif /* UI_FORGE_INSPECTOR_H */
