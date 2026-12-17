; Shared UEFI-shaped layout for the RCSM64 guest.
;
; These structures follow the UEFI 2.x specification closely enough that a
; 64-bit payload can call them through the same pointers it would use on real
; firmware. The implementation behind the pointers is still the BIOS-based
; RCSM shim; see docs/RCSM.md for the honest boundary.

%ifndef RCSM_EFI64_INC
%define RCSM_EFI64_INC

EFI_SYSTEM_TABLE_SIGNATURE    equ 0x5453595320494249 ; "IBI SYST"
EFI_2_00_SYSTEM_TABLE_REVISION equ 0x00020000

EFI_SUCCESS             equ 0
EFI_INVALID_PARAMETER   equ 2
EFI_UNSUPPORTED         equ 3
EFI_NOT_READY           equ 6
EFI_DEVICE_ERROR        equ 7
EFI_NOT_FOUND           equ 10

EFI_RESERVED_MEMORY_TYPE        equ 0
EFI_LOADER_DATA                 equ 2
EFI_BOOT_SERVICES_DATA          equ 4
EFI_CONVENTIONAL_MEMORY         equ 7
EFI_ACPI_RECLAIM_MEMORY         equ 9

struc EFI_TABLE_HEADER
    .Signature  resq 1
    .Revision   resd 1
    .HeaderSize resd 1
    .CRC32      resd 1
    .Reserved   resd 1
endstruc

struc EFI_SYSTEM_TABLE
    .Header                 resb EFI_TABLE_HEADER_size
    .FirmwareVendor         resq 1
    .FirmwareRevision       resd 1
    .Padding                resd 1
    .ConsoleInHandle        resq 1
    .ConIn                  resq 1
    .ConsoleOutHandle       resq 1
    .ConOut                 resq 1
    .StandardErrorHandle    resq 1
    .StdErr                 resq 1
    .RuntimeServices        resq 1
    .BootServices           resq 1
    .NumberOfTableEntries   resq 1
    .ConfigurationTable     resq 1
endstruc

struc EFI_SIMPLE_TEXT_OUTPUT_PROTOCOL
    .Reset              resq 1
    .OutputString       resq 1
    .TestString         resq 1
    .QueryMode          resq 1
    .SetMode            resq 1
    .GetMode            resq 1
    .SetAttribute       resq 1
    .ClearScreen        resq 1
    .SetCursorPosition  resq 1
    .EnableCursor       resq 1
    .Mode               resq 1
endstruc

struc EFI_BOOT_SERVICES
    .Header                             resb EFI_TABLE_HEADER_size
    .RaiseTPL                           resq 1
    .RestoreTPL                         resq 1
    .AllocatePages                      resq 1
    .FreePages                          resq 1
    .GetMemoryMap                       resq 1
    .AllocatePool                       resq 1
    .FreePool                           resq 1
    .CreateEvent                        resq 1
    .CreateEventEx                      resq 1
    .CloseEvent                         resq 1
    .WaitForEvent                       resq 1
    .SignalEvent                        resq 1
    .CheckEvent                         resq 1
    .InstallProtocolInterface           resq 1
    .ReinstallProtocolInterface         resq 1
    .UninstallProtocolInterface         resq 1
    .HandleProtocol                     resq 1
    .Reserved                           resq 1
    .RegisterProtocolNotify             resq 1
    .LocateHandle                       resq 1
    .LocateDevicePath                   resq 1
    .InstallConfigurationTable          resq 1
    .LoadImage                          resq 1
    .StartImage                         resq 1
    .Exit                               resq 1
    .UnloadImage                        resq 1
    .ExitBootServices                   resq 1
    .GetNextMonotonicCount              resq 1
    .Stall                              resq 1
    .SetWatchdogTimer                   resq 1
    .ConnectController                  resq 1
    .DisconnectController               resq 1
    .OpenProtocol                       resq 1
    .CloseProtocol                      resq 1
    .OpenProtocolInformation            resq 1
    .ProtocolsPerHandle                 resq 1
    .LocateHandleBuffer                 resq 1
    .LocateProtocol                     resq 1
    .InstallMultipleProtocolInterfaces  resq 1
    .UninstallMultipleProtocolInterfaces resq 1
    .CalculateCrc32                     resq 1
    .CopyMem                            resq 1
    .SetMem                             resq 1
endstruc

struc EFI_RUNTIME_SERVICES
    .Header                     resb EFI_TABLE_HEADER_size
    .GetTime                    resq 1
    .SetTime                    resq 1
    .GetVariable                resq 1
    .SetVariable                resq 1
    .GetNextHighMonotonicCount  resq 1
    .ResetSystem                resq 1
endstruc

struc EFI_MEMORY_DESCRIPTOR
    .Type           resd 1
    .Padding        resd 1
    .PhysicalStart  resq 1
    .VirtualStart   resq 1
    .NumberOfPages  resq 1
    .Attribute      resq 1
endstruc

struc EFI_SIMPLE_TEXT_OUTPUT_MODE
    .MaxMode        resd 1
    .Mode           resd 1
    .CursorColumn   resd 1
    .CursorRow      resd 1
    .CursorVisible  resd 1
    .Attribute      resd 1
    .Active         resd 1
    .Padding        resd 1
endstruc

%endif
