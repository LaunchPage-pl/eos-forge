; RCSM64 shim — BIOS -> long mode -> UEFI-shaped services -> 64-bit payload.
;
; The BIOS still loads this chain in 16-bit real mode. The shim builds an
; identity-mapped 4-level page table, switches the vCPU to 64-bit long mode,
; publishes an EFI_SYSTEM_TABLE at 0x20000 and hands RCX/RDX (image handle,
; system table) to a 64-bit payload. The payload uses only EFI calls; all the
; real I/O happens underneath, in the shim, through COM1/VGA.

%include "efi64.inc"

BITS 16
ORG 0x7E00

PML4        equ 0x10000
PDPT        equ 0x11000
PD_BASE     equ 0x12000
GDT_BASE    equ 0x17000
EFI_BASE    equ 0x20000
EFI_SEG     equ 0x2000
POOL_PTR    equ 0x21000
BOOT_EXITED equ 0x21100
VGA_CURSOR  equ 0x21200
PAYLOAD_SEG equ 0x3000
PAYLOAD_OFF equ 0x30000
PAYLOAD_SECT equ 16              ; 1-based floppy sector of the 64-bit payload
PAYLOAD_SECTORS equ 4
STACK_TOP   equ 0x2F000
DRIVE_SAVE  equ 0x7DF0

start:
    xor ax, ax
    mov ds, ax
    mov es, ax
    mov ss, ax
    mov sp, 0x7B00
    cld
    cli
    mov [DRIVE_SAVE], dl

    ; Copy the prepared UEFI table template to its well-known address. The
    ; template contains 64-bit pointers resolved at assembly time, so no
    ; relocation is needed when it is moved from the shim to 0x20000.
    mov si, efi_image
    mov ax, EFI_SEG
    mov es, ax
    xor di, di
    mov cx, efi_image_end - efi_image
    rep movsb
    xor ax, ax
    mov es, ax

    mov si, msg_boot
    call com_print

    ; Initialise the tiny allocator/cursor/state used by the EFI services.
    ; All of these live above 1 MiB, so use 32-bit addressing explicitly.
    mov edi, POOL_PTR
    mov dword [edi], 0x22000
    mov dword [edi + 4], 0
    mov edi, BOOT_EXITED
    mov dword [edi], 0
    mov edi, VGA_CURSOR
    mov dword [edi], 0

    ; Load the 64-bit payload from sectors 16..19 into 0x0000:0x30000.
    mov bx, 0
    mov ax, PAYLOAD_SEG
    mov es, ax
    mov ah, 0x02
    mov al, PAYLOAD_SECTORS
    mov ch, 0
    mov cl, PAYLOAD_SECT
    mov dh, 0
    mov dl, [DRIVE_SAVE]
    int 0x13
    jc .disk_error
    xor ax, ax
    mov es, ax

    ; Identity-map the first 4 GiB with 2 MiB pages: PML4 -> PDPT -> 4 PDs.
    mov edi, PML4
    mov ecx, (PD_BASE + 0x4000 - PML4) / 4
    xor eax, eax
    rep stosd
    mov edi, PML4
    mov dword [edi], PDPT | 3
    mov edi, PDPT
    mov dword [edi], PD_BASE | 3
    mov dword [edi + 8], (PD_BASE + 0x1000) | 3
    mov dword [edi + 16], (PD_BASE + 0x2000) | 3
    mov dword [edi + 24], (PD_BASE + 0x3000) | 3

    mov edi, PD_BASE
    xor ecx, ecx
.fill_pd:
    mov edx, ecx
    shl edx, 21
    or edx, 0x83                ; present | writable | 2 MiB
    mov [edi + ecx * 8], edx
    inc ecx
    cmp ecx, 512 * 4
    jb .fill_pd

    ; GDT: null, 64-bit code (selector 0x08), 64-bit data (selector 0x10).
    mov edi, GDT_BASE
    mov dword [edi], 0
    mov dword [edi + 4], 0
    mov dword [edi + 8], 0x0000FFFF
    mov dword [edi + 12], 0x00AF9A00
    mov dword [edi + 16], 0x0000FFFF
    mov dword [edi + 20], 0x00CF9200
    lgdt [gdt_pointer]

    ; IA-32e: EFER.LME, CR3 -> PML4, CR4.PAE, CR0.PE|PG, then a far jump
    ; through a 64-bit code descriptor. This is exactly v86_64's long-mode
    ; bring-up path, so the guest really executes 64-bit instructions.
    mov ecx, 0xC0000080
    rdmsr
    or eax, 1 << 8
    wrmsr
    mov eax, PML4
    mov cr3, eax
    mov eax, cr4
    or eax, 1 << 5
    mov cr4, eax
    mov eax, cr0
    or eax, 0x80000001
    mov cr0, eax
    o32 jmp 0x08:long_start

.disk_error:
    mov si, disk_error_msg
    call com_print
.halt:
    hlt
    jmp .halt

; DS:SI = NUL-terminated string (near print used only by the real-mode shim).
com_print:
.next:
    lodsb
    test al, al
    jz .done
    mov dx, 0x03F8
    out dx, al
    jmp .next
.done:
    ret

gdt_pointer:
    dw 3 * 8 - 1
    dd GDT_BASE

msg_boot         db 'RCSM64: BIOS -> long mode', 0x0D, 0x0A, 0
disk_error_msg   db 'RCSM64 DISK READ ERROR', 0

; ---------------------------------------------------------------------------
; 64-bit EFI services. Everything below runs in long mode with CS=0x08,
; DS/ES/SS=0x10 and a flat identity mapping.
; ---------------------------------------------------------------------------
BITS 64
default abs                        ; absolute addressing is intentional here

long_start:
    mov ax, 0x10
    mov ds, ax
    mov es, ax
    mov ss, ax
    mov rsp, STACK_TOP
    xor rbp, rbp

    ; Announce the switch through the spoofed EFI console, not through INT 10h.
    mov rcx, EFI_BASE + con_out - efi_image
    lea rdx, [rel msg_long_mode]
    call [rcx + EFI_SIMPLE_TEXT_OUTPUT_PROTOCOL.OutputString]

    ; Standard UEFI image entry: RCX = ImageHandle, RDX = SystemTable.
    mov rcx, 1
    mov rdx, EFI_BASE
    jmp PAYLOAD_OFF

; --- EFI_SIMPLE_TEXT_OUTPUT_PROTOCOL ---------------------------------------
con_out_reset:
    xor eax, eax
    ret

; RCX = This, RDX = CHAR16*. Writes to COM1 and the VGA text buffer. Those
; devices are only reachable because the BIOS machine still runs underneath.
con_out_output_string:
    mov rsi, rdx
.next_char:
    mov ax, [rsi]
    add rsi, 2
    test ax, ax
    jz .done
    mov dx, 0x03F8
    out dx, al

    mov rax, [VGA_CURSOR]
    cmp rax, 2000
    jb .vga_write
    xor rax, rax
.vga_write:
    mov rdi, 0xB8000
    lea rdi, [rdi + rax * 2]
    mov ah, 0x1F                ; white on blue
    stosw
    inc rax
    mov [VGA_CURSOR], rax
    jmp .next_char
.done:
    xor eax, eax
    ret

con_out_test_string:
con_out_stub:
    xor eax, eax
    ret

; --- EFI_BOOT_SERVICES -----------------------------------------------------
; RCX=&size, RDX=buffer, R8=&key, R9=&descsize, [rsp+40]=&version.
bs_get_memory_map:
    mov qword [rcx], 5 * EFI_MEMORY_DESCRIPTOR_size
    mov qword [r8], 5
    mov qword [r9], EFI_MEMORY_DESCRIPTOR_size
    lea rsi, [rel memory_descriptors]
    mov rcx, 5 * EFI_MEMORY_DESCRIPTOR_size
    rep movsb
    xor eax, eax
    ret

; RCX=type, RDX=size, R8=&buffer.
bs_allocate_pool:
    mov rax, [POOL_PTR]
    mov [r8], rax
    add rax, rdx
    add rax, 7
    and rax, ~7
    mov [POOL_PTR], rax
    xor eax, eax
    ret

bs_free_pool:
bs_stall:
bs_stub:
    xor eax, eax
    ret

; RCX=ImageHandle, RDX=MapKey. We merely record that boot services are gone.
bs_exit_boot_services:
    mov qword [BOOT_EXITED], 1
    xor eax, eax
    ret

bs_locate_protocol:
    mov rax, EFI_NOT_FOUND
    ret

bs_unsupported:
rt_unsupported:
    mov rax, EFI_UNSUPPORTED
    ret

bs_calc_crc32:
    xor eax, eax
    ret

; RCX=dest, RDX=src, R8=length.
bs_copy_mem:
    mov rdi, rcx
    mov rsi, rdx
    mov rcx, r8
    cld
    rep movsb
    xor eax, eax
    ret

; RCX=dest, RDX=byte, R8=length.
bs_set_mem:
    mov rdi, rcx
    mov eax, edx
    mov rcx, r8
    rep stosb
    xor eax, eax
    ret

msg_long_mode dw 'R', 'C', 'S', 'M', '6', '4', ' ', 'L', 'O', 'N', 'G', ' '
              dw 'M', 'O', 'D', 'E', ' ', 'O', 'K', 0x0D, 0x0A, 0

; ---------------------------------------------------------------------------
; EFI table template. Copied verbatim to 0x20000 by the 16-bit entry point.
; All pointers point either into this copy (EFI_BASE + offset) or into the
; shim's 64-bit service code (assembled as absolute addresses).
; ---------------------------------------------------------------------------
efi_image:

system_table:
    dq  EFI_SYSTEM_TABLE_SIGNATURE              ; Header.Signature
    dd  EFI_2_00_SYSTEM_TABLE_REVISION          ; Header.Revision
    dd  EFI_SYSTEM_TABLE_size                   ; Header.HeaderSize
    dd  0                                       ; Header.CRC32
    dd  0                                       ; Header.Reserved
    dq  EFI_BASE + firmware_vendor - efi_image  ; FirmwareVendor
    dd  0x00010000                              ; FirmwareRevision
    dd  0                                       ; padding
    dq  0                                       ; ConsoleInHandle
    dq  0                                       ; ConIn
    dq  1                                       ; ConsoleOutHandle
    dq  EFI_BASE + con_out - efi_image          ; ConOut
    dq  0                                       ; StandardErrorHandle
    dq  0                                       ; StdErr
    dq  EFI_BASE + runtime_services - efi_image  ; RuntimeServices
    dq  EFI_BASE + boot_services - efi_image    ; BootServices
    dq  0                                       ; NumberOfTableEntries
    dq  0                                       ; ConfigurationTable

boot_services:
    dq  EFI_SYSTEM_TABLE_SIGNATURE
    dd  EFI_2_00_SYSTEM_TABLE_REVISION
    dd  EFI_BOOT_SERVICES_size
    dd  0
    dd  0
    dq  bs_stub                      ; RaiseTPL
    dq  bs_stub                      ; RestoreTPL
    dq  bs_unsupported               ; AllocatePages
    dq  bs_stub                      ; FreePages
    dq  bs_get_memory_map            ; GetMemoryMap
    dq  bs_allocate_pool             ; AllocatePool
    dq  bs_free_pool                 ; FreePool
    dq  bs_stub                      ; CreateEvent
    dq  bs_stub                      ; CreateEventEx
    dq  bs_stub                      ; CloseEvent
    dq  bs_stub                      ; WaitForEvent
    dq  bs_stub                      ; SignalEvent
    dq  bs_stub                      ; CheckEvent
    dq  bs_stub                      ; InstallProtocolInterface
    dq  bs_stub                      ; ReinstallProtocolInterface
    dq  bs_stub                      ; UninstallProtocolInterface
    dq  bs_unsupported               ; HandleProtocol
    dq  0                            ; Reserved
    dq  bs_stub                      ; RegisterProtocolNotify
    dq  bs_unsupported               ; LocateHandle
    dq  bs_unsupported               ; LocateDevicePath
    dq  bs_stub                      ; InstallConfigurationTable
    dq  bs_unsupported               ; LoadImage
    dq  bs_unsupported               ; StartImage
    dq  bs_unsupported               ; Exit
    dq  bs_unsupported               ; UnloadImage
    dq  bs_exit_boot_services        ; ExitBootServices
    dq  bs_stub                      ; GetNextMonotonicCount
    dq  bs_stall                     ; Stall
    dq  bs_stub                      ; SetWatchdogTimer
    dq  bs_unsupported               ; ConnectController
    dq  bs_unsupported               ; DisconnectController
    dq  bs_unsupported               ; OpenProtocol
    dq  bs_unsupported               ; CloseProtocol
    dq  bs_unsupported               ; OpenProtocolInformation
    dq  bs_unsupported               ; ProtocolsPerHandle
    dq  bs_unsupported               ; LocateHandleBuffer
    dq  bs_locate_protocol           ; LocateProtocol
    dq  bs_unsupported               ; InstallMultipleProtocolInterfaces
    dq  bs_unsupported               ; UninstallMultipleProtocolInterfaces
    dq  bs_calc_crc32                ; CalculateCrc32
    dq  bs_copy_mem                  ; CopyMem
    dq  bs_set_mem                   ; SetMem

runtime_services:
    dq  EFI_SYSTEM_TABLE_SIGNATURE
    dd  EFI_2_00_SYSTEM_TABLE_REVISION
    dd  EFI_RUNTIME_SERVICES_size
    dd  0
    dd  0
    dq  rt_unsupported               ; GetTime
    dq  rt_unsupported               ; SetTime
    dq  rt_unsupported               ; GetVariable
    dq  rt_unsupported               ; SetVariable
    dq  rt_unsupported               ; GetNextHighMonotonicCount
    dq  rt_unsupported               ; ResetSystem

con_out:
    dq  con_out_reset                ; Reset
    dq  con_out_output_string        ; OutputString
    dq  con_out_test_string          ; TestString
    dq  con_out_stub                 ; QueryMode
    dq  con_out_stub                 ; SetMode
    dq  con_out_stub                 ; GetMode
    dq  con_out_stub                 ; SetAttribute
    dq  con_out_stub                 ; ClearScreen
    dq  con_out_stub                 ; SetCursorPosition
    dq  con_out_stub                 ; EnableCursor
    dq  EFI_BASE + text_mode - efi_image ; Mode

text_mode:
    dd 1                             ; MaxMode
    dd 0                             ; Mode
    dd 0                             ; CursorColumn
    dd 0                             ; CursorRow
    dd 1                             ; CursorVisible
    dd 0x1F                          ; Attribute
    dd 1                             ; Active
    dd 0                             ; padding

firmware_vendor:
    dw 'E', 'O', 'S', ' ', 'F', 'o', 'r', 'g', 'e', ' ', 'R', 'C', 'S', 'M', '6', '4', 0

; Five real EFI_MEMORY_DESCRIPTORs (40 bytes each).
memory_descriptors:
    dd EFI_RESERVED_MEMORY_TYPE
    dd 0
    dq 0
    dq 0
    dq 0x9F                          ; 0 .. 0x9F000
    dq 0

    dd EFI_CONVENTIONAL_MEMORY
    dd 0
    dq 0x9F000
    dq 0
    dq 0x61                          ; 0x9F000 .. 0x100000
    dq 0

    dd EFI_BOOT_SERVICES_DATA
    dd 0
    dq 0x100000
    dq 0
    dq 0x100                         ; 1 MiB .. 2 MiB
    dq 0

    dd EFI_LOADER_DATA
    dd 0
    dq 0x200000
    dq 0
    dq 0x200                         ; 2 MiB .. 4 MiB
    dq 0

    dd EFI_CONVENTIONAL_MEMORY
    dd 0
    dq 0x400000
    dq 0
    dq 0x3C00                        ; 4 MiB .. 64 MiB
    dq 0

; EFI_SIMPLE_TEXT_OUTPUT_PROTOCOL_GUID (for future LocateProtocol callers).
con_out_guid:
    db 0x3B, 0x77, 0x71, 0x38, 0x28, 0x7B, 0x1A, 0x4F
    db 0xA1, 0xB8, 0x9F, 0x1E, 0x3F, 0x8C, 0x74, 0xB6

efi_image_end:
