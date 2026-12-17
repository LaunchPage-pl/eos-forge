; 64-bit "OS" payload for the reverse-CSM end-to-end test.
;
; Entered exactly like a UEFI application: RCX = ImageHandle,
; RDX = EFI_SYSTEM_TABLE*. It never executes INT 10h / 13h / 16h. Everything,
; including console output/input, the E820-backed memory map, pool allocation,
; Stall and ExitBootServices, goes through the EFI tables published by RCSM64.
;
; The payload deliberately checks the tricky parts of the API contract:
;   * GetMemoryMap() is a two-phase call and every allocation/free changes
;     the map key;
;   * AllocatePool()/FreePool() really reuse a coalesced block;
;   * ExitBootServices() rejects a stale key;
;   * ConIn() returns real PS/2 keystrokes injected by the host.

%include "efi64.inc"

BITS 64
ORG 0x30000
default rel

HEAP_START  equ 0x28000
HEAP_END    equ 0x2EE00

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

    mov r14, [r15 + EFI_SYSTEM_TABLE.ConOut]
    mov r13, [r15 + EFI_SYSTEM_TABLE.ConIn]
    mov r12, [r15 + EFI_SYSTEM_TABLE.BootServices]
    test r14, r14
    jz .fail
    test r13, r13
    jz .fail
    test r12, r12
    jz .fail

    ; Exercise ConOut's extra methods, not just OutputString().
    mov rcx, r14
    lea rdx, [msg_table]
    call [rcx + EFI_SIMPLE_TEXT_OUTPUT_PROTOCOL.TestString]
    test rax, rax
    jnz .fail
    mov rcx, r14
    xor edx, edx
    lea r8, [query_columns]
    lea r9, [query_rows]
    call [rcx + EFI_SIMPLE_TEXT_OUTPUT_PROTOCOL.QueryMode]
    test rax, rax
    jnz .fail
    cmp qword [query_columns], 80
    jne .fail
    cmp qword [query_rows], 25
    jne .fail
    lea rdx, [msg_table]
    call print_efi

    ; --- Two-phase GetMemoryMap() ------------------------------------------
    mov qword [rsp + 32], 0         ; version (5th argument)
    mov qword [map_size], 0
    lea rcx, [map_size]
    xor edx, edx                    ; no buffer on the sizing call
    lea r8, [map_key]
    lea r9, [desc_size]
    call [r12 + EFI_BOOT_SERVICES.GetMemoryMap]
    mov rbx, EFI_BUFFER_TOO_SMALL
    cmp rax, rbx
    jne .fail
    cmp qword [map_size], 0
    je .fail
    cmp qword [desc_size], EFI_MEMORY_DESCRIPTOR_size
    jne .fail
    mov rax, [map_key]
    mov [stale_key], rax            ; any pre-allocation key is stale later

    mov rcx, EFI_LOADER_DATA
    mov rdx, [map_size]
    lea r8, [map_buffer]
    call [r12 + EFI_BOOT_SERVICES.AllocatePool]
    test rax, rax
    jnz .fail
    cmp qword [map_buffer], 0
    je .fail

    mov qword [rsp + 32], 0
    lea rcx, [map_size]
    mov rdx, [map_buffer]
    lea r8, [map_key]
    lea r9, [desc_size]
    call [r12 + EFI_BOOT_SERVICES.GetMemoryMap]
    test rax, rax
    jnz .fail
    cmp qword [map_size], 5 * EFI_MEMORY_DESCRIPTOR_size
    jbe .fail

    ; The map must contain both shim-owned boot-services data and loader data.
    mov rax, [map_size]
    xor rdx, rdx
    mov rbx, EFI_MEMORY_DESCRIPTOR_size
    div rbx
    mov rbx, rax                    ; RBX = descriptor count
    mov rax, [map_buffer]
    xor r10d, r10d                  ; saw EFI_BOOT_SERVICES_DATA
    xor r11d, r11d                  ; saw EFI_LOADER_DATA
    xor rcx, rcx
.map_scan:
    cmp rcx, rbx
    jae .map_scanned
    imul rdx, rcx, EFI_MEMORY_DESCRIPTOR_size
    lea rdx, [rax + rdx]
    cmp dword [rdx + EFI_MEMORY_DESCRIPTOR.Type], EFI_BOOT_SERVICES_DATA
    jne .not_bs
    inc r10d
.not_bs:
    cmp dword [rdx + EFI_MEMORY_DESCRIPTOR.Type], EFI_LOADER_DATA
    jne .not_loader
    inc r11d
.not_loader:
    inc rcx
    jmp .map_scan
.map_scanned:
    test r10d, r10d
    jz .fail
    test r11d, r11d
    jz .fail
    mov rax, [map_key]
    mov [key_after_map], rax

    lea rdx, [msg_map]
    call print_efi

    ; --- AllocatePool()/FreePool() -----------------------------------------
    mov rcx, EFI_LOADER_DATA
    mov rdx, 64
    lea r8, [pool_first]
    call [r12 + EFI_BOOT_SERVICES.AllocatePool]
    test rax, rax
    jnz .fail
    mov rax, [pool_first]
    cmp rax, HEAP_START + 40
    jb .fail
    cmp rax, HEAP_END
    jae .fail

    ; Refresh the key after allocation: a cached key never updates by itself.
    mov qword [rsp + 32], 0
    lea rcx, [map_size]
    mov rdx, [map_buffer]
    lea r8, [map_key]
    lea r9, [desc_size]
    call [r12 + EFI_BOOT_SERVICES.GetMemoryMap]
    test rax, rax
    jnz .fail
    mov rbx, [key_after_map]
    cmp qword [map_key], rbx
    je .fail                        ; allocation must invalidate the old key

    mov rcx, EFI_LOADER_DATA
    mov rdx, [pool_first]
    call [r12 + EFI_BOOT_SERVICES.FreePool]
    test rax, rax
    jnz .fail

    mov rcx, EFI_BOOT_SERVICES_DATA
    mov rdx, 64
    lea r8, [pool_second]
    call [r12 + EFI_BOOT_SERVICES.AllocatePool]
    test rax, rax
    jnz .fail
    mov rax, [pool_second]
    cmp rax, [pool_first]
    jne .fail                       ; the freed block was really reused

    mov rcx, EFI_LOADER_DATA
    mov rdx, [map_buffer]
    call [r12 + EFI_BOOT_SERVICES.FreePool]
    test rax, rax
    jnz .fail
    lea rdx, [msg_pool]
    call print_efi

    ; --- ConIn() -----------------------------------------------------------
    mov r13d, 2000                  ; bounded wait for the host-injected 'a'
.read_key:
    mov rcx, [r15 + EFI_SYSTEM_TABLE.ConIn]
    lea rdx, [input_key]
    call [rcx + EFI_SIMPLE_TEXT_INPUT_PROTOCOL.ReadKeyStroke]
    test rax, rax
    jz .key_ready
    mov rbx, EFI_NOT_READY
    cmp rax, rbx
    jne .fail
    mov rcx, 1000
    call [r12 + EFI_BOOT_SERVICES.Stall]
    dec r13d
    jnz .read_key
    jmp .fail
.key_ready:
    cmp word [input_key + EFI_INPUT_KEY.UnicodeChar], 'a'
    jne .fail
    lea rdx, [msg_conin]
    call print_efi

    ; --- ExitBootServices() with a fresh key -------------------------------
    mov qword [rsp + 32], 0
    mov qword [map_size], 0
    lea rcx, [map_size]
    xor edx, edx
    lea r8, [map_key]
    lea r9, [desc_size]
    call [r12 + EFI_BOOT_SERVICES.GetMemoryMap]
    mov rbx, EFI_BUFFER_TOO_SMALL
    cmp rax, rbx
    jne .fail

    ; Re-allocate the map buffer so the final map comes from owned pool memory.
    mov rcx, EFI_LOADER_DATA
    mov rdx, [map_size]
    lea r8, [map_buffer]
    call [r12 + EFI_BOOT_SERVICES.AllocatePool]
    test rax, rax
    jnz .fail

    lea rcx, [map_size]
    mov rdx, [map_buffer]
    lea r8, [map_key]
    lea r9, [desc_size]
    call [r12 + EFI_BOOT_SERVICES.GetMemoryMap]
    test rax, rax
    jnz .fail

    mov rcx, 1                      ; ImageHandle
    mov rdx, [stale_key]
    call [r12 + EFI_BOOT_SERVICES.ExitBootServices]
    mov rbx, EFI_INVALID_PARAMETER
    cmp rax, rbx
    jne .fail

    mov rcx, 1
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

; RDX = UTF-16 string. RCX = This (ConOut).
print_efi:
    mov rcx, r14
    call [rcx + EFI_SIMPLE_TEXT_OUTPUT_PROTOCOL.OutputString]
    ret

msg_table:
    dw 'R', 'C', 'S', 'M', '6', '4', ' ', 'E', 'F', 'I', ' ', 'T', 'A', 'B', 'L', 'E'
    dw ' ', 'O', 'K', 0x0D, 0x0A, 0
msg_map:
    dw 'E', 'F', 'I', ' ', 'M', 'E', 'M', 'O', 'R', 'Y', ' ', 'M', 'A', 'P', ' ', 'O', 'K'
    dw 0x0D, 0x0A, 0
msg_pool:
    dw 'E', 'F', 'I', ' ', 'P', 'O', 'O', 'L', ' ', 'O', 'K', 0x0D, 0x0A, 0
msg_conin:
    dw 'E', 'F', 'I', ' ', 'C', 'O', 'N', 'I', 'N', ' ', 'O', 'K', 0x0D, 0x0A, 0
msg_services:
    dw 'E', 'F', 'I', ' ', 'B', 'O', 'O', 'T', ' ', 'S', 'E', 'R', 'V', 'I', 'C', 'E', 'S'
    dw ' ', 'O', 'K', 0x0D, 0x0A, 0
msg_ok:
    dw 'U', 'E', 'F', 'I', ' ', 'O', 'S', ' ', 'O', 'K', ' ', '(', 'v', 'i', 'a', ' '
    dw 'R', 'C', 'S', 'M', '6', '4', ')', 0x0D, 0x0A, 0
msg_fail db 'UEFI OS FAIL', 0

    align 8
map_size        dq 0
map_key         dq 0
desc_size       dq 0
stale_key       dq 0
key_after_map   dq 0
query_columns   dq 0
query_rows      dq 0
map_buffer      dq 0
pool_first      dq 0
pool_second     dq 0
input_key       times EFI_INPUT_KEY_size db 0
