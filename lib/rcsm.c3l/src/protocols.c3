module rcsm;

const int RCSM_MAX_PROTOCOLS = 8;

struct EfiProtocolEntry
{
    EfiGuid guid;
    void* protocol;
}

// Minimal LocateProtocol() database. A reverse CSM publishes UEFI-style
// protocols backed by legacy BIOS facilities; unsupported protocols are simply
// absent, so callers receive EFI_NOT_FOUND instead of a fake implementation.
struct EfiProtocolDb
{
    EfiProtocolEntry[RCSM_MAX_PROTOCOLS] entries;
    usz count;
}

fn EfiStatus rcsm_protocol_install(EfiProtocolDb* db, EfiGuid guid, void* protocol)
{
    if (db == null || protocol == null || efi_guid_is_zero(guid)) return EFI_INVALID_PARAMETER;

    for (usz i = 0; i < db.count; i++)
    {
        if (efi_guid_eq(db.entries[i].guid, guid))
        {
            db.entries[i].protocol = protocol;
            return EFI_SUCCESS;
        }
    }
    if (db.count >= (usz)RCSM_MAX_PROTOCOLS) return EFI_OUT_OF_RESOURCES;

    EfiProtocolEntry entry = { .guid = guid, .protocol = protocol };
    db.entries[db.count] = entry;
    db.count++;
    return EFI_SUCCESS;
}

fn void* rcsm_protocol_locate(EfiProtocolDb* db, EfiGuid guid)
{
    if (db == null || efi_guid_is_zero(guid)) return null;
    for (usz i = 0; i < db.count; i++)
    {
        if (efi_guid_eq(db.entries[i].guid, guid)) return db.entries[i].protocol;
    }
    return null;
}
