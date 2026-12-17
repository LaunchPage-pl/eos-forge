module rcsm;

const int RCSM_MAX_MEMORY_DESCRIPTORS = 16;
const ulong EFI_PAGE_SIZE = 4096;

// EFI_MEMORY_TYPE (UEFI 2.11 section 7.2). Ordinals are the ABI values.
enum EfiMemoryType
{
    RESERVED_MEMORY,
    LOADER_CODE,
    LOADER_DATA,
    BOOT_SERVICES_CODE,
    BOOT_SERVICES_DATA,
    RUNTIME_SERVICES_CODE,
    RUNTIME_SERVICES_DATA,
    CONVENTIONAL_MEMORY,
    UNUSABLE_MEMORY,
    ACPI_RECLAIM_MEMORY,
    ACPI_MEMORY_NVS,
    MEMORY_MAPPED_IO,
    MEMORY_MAPPED_IO_PORT_SPACE,
    PAL_CODE,
    MAX_MEMORY_TYPE,
}

struct EfiMemoryDescriptor
{
    EfiMemoryType type;
    ulong physical_start;
    ulong virtual_start;
    ulong number_of_pages;
    ulong attribute;
}

struct EfiMemoryMap
{
    EfiMemoryDescriptor[RCSM_MAX_MEMORY_DESCRIPTORS] entries;
    usz count;
    ulong key;
}

fn EfiStatus rcsm_memory_add(EfiMemoryMap* map, EfiMemoryType type, ulong physical_start, ulong pages)
{
    if (map == null || pages == 0) return EFI_INVALID_PARAMETER;
    if ((physical_start & (EFI_PAGE_SIZE - 1)) != 0) return EFI_INVALID_PARAMETER;
    if (map.count >= (usz)RCSM_MAX_MEMORY_DESCRIPTORS) return EFI_OUT_OF_RESOURCES;

    EfiMemoryDescriptor descriptor =
    {
        .type = type,
        .physical_start = physical_start,
        .virtual_start = 0,
        .number_of_pages = pages,
        .attribute = 0,
    };
    map.entries[map.count] = descriptor;
    map.count++;
    map.key++;
    return EFI_SUCCESS;
}

fn bool rcsm_memory_get(EfiMemoryMap* map, usz index, EfiMemoryDescriptor* out)
{
    if (map == null || out == null || index >= map.count) return false;
    *out = map.entries[index];
    return true;
}

fn ulong rcsm_memory_key(EfiMemoryMap* map)
{
    if (map == null) return 0;
    return map.key;
}
