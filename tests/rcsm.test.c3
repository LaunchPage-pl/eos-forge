// C3 unit tests for the rcsm source library. Run with `c3c test eos-forge-native`.
module eos_forge_rcsm_tests;
import rcsm;

fn void status_error_bit_and_names() @test
{
    assert(!rcsm::efi_is_error(rcsm::EFI_SUCCESS));
    assert(rcsm::efi_is_error(rcsm::EFI_UNSUPPORTED | rcsm::EFI_ERROR_BIT));
    assert(rcsm::efi_status_name(rcsm::EFI_SUCCESS) == "EFI_SUCCESS");
    assert(rcsm::efi_status_name(rcsm::EFI_UNSUPPORTED) == "EFI_UNSUPPORTED");
    assert(rcsm::efi_status_name(0xdead) == "EFI_UNKNOWN");
}

fn void guid_comparison_and_zero_check() @test
{
    assert(!rcsm::efi_guid_is_zero(rcsm::EFI_SIMPLE_FILE_SYSTEM_PROTOCOL_GUID));
    assert(rcsm::efi_guid_eq(rcsm::EFI_SIMPLE_FILE_SYSTEM_PROTOCOL_GUID,
            rcsm::EFI_SIMPLE_FILE_SYSTEM_PROTOCOL_GUID));
    assert(!rcsm::efi_guid_eq(rcsm::EFI_SIMPLE_FILE_SYSTEM_PROTOCOL_GUID,
            rcsm::EFI_BLOCK_IO_PROTOCOL_GUID));
    EfiGuid zero = {};
    assert(rcsm::efi_guid_is_zero(zero));
}

fn void protocol_db_locates_installed_interfaces() @test
{
    EfiProtocolDb db = {};
    int marker;
    assert(rcsm::rcsm_protocol_install(&db, rcsm::EFI_BLOCK_IO_PROTOCOL_GUID, &marker)
            == rcsm::EFI_SUCCESS);
    assert(rcsm::rcsm_protocol_locate(&db, rcsm::EFI_BLOCK_IO_PROTOCOL_GUID) == (void*)&marker);
    assert(rcsm::rcsm_protocol_locate(&db, rcsm::EFI_GLOBAL_VARIABLE_GUID) == null);

    int replacement;
    assert(rcsm::rcsm_protocol_install(&db, rcsm::EFI_BLOCK_IO_PROTOCOL_GUID, &replacement)
            == rcsm::EFI_SUCCESS);
    assert(db.count == 1);
    assert(rcsm::rcsm_protocol_locate(&db, rcsm::EFI_BLOCK_IO_PROTOCOL_GUID)
            == (void*)&replacement);
    assert(rcsm::rcsm_protocol_install(&db, zero_guid(), &marker)
            == rcsm::EFI_INVALID_PARAMETER);
}

fn EfiGuid zero_guid() @private
{
    EfiGuid guid = {};
    return guid;
}

fn void memory_map_key_and_bounds() @test
{
    EfiMemoryMap map = {};
    ulong key0 = rcsm::rcsm_memory_key(&map);
    assert(rcsm::rcsm_memory_add(&map, EfiMemoryType.CONVENTIONAL_MEMORY, 0x1000, 4)
            == rcsm::EFI_SUCCESS);
    assert(rcsm::rcsm_memory_key(&map) == key0 + 1);
    assert(rcsm::rcsm_memory_add(&map, EfiMemoryType.RESERVED_MEMORY, 0x1001, 1)
            == rcsm::EFI_INVALID_PARAMETER);
    assert(rcsm::rcsm_memory_add(&map, EfiMemoryType.RESERVED_MEMORY, 0x2000, 0)
            == rcsm::EFI_INVALID_PARAMETER);

    EfiMemoryDescriptor descriptor;
    assert(rcsm::rcsm_memory_get(&map, 0, &descriptor));
    assert(descriptor.physical_start == 0x1000 && descriptor.number_of_pages == 4);
    assert(!rcsm::rcsm_memory_get(&map, 1, &descriptor));
}

fn void v86_capabilities_are_honest_about_windows11() @test
{
    RcsmCapabilities caps;
    rcsm::rcsm_probe(&caps, RcsmBackendKind.V86_64_SEABIOS);
    assert(caps.bios_video && caps.bios_disk && caps.bios_keyboard && caps.fs9p);
    assert(!caps.gpt_disk && !caps.gop_framebuffer && !caps.ovmf_firmware);
    assert(!caps.secure_boot && !caps.tpm20 && !caps.runtime_services && !caps.acpi);
    assert(!rcsm::rcsm_can_boot_windows11(&caps));

    uint bits = rcsm::rcsm_caps_bits(&caps);
    assert(bits == (rcsm::RCSM_CAP_BIOS_VIDEO | rcsm::RCSM_CAP_BIOS_DISK
                | rcsm::RCSM_CAP_BIOS_KEYBOARD | rcsm::RCSM_CAP_FS9P));
    assert(!rcsm::rcsm_bits_can_boot_windows11(bits));
    assert(rcsm::rcsm_bits_can_boot_windows11(
            rcsm::rcsm_caps_bits_for(RcsmBackendKind.OVMF_FULL)));
}

fn void context_tables_wire_default_services() @test
{
    RcsmContext ctx;
    rcsm::rcsm_init(&ctx, RcsmBackendKind.V86_64_SEABIOS);
    assert(ctx.table.signature == rcsm::RCSM_SYSTEM_TABLE_SIGNATURE);
    assert(ctx.table.boot == &ctx.boot && ctx.table.runtime == &ctx.runtime);
    assert(ctx.protocols.count == 1);

    EfiMemoryMap map;
    assert(ctx.boot.get_memory_map(&ctx, &map) == rcsm::EFI_SUCCESS);
    assert(map.count == 4);

    void* block = null;
    assert(ctx.boot.allocate_pool(&ctx, EfiMemoryType.LOADER_DATA, 32, &block)
            == rcsm::EFI_SUCCESS);
    assert(block != null && ctx.arena.used == 32);
    assert(ctx.boot.allocate_pool(&ctx, EfiMemoryType.RESERVED_MEMORY, 8, &block)
            == rcsm::EFI_UNSUPPORTED);
}

fn void runtime_and_image_services_report_unsupported() @test
{
    RcsmContext ctx;
    rcsm::rcsm_init(&ctx, RcsmBackendKind.V86_64_SEABIOS);

    char[8] data;
    usz size = 8;
    assert(ctx.runtime.get_variable(&ctx, "BootOrder", rcsm::EFI_GLOBAL_VARIABLE_GUID,
            &data, &size) == rcsm::EFI_UNSUPPORTED);
    assert(ctx.runtime.set_variable(&ctx, "BootOrder", rcsm::EFI_GLOBAL_VARIABLE_GUID,
            size, &data) == rcsm::EFI_UNSUPPORTED);
    assert(ctx.runtime.get_time(&ctx, null) == rcsm::EFI_UNSUPPORTED);
    assert(ctx.runtime.reset_system(&ctx, 0) == rcsm::EFI_UNSUPPORTED);

    void* image = null;
    assert(ctx.boot.load_image(&ctx, "boot.efi", 8, &image) == rcsm::EFI_UNSUPPORTED);
    assert(image == null);
    assert(ctx.boot.start_image(&ctx, null) == rcsm::EFI_INVALID_PARAMETER);
    int fake_image;
    assert(ctx.boot.start_image(&ctx, &fake_image) == rcsm::EFI_UNSUPPORTED);
    assert(ctx.last_error[0] != 0);
}

fn void exit_boot_services_checks_map_key() @test
{
    RcsmContext ctx;
    rcsm::rcsm_init(&ctx, RcsmBackendKind.V86_64_SEABIOS);
    assert(ctx.boot.exit_boot_services(&ctx, 0) == rcsm::EFI_INVALID_PARAMETER);
    assert(ctx.boot.exit_boot_services(&ctx, rcsm::rcsm_memory_key(&ctx.memory_map))
            == rcsm::EFI_SUCCESS);
    assert(ctx.table.boot_services_exited);

    EfiMemoryMap map;
    assert(ctx.boot.get_memory_map(&ctx, &map) == rcsm::EFI_UNSUPPORTED);
    void* block = null;
    assert(ctx.boot.allocate_pool(&ctx, EfiMemoryType.LOADER_DATA, 8, &block)
            == rcsm::EFI_UNSUPPORTED);
}

fn void boot_flow_transitions_are_guarded() @test
{
    RcsmCapabilities caps;
    rcsm::rcsm_probe(&caps, RcsmBackendKind.V86_64_SEABIOS);
    RcsmBootFlow flow = {};
    flow.caps = &caps;

    assert(rcsm::rcsm_flow_advance(&flow, RcsmBootStage.SHIM_LOADED)
            == rcsm::EFI_INVALID_PARAMETER);
    assert(rcsm::rcsm_flow_advance(&flow, RcsmBootStage.BOOT_SECTOR)
            == rcsm::EFI_SUCCESS);
    assert(rcsm::rcsm_flow_advance(&flow, RcsmBootStage.SHIM_LOADED)
            == rcsm::EFI_NOT_FOUND);
    assert(rcsm::rcsm_set_payload(&flow, "efi/boot/bootx64.efi", 0x200000, 4096));
    assert(rcsm::rcsm_flow_advance(&flow, RcsmBootStage.SHIM_LOADED)
            == rcsm::EFI_SUCCESS);
    assert(rcsm::rcsm_flow_advance(&flow, RcsmBootStage.UEFI_SERVICES_READY)
            == rcsm::EFI_SUCCESS);
    assert(rcsm::rcsm_flow_advance(&flow, RcsmBootStage.IMAGE_LOADED)
            == rcsm::EFI_UNSUPPORTED);
    assert(flow.stage == RcsmBootStage.UEFI_SERVICES_READY);
    assert(rcsm::rcsm_stage_name(flow.stage) == "uefi-services-ready");
    assert(!rcsm::rcsm_flow_can_handoff_windows11(&flow));
}
