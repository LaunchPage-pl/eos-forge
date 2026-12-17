module rcsm;

// EFI_GUID as defined by the UEFI specification. Values below are copied from
// TianoCore EDK II MdePkg headers (BSD-2-Clause-Patent); no EDK II code is
// vendored here, only the 128-bit protocol identifiers.
struct EfiGuid
{
    uint data1;
    ushort data2;
    ushort data3;
    char[8] data4;
}

const EfiGuid EFI_SIMPLE_FILE_SYSTEM_PROTOCOL_GUID =
{
    .data1 = 0x964e5b22, .data2 = 0x6459, .data3 = 0x11d2,
    .data4 = { 0x8e, 0x39, 0x00, 0xa0, 0xc9, 0x69, 0x72, 0x3b },
};

const EfiGuid EFI_BLOCK_IO_PROTOCOL_GUID =
{
    .data1 = 0x964e5b21, .data2 = 0x6459, .data3 = 0x11d2,
    .data4 = { 0x8e, 0x39, 0x00, 0xa0, 0xc9, 0x69, 0x72, 0x3b },
};

const EfiGuid EFI_GLOBAL_VARIABLE_GUID =
{
    .data1 = 0x8be4df61, .data2 = 0x93ca, .data3 = 0x11d2,
    .data4 = { 0xaa, 0x0d, 0x00, 0xe0, 0x98, 0x03, 0x2b, 0x8c },
};

fn bool efi_guid_is_zero(EfiGuid guid)
{
    return guid.data1 == 0 && guid.data2 == 0 && guid.data3 == 0
        && guid.data4[0] == 0 && guid.data4[1] == 0
        && guid.data4[2] == 0 && guid.data4[3] == 0
        && guid.data4[4] == 0 && guid.data4[5] == 0
        && guid.data4[6] == 0 && guid.data4[7] == 0;
}

fn bool efi_guid_eq(EfiGuid left, EfiGuid right)
{
    if (left.data1 != right.data1 || left.data2 != right.data2 || left.data3 != right.data3) return false;
    for (usz i = 0; i < 8; i++)
    {
        if (left.data4[i] != right.data4[i]) return false;
    }
    return true;
}
