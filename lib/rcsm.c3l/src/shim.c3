module rcsm;

// DUET-style boot flow: a BIOS boot sector loads a small shim, the shim
// publishes UEFI-like Boot Services, a payload image is loaded, and control is
// handed to the OS. Each transition is explicit so a host can report exactly
// where a reverse-CSM attempt stops.
enum RcsmBootStage
{
    BIOS_RESET,
    BOOT_SECTOR,
    SHIM_LOADED,
    UEFI_SERVICES_READY,
    IMAGE_LOADED,
    BOOT_SERVICES_EXITED,
    OS_HANDOFF,
}

struct RcsmPayload
{
    char[64] path;
    ulong load_address;
    ulong size;
}

struct RcsmBootFlow
{
    RcsmBootStage stage;
    RcsmPayload payload;
    EfiStatus last_status;
    RcsmCapabilities* caps;
}

fn String rcsm_stage_name(RcsmBootStage stage)
{
    if (stage == RcsmBootStage.BIOS_RESET) return "bios-reset";
    if (stage == RcsmBootStage.BOOT_SECTOR) return "boot-sector";
    if (stage == RcsmBootStage.SHIM_LOADED) return "shim-loaded";
    if (stage == RcsmBootStage.UEFI_SERVICES_READY) return "uefi-services-ready";
    if (stage == RcsmBootStage.IMAGE_LOADED) return "image-loaded";
    if (stage == RcsmBootStage.BOOT_SERVICES_EXITED) return "boot-services-exited";
    if (stage == RcsmBootStage.OS_HANDOFF) return "os-handoff";
    return "unknown";
}

fn bool rcsm_set_payload(RcsmBootFlow* flow, String path, ulong load_address, ulong size)
{
    if (flow == null || path.len == 0 || size == 0) return false;
    if (path.len >= flow.payload.path.len) return false;
    for (usz i = 0; i < path.len; i++) flow.payload.path[i] = path[i];
    flow.payload.path[path.len] = 0;
    flow.payload.load_address = load_address;
    flow.payload.size = size;
    return true;
}

fn EfiStatus rcsm_flow_advance(RcsmBootFlow* flow, RcsmBootStage next)
{
    if (flow == null) return EFI_INVALID_PARAMETER;
    flow.last_status = EFI_SUCCESS;
    if ((int)next != (int)flow.stage + 1)
    {
        flow.last_status = EFI_INVALID_PARAMETER;
        return flow.last_status;
    }

    if (next == RcsmBootStage.BOOT_SECTOR && (flow.caps == null || !flow.caps.bios_disk))
    {
        flow.last_status = EFI_UNSUPPORTED;
        return flow.last_status;
    }
    if (next == RcsmBootStage.SHIM_LOADED && flow.payload.size == 0)
    {
        flow.last_status = EFI_NOT_FOUND;
        return flow.last_status;
    }
    if (next == RcsmBootStage.IMAGE_LOADED && (flow.caps == null || !flow.caps.ovmf_firmware))
    {
        flow.last_status = EFI_UNSUPPORTED;
        return flow.last_status;
    }

    flow.stage = next;
    return EFI_SUCCESS;
}

fn bool rcsm_flow_can_handoff_windows11(RcsmBootFlow* flow)
{
    if (flow == null || flow.stage != RcsmBootStage.OS_HANDOFF) return false;
    return rcsm_can_boot_windows11(flow.caps);
}
