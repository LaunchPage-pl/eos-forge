module rcsm;

// Reverse-CSM service tables. The signatures mirror UEFI Boot/Runtime Services
// with one addition: the shim context is passed explicitly instead of being
// implicit global state. This keeps the library side-effect free and testable;
// the JS adapter can still publish the tables as WASM function indices.
alias RcsmAllocate = fn EfiStatus(RcsmContext* ctx, EfiMemoryType type, usz size, void** out);
alias RcsmFree = fn EfiStatus(RcsmContext* ctx, void* buffer);
alias RcsmGetMemoryMap = fn EfiStatus(RcsmContext* ctx, EfiMemoryMap* out);
alias RcsmLocate = fn EfiStatus(RcsmContext* ctx, EfiGuid guid, void** out);
alias RcsmLoadImage = fn EfiStatus(RcsmContext* ctx, char* source, usz size, void** out);
alias RcsmStartImage = fn EfiStatus(RcsmContext* ctx, void* image);
alias RcsmExit = fn EfiStatus(RcsmContext* ctx, ulong map_key);
alias RcsmFsRead = fn EfiStatus(char* path, char* buffer, usz* size);

struct RcsmBootServices
{
    RcsmAllocate allocate_pool;
    RcsmFree free_pool;
    RcsmGetMemoryMap get_memory_map;
    RcsmLocate locate_protocol;
    RcsmLoadImage load_image;
    RcsmStartImage start_image;
    RcsmExit exit_boot_services;
}

alias RcsmGetVariable = fn EfiStatus(RcsmContext* ctx, String name, EfiGuid vendor, char* data, usz* size);
alias RcsmSetVariable = fn EfiStatus(RcsmContext* ctx, String name, EfiGuid vendor, usz size, char* data);
alias RcsmGetTime = fn EfiStatus(RcsmContext* ctx, void* time);
alias RcsmResetSystem = fn EfiStatus(RcsmContext* ctx, int reset_type);

struct RcsmRuntimeServices
{
    RcsmGetVariable get_variable;
    RcsmSetVariable set_variable;
    RcsmGetTime get_time;
    RcsmResetSystem reset_system;
}

const int RCSM_ARENA_SIZE = 4096;
const int RCSM_ERROR_LEN = 64;
// Same signature/revision as the EFI 2.x table published by guest/shim.asm.
const ulong RCSM_SYSTEM_TABLE_SIGNATURE = 0x5453595320494249; // "IBI SYST"
const uint RCSM_TABLE_REVISION = 0x00020000;

struct RcsmArena
{
    char[RCSM_ARENA_SIZE] storage;
    usz used;
}

struct RcsmSimpleFs
{
    ulong revision;
    RcsmFsRead read_file;
}

// Local model of EFI_SYSTEM_TABLE. It deliberately does not mirror the full
// guest-visible table layout: the runnable shim publishes that in 64-bit long
// mode (guest/shim.asm), while this C3 struct is the contract used by tests.
struct RcsmSystemTable
{
    ulong signature;
    uint revision;
    char[16] firmware_vendor;
    RcsmBootServices* boot;
    RcsmRuntimeServices* runtime;
    EfiProtocolDb* protocols;
    bool boot_services_exited;
}

struct RcsmContext
{
    RcsmCapabilities caps;
    RcsmArena arena;
    EfiMemoryMap memory_map;
    EfiProtocolDb protocols;
    RcsmSimpleFs fs;
    RcsmBootServices boot;
    RcsmRuntimeServices runtime;
    RcsmSystemTable table;
    char[RCSM_ERROR_LEN] last_error;
}

fn void rcsm_set_error(RcsmContext* ctx, String message) @private
{
    if (ctx == null) return;
    usz n = message.len;
    if (n >= (usz)RCSM_ERROR_LEN) n = (usz)RCSM_ERROR_LEN - 1;
    for (usz i = 0; i < n; i++) ctx.last_error[i] = message[i];
    ctx.last_error[n] = 0;
}

fn EfiStatus rcsm_fs_read_unsupported(char* path, char* buffer, usz* size)
{
    return EFI_UNSUPPORTED;
}

fn void rcsm_init(RcsmContext* ctx, RcsmBackendKind backend)
{
    if (ctx == null) return;
    *ctx = {};
    rcsm_probe(&ctx.caps, backend);

    // A plausible legacy PC memory map. These are model descriptors used by
    // GetMemoryMap(), not an attempt to reprogram the guest's chipset.
    rcsm_memory_add(&ctx.memory_map, EfiMemoryType.CONVENTIONAL_MEMORY, 0x0, 0xa0);
    rcsm_memory_add(&ctx.memory_map, EfiMemoryType.RESERVED_MEMORY, 0xa0000, 0x60);
    rcsm_memory_add(&ctx.memory_map, EfiMemoryType.BOOT_SERVICES_DATA, 0x100000, 0x100);
    rcsm_memory_add(&ctx.memory_map, EfiMemoryType.LOADER_DATA, 0x200000, 0x100);

    ctx.fs.revision = 0x00010000;
    ctx.fs.read_file = &rcsm_fs_read_unsupported;
    rcsm_protocol_install(&ctx.protocols, EFI_SIMPLE_FILE_SYSTEM_PROTOCOL_GUID, &ctx.fs);

    ctx.boot.allocate_pool = &rcsm_allocate_pool;
    ctx.boot.free_pool = &rcsm_free_pool;
    ctx.boot.get_memory_map = &rcsm_get_memory_map;
    ctx.boot.locate_protocol = &rcsm_locate_protocol;
    ctx.boot.load_image = &rcsm_load_image;
    ctx.boot.start_image = &rcsm_start_image;
    ctx.boot.exit_boot_services = &rcsm_exit_boot_services;

    ctx.runtime.get_variable = &rcsm_get_variable;
    ctx.runtime.set_variable = &rcsm_set_variable;
    ctx.runtime.get_time = &rcsm_get_time;
    ctx.runtime.reset_system = &rcsm_reset_system;

    ctx.table.signature = RCSM_SYSTEM_TABLE_SIGNATURE;
    ctx.table.revision = RCSM_TABLE_REVISION;
    ctx.table.boot = &ctx.boot;
    ctx.table.runtime = &ctx.runtime;
    ctx.table.protocols = &ctx.protocols;
}

fn EfiStatus rcsm_allocate_pool(RcsmContext* ctx, EfiMemoryType type, usz size, void** out)
{
    if (ctx == null || out == null || size == 0) return EFI_INVALID_PARAMETER;
    *out = null;
    if (ctx.table.boot_services_exited) return EFI_UNSUPPORTED;
    if (type != EfiMemoryType.LOADER_DATA && type != EfiMemoryType.BOOT_SERVICES_DATA)
    {
        rcsm_set_error(ctx, "reverse CSM only models loader and boot-services pools");
        return EFI_UNSUPPORTED;
    }

    usz aligned = (size + 7) & ~(usz)7;
    if (aligned > (usz)RCSM_ARENA_SIZE - ctx.arena.used) return EFI_OUT_OF_RESOURCES;
    void* block = &ctx.arena.storage[ctx.arena.used];
    ctx.arena.used += aligned;
    *out = block;
    return EFI_SUCCESS;
}

fn EfiStatus rcsm_free_pool(RcsmContext* ctx, void* buffer)
{
    if (ctx == null || buffer == null) return EFI_INVALID_PARAMETER;
    rcsm_set_error(ctx, "reverse CSM arena cannot reclaim individual allocations");
    return EFI_UNSUPPORTED;
}

fn EfiStatus rcsm_get_memory_map(RcsmContext* ctx, EfiMemoryMap* out)
{
    if (ctx == null || out == null) return EFI_INVALID_PARAMETER;
    if (ctx.table.boot_services_exited) return EFI_UNSUPPORTED;
    *out = ctx.memory_map;
    return EFI_SUCCESS;
}

fn EfiStatus rcsm_locate_protocol(RcsmContext* ctx, EfiGuid guid, void** out)
{
    if (ctx == null || out == null) return EFI_INVALID_PARAMETER;
    *out = null;
    if (ctx.table.boot_services_exited) return EFI_UNSUPPORTED;
    void* protocol = rcsm_protocol_locate(&ctx.protocols, guid);
    if (protocol == null) return EFI_NOT_FOUND;
    *out = protocol;
    return EFI_SUCCESS;
}

fn EfiStatus rcsm_load_image(RcsmContext* ctx, char* source, usz size, void** out)
{
    if (ctx == null || out == null || source == null || size == 0) return EFI_INVALID_PARAMETER;
    *out = null;
    rcsm_set_error(ctx, "loading an EFI image needs real PEI/DXE firmware, not a BIOS shim");
    return EFI_UNSUPPORTED;
}

fn EfiStatus rcsm_start_image(RcsmContext* ctx, void* image)
{
    if (ctx == null || image == null) return EFI_INVALID_PARAMETER;
    rcsm_set_error(ctx, "starting an EFI image needs a long-mode firmware environment");
    return EFI_UNSUPPORTED;
}

fn EfiStatus rcsm_exit_boot_services(RcsmContext* ctx, ulong map_key)
{
    if (ctx == null) return EFI_INVALID_PARAMETER;
    if (ctx.table.boot_services_exited) return EFI_UNSUPPORTED;
    if (map_key != rcsm_memory_key(&ctx.memory_map))
    {
        rcsm_set_error(ctx, "stale memory map key");
        return EFI_INVALID_PARAMETER;
    }
    ctx.table.boot_services_exited = true;
    return EFI_SUCCESS;
}

fn EfiStatus rcsm_get_variable(RcsmContext* ctx, String name, EfiGuid vendor, char* data, usz* size)
{
    rcsm_set_error(ctx, "UEFI variables require NVRAM/Secure Boot, unavailable on v86_64");
    return EFI_UNSUPPORTED;
}

fn EfiStatus rcsm_set_variable(RcsmContext* ctx, String name, EfiGuid vendor, usz size, char* data)
{
    rcsm_set_error(ctx, "UEFI variables require NVRAM/Secure Boot, unavailable on v86_64");
    return EFI_UNSUPPORTED;
}

fn EfiStatus rcsm_get_time(RcsmContext* ctx, void* time)
{
    rcsm_set_error(ctx, "UEFI time services require runtime firmware");
    return EFI_UNSUPPORTED;
}

fn EfiStatus rcsm_reset_system(RcsmContext* ctx, int reset_type)
{
    rcsm_set_error(ctx, "UEFI reset system requires runtime firmware");
    return EFI_UNSUPPORTED;
}
