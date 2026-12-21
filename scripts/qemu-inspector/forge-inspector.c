/*
 * Forge Inspector native probe implementation (QEMU WASM, ABI v1).
 *
 * See scripts/qemu-inspector/forge-inspector.h for the data contract. The
 * probe is deliberately tiny and allocation-free: a static header and a
 * static SPSC ring in WASM linear memory. QEMU's proxied pthread only writes
 * numbers; the main thread polls the same memory and copies records to JS.
 */
#include "qemu/osdep.h"

#ifdef __EMSCRIPTEN__
#include <emscripten.h>
#endif

#include <time.h>

#include "ui/forge-inspector.h"

_Static_assert(sizeof(ForgeInspectorHeader) == FORGE_INSPECTOR_HEADER_SIZE,
               "ForgeInspectorHeader must stay 64 bytes");
_Static_assert(sizeof(ForgeInspectorRecord) == FORGE_INSPECTOR_RECORD_SIZE,
               "ForgeInspectorRecord must stay 64 bytes");
_Static_assert((FORGE_INSPECTOR_CAPACITY & (FORGE_INSPECTOR_CAPACITY - 1)) == 0,
               "Forge Inspector ring capacity must be a power of two");

static ForgeInspectorHeader forge_inspector_header;
static ForgeInspectorRecord forge_inspector_records[FORGE_INSPECTOR_CAPACITY];

static void forge_inspector_init(void)
{
    ForgeInspectorHeader *h = &forge_inspector_header;

    if (__atomic_load_n(&h->magic, __ATOMIC_ACQUIRE) == FORGE_INSPECTOR_MAGIC) {
        return;
    }
    h->abiVersion = FORGE_INSPECTOR_ABI_VERSION;
    h->headerSize = FORGE_INSPECTOR_HEADER_SIZE;
#ifdef FORGE_INSPECTOR_EMSCRIPTEN_HOOK
    h->flags = FORGE_INSPECTOR_FLAG_NATIVE | FORGE_INSPECTOR_FLAG_JS_HOOK;
#else
    h->flags = FORGE_INSPECTOR_FLAG_NATIVE;
#endif
    h->capacity = FORGE_INSPECTOR_CAPACITY;
    h->recordSize = FORGE_INSPECTOR_RECORD_SIZE;
    h->recordsPtr = (uint32_t)(uintptr_t)&forge_inspector_records[0];
    __atomic_store_n(&h->head, 0, __ATOMIC_RELAXED);
    __atomic_store_n(&h->tail, 0, __ATOMIC_RELAXED);
    __atomic_store_n(&h->dropped, 0, __ATOMIC_RELAXED);
    __atomic_store_n(&h->enabled, 0, __ATOMIC_RELAXED);
    for (size_t i = 0; i < ARRAY_SIZE(h->reserved); i++) {
        h->reserved[i] = 0;
    }
    for (size_t i = 0; i < ARRAY_SIZE(forge_inspector_records); i++) {
        memset(&forge_inspector_records[i], 0, sizeof(forge_inspector_records[i]));
    }
    __atomic_store_n(&h->magic, FORGE_INSPECTOR_MAGIC, __ATOMIC_RELEASE);
}

__attribute__((constructor))
static void forge_inspector_ctor(void)
{
    forge_inspector_init();
}

static uint64_t forge_inspector_now_ms(void)
{
    struct timespec ts;

    if (clock_gettime(CLOCK_MONOTONIC, &ts) != 0) {
        return 0;
    }
    return (uint64_t)ts.tv_sec * 1000ULL + (uint64_t)ts.tv_nsec / 1000000ULL;
}

static void forge_inspector_write(uint32_t type, uint32_t a, uint32_t b,
                                  uint32_t c, uint32_t d)
{
    ForgeInspectorHeader *h = &forge_inspector_header;
    ForgeInspectorRecord *r;
    uint32_t head;
    uint32_t tail;

    if (__atomic_load_n(&h->magic, __ATOMIC_ACQUIRE) != FORGE_INSPECTOR_MAGIC) {
        return;
    }
    if (!__atomic_load_n(&h->enabled, __ATOMIC_RELAXED)) {
        return;
    }
    tail = __atomic_load_n(&h->tail, __ATOMIC_ACQUIRE);
    head = __atomic_load_n(&h->head, __ATOMIC_RELAXED);
    if ((uint32_t)(head - tail) >= FORGE_INSPECTOR_CAPACITY) {
        /* Never block QEMU's pthread. Count the loss for the JS consumer. */
        __atomic_fetch_add(&h->dropped, 1, __ATOMIC_RELAXED);
        return;
    }
    r = &forge_inspector_records[head & (FORGE_INSPECTOR_CAPACITY - 1)];
    r->type = type;
    r->a = a;
    r->b = b;
    r->c = c;
    r->d = d;
    r->reserved0[0] = 0;
    r->reserved0[1] = 0;
    r->reserved0[2] = 0;
    r->timeLo = 0;
    r->timeHi = 0;
    r->reserved1[0] = 0;
    r->reserved1[1] = 0;
    r->reserved1[2] = 0;
    r->reserved1[3] = 0;
    r->reserved1[4] = 0;
    r->reserved1[5] = 0;
    {
        uint64_t now = forge_inspector_now_ms();
        r->timeLo = (uint32_t)(now & 0xffffffffu);
        r->timeHi = (uint32_t)(now >> 32);
    }
    __atomic_store_n(&h->head, head + 1, __ATOMIC_RELEASE);
}

void forgen_inspector_record_input(uint32_t qcode, uint32_t mapped,
                                   uint32_t down, uint32_t accepted)
{
    forge_inspector_write(FORGE_INSPECTOR_REC_INPUT, qcode,
                          mapped ? 1u : 0u, down ? 1u : 0u,
                          accepted ? 1u : 0u);
}

void forgen_inspector_record_ps2_enqueue(uint32_t scancode, uint32_t queueLength,
                                         uint32_t coalesced)
{
    forge_inspector_write(FORGE_INSPECTOR_REC_PS2_QUEUE, scancode & 0xffu,
                          queueLength, coalesced ? 1u : 0u, 0);
}

void forgen_inspector_record_ps2_irq(uint32_t scancode, uint32_t queueLength,
                                     uint32_t coalesced)
{
    forge_inspector_write(FORGE_INSPECTOR_REC_PS2_IRQ, scancode & 0xffu,
                          queueLength, coalesced ? 1u : 0u, 0);
}

/*
 * Main-thread export used by js/qemu-wasm-module.js. Calling it only returns
 * the static header address; it does not allocate and is safe after the WASM
 * module is ready. The JS side resolves it once and then reads HEAPU32 only.
 */
#ifdef __EMSCRIPTEN__
EMSCRIPTEN_KEEPALIVE
#endif
uintptr_t forgen_inspector_info(void)
{
    forge_inspector_init();
    return (uintptr_t)&forge_inspector_header;
}
