module rcsm;

// Capability templates. V86_64_SEABIOS describes the backend actually used by
// EOS Forge. OVMF_FULL is a *target* template for a future backend with real
// firmware; it does not claim that this repository implements OVMF.
enum RcsmBackendKind
{
    UNKNOWN,
    V86_64_SEABIOS,
    OVMF_FULL,
}

struct RcsmCapabilities
{
    bool bios_video;       // INT 10h / VGA BIOS
    bool bios_disk;        // INT 13h
    bool bios_keyboard;    // INT 16h
    bool fs9p;             // virtio-9p filesystem bridge
    bool gpt_disk;         // GPT-aware firmware
    bool gop_framebuffer;  // Graphics Output Protocol
    bool ovmf_firmware;    // real PEI/DXE firmware volumes
    bool secure_boot;      // PK/KEK/db/dbx variables
    bool tpm20;            // TPM 2.0 + measured boot
    bool runtime_services; // GetVariable/SetVariable/GetTime/ResetSystem
    bool acpi;             // ACPI tables
}

// Bit positions of the C3 interface model. These are not a host API: the real
// RCSM runs in the guest (lib/rcsm.c3l/guest/). See docs/RCSM.md.
const uint RCSM_CAP_BIOS_VIDEO = 1u;
const uint RCSM_CAP_BIOS_DISK = 1u << 1;
const uint RCSM_CAP_BIOS_KEYBOARD = 1u << 2;
const uint RCSM_CAP_FS9P = 1u << 3;
const uint RCSM_CAP_GPT_DISK = 1u << 4;
const uint RCSM_CAP_GOP_FRAMEBUFFER = 1u << 5;
const uint RCSM_CAP_OVMF_FIRMWARE = 1u << 6;
const uint RCSM_CAP_SECURE_BOOT = 1u << 7;
const uint RCSM_CAP_TPM20 = 1u << 8;
const uint RCSM_CAP_RUNTIME_SERVICES = 1u << 9;
const uint RCSM_CAP_ACPI = 1u << 10;

fn void rcsm_probe(RcsmCapabilities* caps, RcsmBackendKind backend)
{
    if (caps == null) return;
    *caps = {};

    if (backend == RcsmBackendKind.V86_64_SEABIOS)
    {
        caps.bios_video = true;
        caps.bios_disk = true;
        caps.bios_keyboard = true;
        caps.fs9p = true;
        // No OVMF, no GOP, no NVRAM variables, no TPM: v86_64 boots a real
        // SeaBIOS image in real mode and exposes virtio-9p, nothing more.
        return;
    }
    if (backend == RcsmBackendKind.OVMF_FULL)
    {
        caps.gpt_disk = true;
        caps.gop_framebuffer = true;
        caps.ovmf_firmware = true;
        caps.secure_boot = true;
        caps.tpm20 = true;
        caps.runtime_services = true;
        caps.acpi = true;
    }
}

fn uint rcsm_caps_bits_for(RcsmBackendKind backend)
{
    RcsmCapabilities caps;
    rcsm_probe(&caps, backend);
    return rcsm_caps_bits(&caps);
}

fn uint rcsm_caps_bits(RcsmCapabilities* caps)
{
    if (caps == null) return 0;
    uint bits = 0;
    if (caps.bios_video) bits |= RCSM_CAP_BIOS_VIDEO;
    if (caps.bios_disk) bits |= RCSM_CAP_BIOS_DISK;
    if (caps.bios_keyboard) bits |= RCSM_CAP_BIOS_KEYBOARD;
    if (caps.fs9p) bits |= RCSM_CAP_FS9P;
    if (caps.gpt_disk) bits |= RCSM_CAP_GPT_DISK;
    if (caps.gop_framebuffer) bits |= RCSM_CAP_GOP_FRAMEBUFFER;
    if (caps.ovmf_firmware) bits |= RCSM_CAP_OVMF_FIRMWARE;
    if (caps.secure_boot) bits |= RCSM_CAP_SECURE_BOOT;
    if (caps.tpm20) bits |= RCSM_CAP_TPM20;
    if (caps.runtime_services) bits |= RCSM_CAP_RUNTIME_SERVICES;
    if (caps.acpi) bits |= RCSM_CAP_ACPI;
    return bits;
}

// Windows 11 requires native UEFI, GPT, GOP, Secure Boot, TPM 2.0, runtime
// services and ACPI. A reverse CSM that only translates BIOS calls does not
// satisfy this set, regardless of how many EFI-style tables it exposes.
fn bool rcsm_can_boot_windows11(RcsmCapabilities* caps)
{
    if (caps == null) return false;
    return caps.gpt_disk && caps.gop_framebuffer && caps.ovmf_firmware
        && caps.secure_boot && caps.tpm20 && caps.runtime_services && caps.acpi;
}

fn bool rcsm_bits_can_boot_windows11(uint bits)
{
    const uint REQUIRED = RCSM_CAP_GPT_DISK | RCSM_CAP_GOP_FRAMEBUFFER
        | RCSM_CAP_OVMF_FIRMWARE | RCSM_CAP_SECURE_BOOT | RCSM_CAP_TPM20
        | RCSM_CAP_RUNTIME_SERVICES | RCSM_CAP_ACPI;
    return (bits & REQUIRED) == REQUIRED;
}
