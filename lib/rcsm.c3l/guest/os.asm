; 64-bit "OS" payload for the reverse-CSM end-to-end test.
;
; Entered exactly like a UEFI application: RCX = ImageHandle,
; RDX = EFI_SYSTEM_TABLE*. It never executes INT 10h / 13h / 16h. Everything,
; including console output, memory map, pool allocation, Stall and
; ExitBootServices, goes through the spoofed UEFI tables published by RCSM64.

%include "efi64.inc"

BITS 64
ORG 0x30000
default rel

start:
    mov r15, rdx                    ; EFI_SYSTEM_TABLE*
    mov rsp, 0x2F000
    xor rbp, rbp
    sub rsp, 48                     ; shadow space + 5th argument slot

    mov ax, 0x10
    mov ds, ax
    mov es, ax
    mov ss, ax

    ; Verify the header exactly as a UEFI loader would.
    mov rax, EFI_SYSTEM_TABLE_SIGNATURE
    cmp qword [r15 + EFI_SYSTEM_TABLE.Header + EFI_TABLE_HEADER.Signature], rax
    jne .fail
    cmp dword [r15 + EFI_SYSTEM_TABLE.Header + EFI_TABLE_HEADER.Revision], EFI_2_00_SYSTEM_TABLE_REVISION
    jb .fail
    cmp qword [r15 + EFI_SYSTEM_TABLE.ConOut], 0
    je .fail

    mov r14, [r15 + EFI_SYSTEM_TABLE.ConOut]
    mov r12, [r15 + EFI_SYSTEM_TABLE.BootServices]
    test r12, r12
    jz .fail

    lea rdx, [msg_table]
    call print_efi

    ; GetMemoryMap(&size, buffer, &key, &descriptor_size, &version)
    mov qword [rsp + 32], 0         ; version (5th argument)
    lea rcx, [map_size]
    lea rdx, [memory_map]
    lea r8, [map_key]
    lea r9, [desc_size]
    call [r12 + EFI_BOOT_SERVICES.GetMemoryMap]
    test rax, rax
    jnz .fail
    cmp qword [map_key], 5
    jne .fail
    cmp qword [desc_size], EFI_MEMORY_DESCRIPTOR_size
    jne .fail

    ; AllocatePool, Stall, then ExitBootServices with the key we just received.
    mov rcx, EFI_LOADER_DATA
    mov rdx, 64
    lea r8, [pool_ptr]
    call [r12 + EFI_BOOT_SERVICES.AllocatePool]
    test rax, rax
    jnz .fail
    cmp qword [pool_ptr], 0x22000
    jne .fail

    mov rcx, 1000
    call [r12 + EFI_BOOT_SERVICES.Stall]

    mov rcx, 1                      ; ImageHandle
    mov rdx, [map_key]
    call [r12 + EFI_BOOT_SERVICES.ExitBootServices]
    test rax, rax
    jnz .fail

    lea rdx, [msg_services]
    call print_efi
    lea rdx, [msg_ok]
    call print_efi

.halt:
    cli
    jmp .halt                       ; no HLT: v86_64 has no IDT in this payload

.fail:
    mov rsi, msg_fail
.next:
    lodsb
    test al, al
    jz .halt
    mov dx, 0x03F8
    out dx, al
    jmp .next

; RDX = UTF-16 string. RCX = This.
print_efi:
    mov rcx, r14
    call [rcx + EFI_SIMPLE_TEXT_OUTPUT_PROTOCOL.OutputString]
    ret

msg_table:
    dw 'R', 'C', 'S', 'M', '6', '4', ' ', 'E', 'F', 'I', ' ', 'T', 'A', 'B', 'L', 'E'
    dw ' ', 'O', 'K', 0x0D, 0x0A, 0
msg_services:
    dw 'E', 'F', 'I', ' ', 'B', 'O', 'O', 'T', ' ', 'S', 'E', 'R', 'V', 'I', 'C', 'E', 'S'
    dw ' ', 'O', 'K', 0x0D, 0x0A, 0
msg_ok:
    dw 'U', 'E', 'F', 'I', ' ', 'O', 'S', ' ', 'O', 'K', ' ', '(', 'v', 'i', 'a', ' '
    dw 'R', 'C', 'S', 'M', '6', '4', ')', 0x0D, 0x0A, 0
msg_fail db 'UEFI OS FAIL', 0

    align 8
map_size    dq 0
map_key     dq 0
desc_size   dq 0
pool_ptr    dq 0
memory_map  times 5 * EFI_MEMORY_DESCRIPTOR_size db 0
