module rcsm;

// EFI_STATUS subset (UEFI 2.11 Appendix D). In UEFI the type is UINTN; this
// host-side model always uses 64 bits so the same ABI is visible on both the
// native (linux-x64) and WebAssembly (wasm32) builds of EOS Forge. Errors carry
// bit 63 just as they do in the guest shim (guest/efi64.inc).
alias EfiStatus = ulong;

const EfiStatus EFI_SUCCESS = 0;
const EfiStatus EFI_ERROR_BIT = 0x8000000000000000ul;
const EfiStatus EFI_LOAD_ERROR = EFI_ERROR_BIT | 1;
const EfiStatus EFI_INVALID_PARAMETER = EFI_ERROR_BIT | 2;
const EfiStatus EFI_UNSUPPORTED = EFI_ERROR_BIT | 3;
const EfiStatus EFI_BAD_BUFFER_SIZE = EFI_ERROR_BIT | 4;
const EfiStatus EFI_BUFFER_TOO_SMALL = EFI_ERROR_BIT | 5;
const EfiStatus EFI_NOT_READY = EFI_ERROR_BIT | 6;
const EfiStatus EFI_DEVICE_ERROR = EFI_ERROR_BIT | 7;
const EfiStatus EFI_WRITE_PROTECTED = EFI_ERROR_BIT | 8;
const EfiStatus EFI_OUT_OF_RESOURCES = EFI_ERROR_BIT | 9;
const EfiStatus EFI_NOT_FOUND = EFI_ERROR_BIT | 10;
const EfiStatus EFI_ACCESS_DENIED = EFI_ERROR_BIT | 11;
const EfiStatus EFI_ABORTED = EFI_ERROR_BIT | 15;

fn bool efi_is_error(EfiStatus status) => (status & EFI_ERROR_BIT) != 0;

fn String efi_status_name(EfiStatus status)
{
    if (status == EFI_SUCCESS) return "EFI_SUCCESS";
    if (status == EFI_LOAD_ERROR) return "EFI_LOAD_ERROR";
    if (status == EFI_INVALID_PARAMETER) return "EFI_INVALID_PARAMETER";
    if (status == EFI_UNSUPPORTED) return "EFI_UNSUPPORTED";
    if (status == EFI_BAD_BUFFER_SIZE) return "EFI_BAD_BUFFER_SIZE";
    if (status == EFI_BUFFER_TOO_SMALL) return "EFI_BUFFER_TOO_SMALL";
    if (status == EFI_NOT_READY) return "EFI_NOT_READY";
    if (status == EFI_DEVICE_ERROR) return "EFI_DEVICE_ERROR";
    if (status == EFI_WRITE_PROTECTED) return "EFI_WRITE_PROTECTED";
    if (status == EFI_OUT_OF_RESOURCES) return "EFI_OUT_OF_RESOURCES";
    if (status == EFI_NOT_FOUND) return "EFI_NOT_FOUND";
    if (status == EFI_ACCESS_DENIED) return "EFI_ACCESS_DENIED";
    if (status == EFI_ABORTED) return "EFI_ABORTED";
    return "EFI_UNKNOWN";
}
