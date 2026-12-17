; RCSM64 shim — BIOS -> long mode -> real EFI-style services -> 64-bit payload.
;
; The BIOS still loads this chain in 16-bit real mode. The shim enumerates the
; firmware E820 map, builds an identity-mapped 4-level page table, switches the
; vCPU to 64-bit long mode, and publishes a table whose GetMemoryMap, pool
; allocator and ConOut/ConIn really work. The payload is entered with the UEFI
; RCX/RDX convention and never executes BIOS interrupts itself.

%include "efi64.inc"

BITS 16
ORG 0x7E00

PML4        equ 0x10000
PDPT        equ 0x11000
PD_BASE     equ 0x12000
GDT_BASE    equ 0x17000
EFI_BASE    equ 0x20000
EFI_SEG     equ 0x2000
E820_BUF    equ 0x23000
E820_SEG    equ 0x2300
E820_MAX    equ 64
EFI_MAP_BASE equ 0x26000
EFI_MAP_MAX equ 128
HEAP_BASE   equ 0x28000
HEAP_END    equ 0x2EE00
MAP_COUNT   equ 0x2F100
MAP_KEY     equ 0x2F108
E820_COUNT  equ 0x2F110
BOOT_EXITED equ 0x2F120
SHIFT_STATE equ 0x2F128
PAYLOAD_SEG equ 0x3000
PAYLOAD_OFF equ 0x30000
PAYLOAD_SECT equ 19              ; 1-based floppy sector of the 64-bit payload
PAYLOAD_TRACK equ 0              ; CHS cylinder for sector 19
PAYLOAD_HEAD  equ 1              ; CHS head for sector 19 (18 sectors/track)
PAYLOAD_CHS_SECT equ 1           ; CHS sector for sector 19
PAYLOAD_SECTORS equ 4
STACK_TOP   equ 0x2F000
DRIVE_SAVE  equ 0x7DF0

VGA_TEXT_BASE equ 0xB8000
VGA_COLUMNS   equ 80
VGA_ROWS      equ 25
POOL_MAGIC    equ 0x214B4C424F4F50 ; "POOLBLK!"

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
    mov edi, BOOT_EXITED
    mov dword [edi], 0
    mov edi, SHIFT_STATE
    mov dword [edi], 0
    mov edi, MAP_KEY
    mov dword [edi], 1
    mov dword [edi + 4], 0
    mov edi, E820_COUNT
    mov dword [edi], 0

    ; Ask SeaBIOS for the real firmware memory map. The buffer is above 1 MiB,
    ; so address it through ES=0x2300 rather than DS:DI in segment 0.
    mov ax, E820_SEG
    mov es, ax
    xor di, di
    xor ebx, ebx
    mov ebp, E820_COUNT
.e820_loop:
    cmp dword [ebp], E820_MAX
    jae .e820_done
    mov eax, 0xE820
    mov ecx, 20
    mov edx, 0x534D4150         ; "SMAP"
    int 0x15
    jc .e820_done
    cmp eax, 0x534D4150
    jne .e820_done
    test ecx, ecx
    jz .e820_done
    inc dword [ebp]
    test ebx, ebx
    jz .e820_done
    add di, 20
    jmp .e820_loop
.e820_done:
    xor ax, ax
    mov es, ax

    ; Load the 64-bit payload from sectors 19..22 into 0x0000:0x30000.
    mov bx, 0
    mov ax, PAYLOAD_SEG
    mov es, ax
    mov ah, 0x02
    mov al, PAYLOAD_SECTORS
    mov ch, PAYLOAD_TRACK
    mov cl, PAYLOAD_CHS_SECT
    mov dh, PAYLOAD_HEAD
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

; UEFI uses the Microsoft x64 calling convention: RCX/RDX/R8/R9 are volatile,
; RBX, RBP, RDI, RSI and R12-R15 are callee-saved. The shim's service entry
; points therefore save the nonvolatile registers around their work.
%macro EFI_PROLOGUE 0
    push rbp
    mov rbp, rsp
    push rbx
    push rdi
    push rsi
    push r12
    push r13
    push r14
    push r15
%endmacro

%macro EFI_EPILOGUE 0
    pop r15
    pop r14
    pop r13
    pop r12
    pop rsi
    pop rdi
    pop rbx
    pop rbp
    ret
%endmacro

struc POOL_BLOCK
    .Magic  resq 1
    .Size   resq 1                 ; total bytes, header included
    .Next   resq 1
    .Prev   resq 1
    .Free   resq 1
endstruc

long_start:
    mov ax, 0x10
    mov ds, ax
    mov es, ax
    mov ss, ax
    mov rsp, STACK_TOP
    xor rbp, rbp

    call map_build                 ; E820 -> EFI_MEMORY_DESCRIPTORs + carveouts
    call heap_init                 ; real free-list pool allocator

    ; Announce the switch through the spoofed EFI console, not through INT 10h.
    mov rcx, EFI_BASE + con_out - efi_image
    lea rdx, [rel msg_long_mode]
    call [rcx + EFI_SIMPLE_TEXT_OUTPUT_PROTOCOL.OutputString]

    ; Standard UEFI image entry: RCX = ImageHandle, RDX = SystemTable.
    mov rcx, 1
    mov rdx, EFI_BASE
    jmp PAYLOAD_OFF

; --- EFI memory map ---------------------------------------------------------
; Translate SeaBIOS E820 regions into EFI descriptors, then carve out the
; regions that this shim itself loaded. The result is what GetMemoryMap()
; returns: a non-overlapping, page-aligned snapshot of the firmware map.
map_build:
    push rbp
    mov rbp, rsp
    push rbx
    push r12
    push r13
    push r14
    push r15

    mov qword [MAP_COUNT], 0
    mov qword [MAP_KEY], 1
    mov r14d, [E820_COUNT]
    test r14d, r14d
    jz .fallback

    mov r13, E820_BUF
    xor r12d, r12d
.loop:
    mov eax, [r13 + 16]            ; E820 type
    call map_e820_type             ; EAX = EFI memory type
    mov r15d, eax

    mov eax, [r13 + 0]             ; base low
    mov edx, [r13 + 4]             ; base high
    shl rdx, 32
    or rax, rdx
    mov rbx, rax                   ; RBX = physical start

    mov eax, [r13 + 8]             ; length low
    mov edx, [r13 + 12]            ; length high
    shl rdx, 32
    or rax, rdx
    test rax, rax
    jz .next
    add rax, 4095
    shr rax, 12                    ; RAX = page count

    mov rcx, [MAP_COUNT]
    cmp rcx, EFI_MAP_MAX
    jae .carve
    imul rcx, EFI_MEMORY_DESCRIPTOR_size
    lea rdi, [EFI_MAP_BASE + rcx]
    mov [rdi + EFI_MEMORY_DESCRIPTOR.Type], r15d
    mov dword [rdi + EFI_MEMORY_DESCRIPTOR.Padding], 0
    mov [rdi + EFI_MEMORY_DESCRIPTOR.PhysicalStart], rbx
    mov qword [rdi + EFI_MEMORY_DESCRIPTOR.VirtualStart], 0
    mov [rdi + EFI_MEMORY_DESCRIPTOR.NumberOfPages], rax
    cmp r15d, EFI_RESERVED_MEMORY_TYPE
    je .uc
    cmp r15d, EFI_ACPI_MEMORY_NVS
    je .uc
    mov rax, EFI_MEMORY_WB
    jmp .store_attr
.uc:
    mov rax, EFI_MEMORY_UC
.store_attr:
    mov [rdi + EFI_MEMORY_DESCRIPTOR.Attribute], rax
    inc qword [MAP_COUNT]

.next:
    add r13, 20
    inc r12d
    cmp r12d, [E820_COUNT]
    jb .loop
    jmp .carve

.fallback:
    ; E820 should always work under SeaBIOS. Keep the old static map as a
    ; safety net so a failed INT 15h cannot leave GetMemoryMap() empty.
    mov rsi, EFI_BASE + memory_descriptors - efi_image
    mov rdi, EFI_MAP_BASE
    mov ecx, 5 * EFI_MEMORY_DESCRIPTOR_size
    rep movsb
    mov qword [MAP_COUNT], 5

.carve:
    mov rdi, 0x7000
    mov rsi, 0x9F000
    mov r8d, EFI_BOOT_SERVICES_DATA
    call map_carve                 ; boot sector + shim

    mov rdi, 0x10000
    mov rsi, 0x18000
    mov r8d, EFI_BOOT_SERVICES_DATA
    call map_carve                 ; page tables + GDT

    mov rdi, 0x20000
    mov rsi, 0x22000
    mov r8d, EFI_BOOT_SERVICES_DATA
    call map_carve                 ; EFI tables

    mov rdi, 0x22000
    mov rsi, 0x2F200
    mov r8d, EFI_BOOT_SERVICES_DATA
    call map_carve                 ; pool heap + stack + state

    mov rdi, 0x30000
    mov rsi, 0x32000
    mov r8d, EFI_LOADER_DATA
    call map_carve                 ; 64-bit payload

    mov rax, [MAP_COUNT]
    inc rax
    mov [MAP_KEY], rax

    pop r15
    pop r14
    pop r13
    pop r12
    pop rbx
    pop rbp
    ret

map_e820_type:
    cmp eax, 1
    je .conventional
    cmp eax, 3
    je .acpi
    cmp eax, 4
    je .nvs
    mov eax, EFI_RESERVED_MEMORY_TYPE
    ret
.conventional:
    mov eax, EFI_CONVENTIONAL_MEMORY
    ret
.acpi:
    mov eax, EFI_ACPI_RECLAIM_MEMORY
    ret
.nvs:
    mov eax, EFI_ACPI_MEMORY_NVS
    ret

; Split the descriptor containing RDI (must be page-aligned) into two.
map_split_at:
    push rbp
    mov rbp, rsp
    push rbx
    push r12
    push r13
    push r14
    push r15

    mov r15, rdi                   ; split address
    xor r12d, r12d
.loop:
    cmp r12d, [MAP_COUNT]
    jae .done
    mov rax, r12
    imul rax, EFI_MEMORY_DESCRIPTOR_size
    lea r13, [EFI_MAP_BASE + rax]
    mov rbx, [r13 + EFI_MEMORY_DESCRIPTOR.PhysicalStart]
    mov rax, [r13 + EFI_MEMORY_DESCRIPTOR.NumberOfPages]
    shl rax, 12
    lea r14, [rbx + rax]           ; descriptor end
    cmp r15, rbx
    jbe .next
    cmp r15, r14
    jae .next

    ; Save the original descriptor before shifting the array right.
    mov r8, [r13 + 0]              ; Type + Padding
    mov r9, rbx                    ; PhysicalStart
    mov r10, [r13 + EFI_MEMORY_DESCRIPTOR.VirtualStart]
    mov r11, [r13 + EFI_MEMORY_DESCRIPTOR.NumberOfPages]
    mov rcx, [r13 + EFI_MEMORY_DESCRIPTOR.Attribute]
    mov rbx, r15
    sub rbx, r9
    shr rbx, 12                    ; pages before the split

    mov eax, [MAP_COUNT]
    dec eax
.shift:
    cmp eax, r12d
    jbe .shift_done
    mov rdi, rax
    imul rdi, EFI_MEMORY_DESCRIPTOR_size
    add rdi, EFI_MAP_BASE
    lea rsi, [rdi + EFI_MEMORY_DESCRIPTOR_size]
    mov rdx, [rdi + 0]
    mov [rsi + 0], rdx
    mov rdx, [rdi + 8]
    mov [rsi + 8], rdx
    mov rdx, [rdi + 16]
    mov [rsi + 16], rdx
    mov rdx, [rdi + 24]
    mov [rsi + 24], rdx
    mov rdx, [rdi + 32]
    mov [rsi + 32], rdx
    dec eax
    jmp .shift
.shift_done:
    mov [r13 + 0], r8
    mov [r13 + EFI_MEMORY_DESCRIPTOR.PhysicalStart], r9
    mov [r13 + EFI_MEMORY_DESCRIPTOR.VirtualStart], r10
    mov [r13 + EFI_MEMORY_DESCRIPTOR.NumberOfPages], rbx
    mov [r13 + EFI_MEMORY_DESCRIPTOR.Attribute], rcx

    lea rdx, [r13 + EFI_MEMORY_DESCRIPTOR_size]
    mov [rdx + 0], r8
    mov [rdx + EFI_MEMORY_DESCRIPTOR.PhysicalStart], r15
    mov [rdx + EFI_MEMORY_DESCRIPTOR.VirtualStart], r10
    mov rax, r11
    sub rax, rbx
    mov [rdx + EFI_MEMORY_DESCRIPTOR.NumberOfPages], rax
    mov [rdx + EFI_MEMORY_DESCRIPTOR.Attribute], rcx
    inc qword [MAP_COUNT]
    jmp .done

.next:
    inc r12d
    jmp .loop
.done:
    pop r15
    pop r14
    pop r13
    pop r12
    pop rbx
    pop rbp
    ret

; Change the type/attributes of every descriptor fully inside [RDI, RSI).
map_carve:
    push rbp
    mov rbp, rsp
    push rbx
    push r12
    push r13
    push r14
    push r15

    mov r14, rdi                   ; start
    mov r15, rsi                   ; end
    mov r13d, r8d                  ; EFI memory type

    mov rdi, r14
    call map_split_at
    mov rdi, r15
    call map_split_at

    xor r12d, r12d
.loop:
    cmp r12d, [MAP_COUNT]
    jae .done
    mov rax, r12
    imul rax, EFI_MEMORY_DESCRIPTOR_size
    lea rdx, [EFI_MAP_BASE + rax]
    mov rbx, [rdx + EFI_MEMORY_DESCRIPTOR.PhysicalStart]
    cmp rbx, r14
    jb .next
    cmp rbx, r15
    jae .next
    mov [rdx + EFI_MEMORY_DESCRIPTOR.Type], r13d
    cmp r13d, EFI_RESERVED_MEMORY_TYPE
    je .uc
    cmp r13d, EFI_ACPI_MEMORY_NVS
    je .uc
    mov rax, EFI_MEMORY_WB
    jmp .store
.uc:
    mov rax, EFI_MEMORY_UC
.store:
    mov [rdx + EFI_MEMORY_DESCRIPTOR.Attribute], rax
.next:
    inc r12d
    jmp .loop
.done:
    pop r15
    pop r14
    pop r13
    pop r12
    pop rbx
    pop rbp
    ret

; --- Pool allocator ---------------------------------------------------------
heap_init:
    mov rax, POOL_MAGIC
    mov qword [HEAP_BASE + POOL_BLOCK.Magic], rax
    mov qword [HEAP_BASE + POOL_BLOCK.Size], HEAP_END - HEAP_BASE
    mov qword [HEAP_BASE + POOL_BLOCK.Next], 0
    mov qword [HEAP_BASE + POOL_BLOCK.Prev], 0
    mov qword [HEAP_BASE + POOL_BLOCK.Free], 1
    ret

; RCX=MemoryType, RDX=Size, R8=&Buffer.
bs_allocate_pool:
    EFI_PROLOGUE
    cmp rcx, EFI_LOADER_DATA
    je .type_ok
    cmp rcx, EFI_BOOT_SERVICES_DATA
    je .type_ok
    cmp rcx, EFI_CONVENTIONAL_MEMORY
    je .type_ok
    jmp .invalid
.type_ok:
    test r8, r8
    jz .invalid
    test rdx, rdx
    jz .invalid
    cmp qword [BOOT_EXITED], 0
    jne .unsupported

    mov rax, rdx
    add rax, 7
    and rax, ~7
    add rax, POOL_BLOCK_size       ; RAX = bytes needed including header
    mov rbx, rax
    mov rsi, HEAP_BASE
.find:
    test rsi, rsi
    jz .no_resources
    cmp qword [rsi + POOL_BLOCK.Free], 0
    je .next_block
    cmp qword [rsi + POOL_BLOCK.Size], rbx
    jb .next_block

    ; Split the free block if the remainder can hold another header + 8 bytes.
    mov rax, [rsi + POOL_BLOCK.Size]
    sub rax, rbx
    cmp rax, POOL_BLOCK_size + 8
    jb .use_whole
    mov rcx, rsi
    add rcx, rbx
    mov r10, POOL_MAGIC
    mov qword [rcx + POOL_BLOCK.Magic], r10
    mov qword [rcx + POOL_BLOCK.Size], rax
    mov qword [rcx + POOL_BLOCK.Free], 1
    mov qword [rcx + POOL_BLOCK.Prev], rsi
    mov rdx, [rsi + POOL_BLOCK.Next]
    mov qword [rcx + POOL_BLOCK.Next], rdx
    test rdx, rdx
    jz .linked
    mov qword [rdx + POOL_BLOCK.Prev], rcx
.linked:
    mov qword [rsi + POOL_BLOCK.Next], rcx
    mov qword [rsi + POOL_BLOCK.Size], rbx
.use_whole:
    mov qword [rsi + POOL_BLOCK.Free], 0
    lea rax, [rsi + POOL_BLOCK_size]
    mov [r8], rax
    inc qword [MAP_KEY]            ; pool state changed: stale map keys now fail
    xor eax, eax
    EFI_EPILOGUE
.next_block:
    mov rsi, [rsi + POOL_BLOCK.Next]
    jmp .find
.no_resources:
    mov rax, EFI_OUT_OF_RESOURCES
    EFI_EPILOGUE
.invalid:
    mov rax, EFI_INVALID_PARAMETER
    EFI_EPILOGUE
.unsupported:
    mov rax, EFI_UNSUPPORTED
    EFI_EPILOGUE

; RCX=MemoryType, RDX=Buffer.
bs_free_pool:
    EFI_PROLOGUE
    test rdx, rdx
    jz .invalid
    cmp rdx, HEAP_BASE + POOL_BLOCK_size
    jb .invalid
    cmp rdx, HEAP_END
    jae .invalid
    cmp qword [BOOT_EXITED], 0
    jne .unsupported
    lea rbx, [rdx - POOL_BLOCK_size]
    mov r10, POOL_MAGIC
    cmp qword [rbx + POOL_BLOCK.Magic], r10
    jne .invalid
    cmp qword [rbx + POOL_BLOCK.Free], 0
    jne .invalid
    mov qword [rbx + POOL_BLOCK.Free], 1

.coalesce_next:
    mov rcx, [rbx + POOL_BLOCK.Next]
    test rcx, rcx
    jz .coalesce_prev
    cmp qword [rcx + POOL_BLOCK.Free], 0
    je .coalesce_prev
    mov rax, [rcx + POOL_BLOCK.Size]
    add [rbx + POOL_BLOCK.Size], rax
    mov rax, [rcx + POOL_BLOCK.Next]
    mov [rbx + POOL_BLOCK.Next], rax
    test rax, rax
    jz .coalesce_prev
    mov qword [rax + POOL_BLOCK.Prev], rbx
.coalesce_prev:
    mov rcx, [rbx + POOL_BLOCK.Prev]
    test rcx, rcx
    jz .done
    cmp qword [rcx + POOL_BLOCK.Free], 0
    je .done
    mov rax, [rbx + POOL_BLOCK.Size]
    add [rcx + POOL_BLOCK.Size], rax
    mov rax, [rbx + POOL_BLOCK.Next]
    mov [rcx + POOL_BLOCK.Next], rax
    test rax, rax
    jz .done
    mov qword [rax + POOL_BLOCK.Prev], rcx
.done:
    inc qword [MAP_KEY]
    xor eax, eax
    EFI_EPILOGUE
.invalid:
    mov rax, EFI_INVALID_PARAMETER
    EFI_EPILOGUE
.unsupported:
    mov rax, EFI_UNSUPPORTED
    EFI_EPILOGUE

; RCX=&MemoryMapSize, RDX=MemoryMap, R8=&MapKey, R9=&DescriptorSize,
; [rbp+48]=&MemoryMapVersion.
bs_get_memory_map:
    EFI_PROLOGUE
    test rcx, rcx
    jz .invalid
    test r8, r8
    jz .invalid
    test r9, r9
    jz .invalid
    cmp qword [BOOT_EXITED], 0
    jne .unsupported

    ; MemoryMapVersion is optional in UEFI; write it only when supplied.
    mov rax, [rbp + 48]
    test rax, rax
    jz .version_done
    mov dword [rax], 1
.version_done:
    mov rax, [MAP_KEY]
    mov [r8], rax
    mov qword [r9], EFI_MEMORY_DESCRIPTOR_size
    mov rax, [MAP_COUNT]
    imul rax, EFI_MEMORY_DESCRIPTOR_size
    mov r10, rax
    cmp [rcx], r10
    jb .too_small
    test rdx, rdx
    jz .too_small

    mov [rcx], r10
    mov rsi, EFI_MAP_BASE
    mov rdi, rdx
    mov rcx, r10
    rep movsb
    xor eax, eax
    EFI_EPILOGUE
.too_small:
    mov [rcx], r10
    mov rax, EFI_BUFFER_TOO_SMALL
    EFI_EPILOGUE
.invalid:
    mov rax, EFI_INVALID_PARAMETER
    EFI_EPILOGUE
.unsupported:
    mov rax, EFI_UNSUPPORTED
    EFI_EPILOGUE

; RCX=ImageHandle, RDX=MapKey. Boot services really stop here.
bs_exit_boot_services:
    EFI_PROLOGUE
    cmp qword [BOOT_EXITED], 0
    jne .unsupported
    cmp rdx, [MAP_KEY]
    jne .stale
    mov qword [BOOT_EXITED], 1
    xor eax, eax
    EFI_EPILOGUE
.stale:
    mov rax, EFI_INVALID_PARAMETER
    EFI_EPILOGUE
.unsupported:
    mov rax, EFI_UNSUPPORTED
    EFI_EPILOGUE

; RCX=Guid, RDX=Registration (ignored), R8=&Interface.
bs_locate_protocol:
    EFI_PROLOGUE
    test rcx, rcx
    jz .invalid
    test r8, r8
    jz .invalid
    mov rsi, rcx
    mov rdi, EFI_BASE + con_in_guid - efi_image
    call guid_eq16
    test al, al
    jnz .found_con_in
    mov rsi, rcx
    mov rdi, EFI_BASE + con_out_guid - efi_image
    call guid_eq16
    test al, al
    jnz .found_con_out
    mov rax, EFI_NOT_FOUND
    EFI_EPILOGUE
.found_con_in:
    mov rax, EFI_BASE + con_in - efi_image
    mov [r8], rax
    xor eax, eax
    EFI_EPILOGUE
.found_con_out:
    mov rax, EFI_BASE + con_out - efi_image
    mov [r8], rax
    xor eax, eax
    EFI_EPILOGUE
.invalid:
    mov rax, EFI_INVALID_PARAMETER
    EFI_EPILOGUE

guid_eq16:
    mov ecx, 16
    repe cmpsb
    sete al
    movzx eax, al
    ret

; RCX=Microseconds. Use PIT channel 2 in one-shot mode 0 and poll its output
; on port 0x61 bit 5. No interrupts or IDT are needed in the 64-bit payload.
bs_stall:
    EFI_PROLOGUE
    mov rbx, rcx                   ; remaining microseconds
.loop:
    test rbx, rbx
    jz .done
    mov rax, rbx
    imul rax, 1193
    xor rdx, rdx
    mov r15, 1000
    div r15
    test rax, rax
    jnz .ticks_ok
    inc rax
.ticks_ok:
    cmp rax, 65535
    jbe .ticks_ok2
    mov rax, 65535
.ticks_ok2:
    mov r14, rax                   ; ticks in this slice
    mov r11, rax
    mov dx, 0x43
    mov al, 0xB0                   ; channel 2, low/high, mode 0, binary
    out dx, al
    mov dx, 0x42
    mov al, r11b
    out dx, al
    shr r11, 8
    mov al, r11b
    out dx, al

    ; Port 0x61 bit 5 goes high when the one-shot counter reaches zero.
    mov r15, 0x00100000            ; bounded poll, in case PIT is unavailable
.poll:
    in al, 0x61
    test al, 0x20
    jnz .slice_done
    dec r15
    jnz .poll

.slice_done:
    ; Account for the elapsed slice so very long stalls really do stall for
    ; the requested number of microseconds, not just one PIT reload.
    mov rax, r14
    imul rax, 1000
    xor rdx, rdx
    mov r15, 1193
    div r15
    test rax, rax
    jnz .subtract
    inc rax
.subtract:
    cmp rax, rbx
    jb .subtract_ok
    mov rax, rbx
.subtract_ok:
    sub rbx, rax
    jmp .loop
.done:
    xor eax, eax
    EFI_EPILOGUE

bs_stub:
    xor eax, eax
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
    EFI_PROLOGUE
    mov rdi, rcx
    mov rsi, rdx
    mov rcx, r8
    cld
    rep movsb
    xor eax, eax
    EFI_EPILOGUE

; RCX=dest, RDX=byte, R8=length.
bs_set_mem:
    EFI_PROLOGUE
    mov rdi, rcx
    mov eax, edx
    mov rcx, r8
    rep stosb
    xor eax, eax
    EFI_EPILOGUE

; --- EFI_SIMPLE_TEXT_OUTPUT_PROTOCOL ---------------------------------------
; The Mode pointer lives in the protocol itself, so all console state stays
; in the published EFI table instead of a hidden global variable.
con_out_clear_impl:
    mov eax, [r12 + EFI_SIMPLE_TEXT_OUTPUT_MODE.Attribute]
    and eax, 0xFF
    shl eax, 8
    or eax, 0x20
    mov rdi, VGA_TEXT_BASE
    mov ecx, VGA_COLUMNS * VGA_ROWS
    rep stosd
    mov dword [r12 + EFI_SIMPLE_TEXT_OUTPUT_MODE.CursorColumn], 0
    mov dword [r12 + EFI_SIMPLE_TEXT_OUTPUT_MODE.CursorRow], 0
    ret

con_out_scroll_impl:
    mov rsi, VGA_TEXT_BASE + VGA_COLUMNS * 2
    mov rdi, VGA_TEXT_BASE
    mov ecx, (VGA_ROWS - 1) * VGA_COLUMNS
    rep movsw
    mov eax, [r12 + EFI_SIMPLE_TEXT_OUTPUT_MODE.Attribute]
    and eax, 0xFF
    shl eax, 8
    or eax, 0x20
    mov rdi, VGA_TEXT_BASE + (VGA_ROWS - 1) * VGA_COLUMNS * 2
    mov ecx, VGA_COLUMNS
    rep stosw
    ret

; R12 = mode pointer, AX = UTF-16 code unit.
con_out_write_char:
    cmp ax, 0x0D
    je .cr
    cmp ax, 0x0A
    je .lf
    cmp ax, 0x20
    jb .done
    cmp ax, 0x7E
    ja .done

    mov edx, eax
    and edx, 0xFF
    mov ecx, [r12 + EFI_SIMPLE_TEXT_OUTPUT_MODE.Attribute]
    and ecx, 0xFF
    shl ecx, 8
    or edx, ecx

    mov eax, [r12 + EFI_SIMPLE_TEXT_OUTPUT_MODE.CursorRow]
    imul eax, VGA_COLUMNS
    add eax, [r12 + EFI_SIMPLE_TEXT_OUTPUT_MODE.CursorColumn]
    shl eax, 1
    lea rdi, [VGA_TEXT_BASE + rax]
    mov [rdi], dx

    mov eax, [r12 + EFI_SIMPLE_TEXT_OUTPUT_MODE.CursorColumn]
    inc eax
    cmp eax, VGA_COLUMNS
    jb .set_column
    xor eax, eax
    mov edx, [r12 + EFI_SIMPLE_TEXT_OUTPUT_MODE.CursorRow]
    inc edx
    cmp edx, VGA_ROWS
    jb .set_row
    call con_out_scroll_impl
    mov edx, VGA_ROWS - 1
.set_row:
    mov [r12 + EFI_SIMPLE_TEXT_OUTPUT_MODE.CursorRow], edx
.set_column:
    mov [r12 + EFI_SIMPLE_TEXT_OUTPUT_MODE.CursorColumn], eax
    ret
.cr:
    mov dword [r12 + EFI_SIMPLE_TEXT_OUTPUT_MODE.CursorColumn], 0
    ret
.lf:
    mov eax, [r12 + EFI_SIMPLE_TEXT_OUTPUT_MODE.CursorRow]
    inc eax
    cmp eax, VGA_ROWS
    jb .set_row2
    call con_out_scroll_impl
    mov eax, VGA_ROWS - 1
.set_row2:
    mov [r12 + EFI_SIMPLE_TEXT_OUTPUT_MODE.CursorRow], eax
    ret
.done:
    ret

; RCX=This, RDX=ExtendedVerification.
con_out_reset:
    EFI_PROLOGUE
    mov r12, [rcx + EFI_SIMPLE_TEXT_OUTPUT_PROTOCOL.Mode]
    mov dword [r12 + EFI_SIMPLE_TEXT_OUTPUT_MODE.MaxMode], 1
    mov dword [r12 + EFI_SIMPLE_TEXT_OUTPUT_MODE.Mode], 0
    mov dword [r12 + EFI_SIMPLE_TEXT_OUTPUT_MODE.CursorVisible], 1
    mov dword [r12 + EFI_SIMPLE_TEXT_OUTPUT_MODE.Attribute], 0x1F
    mov dword [r12 + EFI_SIMPLE_TEXT_OUTPUT_MODE.Active], 1
    call con_out_clear_impl
    xor eax, eax
    EFI_EPILOGUE

; RCX=This, RDX=CHAR16*.
con_out_output_string:
    EFI_PROLOGUE
    test rdx, rdx
    jz .invalid
    mov r12, [rcx + EFI_SIMPLE_TEXT_OUTPUT_PROTOCOL.Mode]
    mov rsi, rdx
.next_char:
    mov ax, [rsi]
    add rsi, 2
    test ax, ax
    jz .done
    mov bx, ax
    cmp bx, 0x7F
    jbe .serial
    mov bx, '?'
.serial:
    mov dx, 0x03F8
    mov al, bl
    out dx, al
    call con_out_write_char
    jmp .next_char
.done:
    xor eax, eax
    EFI_EPILOGUE
.invalid:
    mov rax, EFI_INVALID_PARAMETER
    EFI_EPILOGUE

; RCX=This, RDX=CHAR16*.
con_out_test_string:
    EFI_PROLOGUE
    test rdx, rdx
    jz .invalid
    mov rsi, rdx
.next:
    mov ax, [rsi]
    add rsi, 2
    test ax, ax
    jz .ok
    cmp ax, 0x0D
    je .next
    cmp ax, 0x0A
    je .next
    cmp ax, 0x20
    jb .unsupported
    cmp ax, 0x7E
    ja .unsupported
    jmp .next
.ok:
    xor eax, eax
    EFI_EPILOGUE
.unsupported:
    mov rax, EFI_UNSUPPORTED
    EFI_EPILOGUE
.invalid:
    mov rax, EFI_INVALID_PARAMETER
    EFI_EPILOGUE

; RCX=This, RDX=ModeNumber, R8=&Columns, R9=&Rows.
con_out_query_mode:
    EFI_PROLOGUE
    test r8, r8
    jz .invalid
    test r9, r9
    jz .invalid
    cmp rdx, 0
    jne .invalid
    mov qword [r8], VGA_COLUMNS
    mov qword [r9], VGA_ROWS
    xor eax, eax
    EFI_EPILOGUE
.invalid:
    mov rax, EFI_INVALID_PARAMETER
    EFI_EPILOGUE

; RCX=This, RDX=ModeNumber.
con_out_set_mode:
    EFI_PROLOGUE
    cmp rdx, 0
    jne .invalid
    mov r12, [rcx + EFI_SIMPLE_TEXT_OUTPUT_PROTOCOL.Mode]
    mov dword [r12 + EFI_SIMPLE_TEXT_OUTPUT_MODE.Mode], 0
    or dword [r12 + EFI_SIMPLE_TEXT_OUTPUT_MODE.Active], 1
    call con_out_clear_impl
    xor eax, eax
    EFI_EPILOGUE
.invalid:
    mov rax, EFI_INVALID_PARAMETER
    EFI_EPILOGUE

; RCX=This, RDX=&ModeNumber.
con_out_get_mode:
    EFI_PROLOGUE
    test rdx, rdx
    jz .invalid
    mov r12, [rcx + EFI_SIMPLE_TEXT_OUTPUT_PROTOCOL.Mode]
    mov eax, [r12 + EFI_SIMPLE_TEXT_OUTPUT_MODE.Mode]
    mov [rdx], eax
    xor eax, eax
    EFI_EPILOGUE
.invalid:
    mov rax, EFI_INVALID_PARAMETER
    EFI_EPILOGUE

; RCX=This, RDX=Attribute.
con_out_set_attribute:
    EFI_PROLOGUE
    cmp rdx, 0xFF
    ja .invalid
    mov r12, [rcx + EFI_SIMPLE_TEXT_OUTPUT_PROTOCOL.Mode]
    mov [r12 + EFI_SIMPLE_TEXT_OUTPUT_MODE.Attribute], edx
    xor eax, eax
    EFI_EPILOGUE
.invalid:
    mov rax, EFI_INVALID_PARAMETER
    EFI_EPILOGUE

; RCX=This.
con_out_clear_screen:
    EFI_PROLOGUE
    mov r12, [rcx + EFI_SIMPLE_TEXT_OUTPUT_PROTOCOL.Mode]
    call con_out_clear_impl
    xor eax, eax
    EFI_EPILOGUE

; RCX=This, RDX=Column, R8=Row.
con_out_set_cursor_position:
    EFI_PROLOGUE
    cmp rdx, VGA_COLUMNS
    jae .invalid
    cmp r8, VGA_ROWS
    jae .invalid
    mov r12, [rcx + EFI_SIMPLE_TEXT_OUTPUT_PROTOCOL.Mode]
    mov [r12 + EFI_SIMPLE_TEXT_OUTPUT_MODE.CursorColumn], edx
    mov [r12 + EFI_SIMPLE_TEXT_OUTPUT_MODE.CursorRow], r8d
    xor eax, eax
    EFI_EPILOGUE
.invalid:
    mov rax, EFI_INVALID_PARAMETER
    EFI_EPILOGUE

; RCX=This, RDX=Visible.
con_out_enable_cursor:
    EFI_PROLOGUE
    mov r12, [rcx + EFI_SIMPLE_TEXT_OUTPUT_PROTOCOL.Mode]
    mov [r12 + EFI_SIMPLE_TEXT_OUTPUT_MODE.CursorVisible], edx
    xor eax, eax
    EFI_EPILOGUE

; --- EFI_SIMPLE_TEXT_INPUT_PROTOCOL ----------------------------------------
; v86_64 delivers PS/2 scancodes to port 0x60 and sets bit 0 of port 0x64,
; even while guest interrupts are disabled. ConIn polls those ports directly.

; Returns AL=1 when a byte is available, AL=0 on timeout.
con_in_wait_byte:
    mov ecx, 0x00020000
.loop:
    mov dx, 0x64
    in al, dx
    test al, 1
    jnz .ready
    dec ecx
    jnz .loop
    xor eax, eax
    ret
.ready:
    mov eax, 1
    ret

con_in_ret_none:
    xor eax, eax
    xor edx, edx
    ret

con_in_ret_char:
    movzx eax, dl
    xor edx, edx
    ret

con_in_ret_scan:
    xor eax, eax
    movzx edx, dl
    ret

; EAX=scancode in R12D -> AX=UnicodeChar, DX=EFI scan code.
con_in_decode_set1:
    mov eax, r12d
    test al, 0x80
    jnz .release
    cmp al, 0x2A
    je .shift_press
    cmp al, 0x36
    je .shift_press
    cmp al, 0x01
    je .esc
    cmp al, 0x0E
    je .backspace
    cmp al, 0x0F
    je .tab
    cmp al, 0x1C
    je .enter
    cmp al, 0x39
    je .space
    cmp al, 0x02
    jb .none
    cmp al, 0x0B
    ja .letters
    sub eax, 0x02
    mov edx, eax
    mov rax, [SHIFT_STATE]
    and rax, 1
    jz .digit_plain
    mov dl, [scan_digits_shift + rdx]
    jmp con_in_ret_char
.digit_plain:
    mov dl, [scan_digits_plain + rdx]
    jmp con_in_ret_char
.letters:
    cmp al, 0x1E
    jb .punct
    cmp al, 0x30
    ja .punct
    mov edx, eax
    sub dl, 0x1E
    add dl, 'A'
    test qword [SHIFT_STATE], 1
    jnz con_in_ret_char
    add dl, 0x20
    jmp con_in_ret_char
.punct:
    cmp al, 0x0C
    je .minus
    cmp al, 0x0D
    je .equal
    cmp al, 0x1A
    je .lbracket
    cmp al, 0x1B
    je .rbracket
    cmp al, 0x27
    je .semicolon
    cmp al, 0x28
    je .quote
    cmp al, 0x29
    je .grave
    cmp al, 0x33
    je .comma
    cmp al, 0x34
    je .period
    cmp al, 0x35
    je .slash
    jmp .none
.minus:
    mov dl, '-'
    test qword [SHIFT_STATE], 1
    jz con_in_ret_char
    mov dl, '_'
    jmp con_in_ret_char
.equal:
    mov dl, '='
    test qword [SHIFT_STATE], 1
    jz con_in_ret_char
    mov dl, '+'
    jmp con_in_ret_char
.lbracket:
    mov dl, '['
    test qword [SHIFT_STATE], 1
    jz con_in_ret_char
    mov dl, '{'
    jmp con_in_ret_char
.rbracket:
    mov dl, ']'
    test qword [SHIFT_STATE], 1
    jz con_in_ret_char
    mov dl, '}'
    jmp con_in_ret_char
.semicolon:
    mov dl, ';'
    test qword [SHIFT_STATE], 1
    jz con_in_ret_char
    mov dl, ':'
    jmp con_in_ret_char
.quote:
    mov dl, 0x27
    test qword [SHIFT_STATE], 1
    jz con_in_ret_char
    mov dl, 0x22
    jmp con_in_ret_char
.grave:
    mov dl, '`'
    test qword [SHIFT_STATE], 1
    jz con_in_ret_char
    mov dl, '~'
    jmp con_in_ret_char
.comma:
    mov dl, ','
    test qword [SHIFT_STATE], 1
    jz con_in_ret_char
    mov dl, '<'
    jmp con_in_ret_char
.period:
    mov dl, '.'
    test qword [SHIFT_STATE], 1
    jz con_in_ret_char
    mov dl, '>'
    jmp con_in_ret_char
.slash:
    mov dl, '/'
    test qword [SHIFT_STATE], 1
    jz con_in_ret_char
    mov dl, '?'
    jmp con_in_ret_char
.esc:
    mov dl, EFI_SCAN_ESC
    jmp con_in_ret_scan
.backspace:
    mov dl, 0x08
    jmp con_in_ret_char
.tab:
    mov dl, 0x09
    jmp con_in_ret_char
.enter:
    mov dl, 0x0D
    jmp con_in_ret_char
.space:
    mov dl, ' '
    jmp con_in_ret_char
.shift_press:
    or qword [SHIFT_STATE], 1
    jmp con_in_ret_none
.release:
    and al, 0x7F
    cmp al, 0x2A
    je .shift_release
    cmp al, 0x36
    je .shift_release
    jmp con_in_ret_none
.shift_release:
    and qword [SHIFT_STATE], ~1
    jmp con_in_ret_none
.none:
    jmp con_in_ret_none

con_in_decode_e0:
    mov eax, r12d
    test al, 0x80
    jnz con_in_ret_none
    cmp al, 0x48
    je .up
    cmp al, 0x50
    je .down
    cmp al, 0x4D
    je .right
    cmp al, 0x4B
    je .left
    cmp al, 0x47
    je .home
    cmp al, 0x4F
    je .end
    cmp al, 0x52
    je .insert
    cmp al, 0x53
    je .delete
    cmp al, 0x49
    je .page_up
    cmp al, 0x51
    je .page_down
    jmp con_in_ret_none
.up:
    mov dl, EFI_SCAN_UP
    jmp con_in_ret_scan
.down:
    mov dl, EFI_SCAN_DOWN
    jmp con_in_ret_scan
.right:
    mov dl, EFI_SCAN_RIGHT
    jmp con_in_ret_scan
.left:
    mov dl, EFI_SCAN_LEFT
    jmp con_in_ret_scan
.home:
    mov dl, EFI_SCAN_HOME
    jmp con_in_ret_scan
.end:
    mov dl, EFI_SCAN_END
    jmp con_in_ret_scan
.insert:
    mov dl, EFI_SCAN_INSERT
    jmp con_in_ret_scan
.delete:
    mov dl, EFI_SCAN_DELETE
    jmp con_in_ret_scan
.page_up:
    mov dl, EFI_SCAN_PAGE_UP
    jmp con_in_ret_scan
.page_down:
    mov dl, EFI_SCAN_PAGE_DOWN
    jmp con_in_ret_scan

; RCX=This, RDX=ExtendedVerification.
con_in_reset:
    EFI_PROLOGUE
    mov qword [SHIFT_STATE], 0
    mov ecx, 256
.drain:
    test ecx, ecx
    jz .done
    mov dx, 0x64
    in al, dx
    test al, 1
    jz .done
    mov dx, 0x60
    in al, dx
    dec ecx
    jmp .drain
.done:
    xor eax, eax
    EFI_EPILOGUE

; RCX=This, RDX=EFI_INPUT_KEY*.
con_in_read_key_stroke:
    EFI_PROLOGUE
    test rdx, rdx
    jz .invalid
    mov rbx, rdx
    mov word [rbx + EFI_INPUT_KEY.UnicodeChar], 0
    mov word [rbx + EFI_INPUT_KEY.ScanCode], 0
.read_again:
    call con_in_wait_byte
    test eax, eax
    jz .not_ready
    xor eax, eax
    in al, 0x60
    mov r12d, eax
    cmp r12d, 0xE0
    jne .decode_set1
    call con_in_wait_byte
    test eax, eax
    jz .not_ready
    xor eax, eax
    in al, 0x60
    mov r12d, eax
    call con_in_decode_e0
    jmp .store
.decode_set1:
    call con_in_decode_set1
    test ax, ax
    jnz .store
    test dx, dx
    jnz .store
    jmp .read_again              ; skip modifier-only scancodes
.store:
    mov [rbx + EFI_INPUT_KEY.UnicodeChar], ax
    mov [rbx + EFI_INPUT_KEY.ScanCode], dx
    xor eax, eax
    EFI_EPILOGUE
.not_ready:
    mov rax, EFI_NOT_READY
    EFI_EPILOGUE
.invalid:
    mov rax, EFI_INVALID_PARAMETER
    EFI_EPILOGUE

; RCX=This. A blocking convenience wrapper: this shim does not implement the
; full event database that standard WaitForEvent() would signal.
con_in_wait_for_key:
    EFI_PROLOGUE
    call con_in_wait_byte
    test eax, eax
    jz .not_ready
    xor eax, eax
    EFI_EPILOGUE
.not_ready:
    mov rax, EFI_NOT_READY
    EFI_EPILOGUE

msg_long_mode dw 'R', 'C', 'S', 'M', '6', '4', ' ', 'L', 'O', 'N', 'G', ' '
              dw 'M', 'O', 'D', 'E', ' ', 'O', 'K', 0x0D, 0x0A, 0
msg_e820      dw 'R', 'C', 'S', 'M', '6', '4', ' ', 'E', '8', '2', '0', ' '
              dw 'O', 'K', 0x0D, 0x0A, 0

scan_digits_plain db '1234567890'
scan_digits_shift db '!@#$%^&*()'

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
    dq  1                                       ; ConsoleInHandle
    dq  EFI_BASE + con_in - efi_image           ; ConIn
    dq  1                                       ; ConsoleOutHandle
    dq  EFI_BASE + con_out - efi_image          ; ConOut
    dq  1                                       ; StandardErrorHandle
    dq  EFI_BASE + con_out - efi_image          ; StdErr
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

con_in:
    dq  con_in_reset                 ; Reset
    dq  con_in_read_key_stroke       ; ReadKeyStroke
    dq  con_in_wait_for_key          ; WaitForKey

con_out:
    dq  con_out_reset                ; Reset
    dq  con_out_output_string        ; OutputString
    dq  con_out_test_string          ; TestString
    dq  con_out_query_mode           ; QueryMode
    dq  con_out_set_mode             ; SetMode
    dq  con_out_get_mode             ; GetMode
    dq  con_out_set_attribute        ; SetAttribute
    dq  con_out_clear_screen         ; ClearScreen
    dq  con_out_set_cursor_position  ; SetCursorPosition
    dq  con_out_enable_cursor        ; EnableCursor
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

; Fallback map used only if INT 15h/E820 fails. Five real descriptors,
; 40 bytes each.
memory_descriptors:
    dd EFI_RESERVED_MEMORY_TYPE
    dd 0
    dq 0
    dq 0
    dq 0x9F
    dq 0

    dd EFI_CONVENTIONAL_MEMORY
    dd 0
    dq 0x9F000
    dq 0
    dq 0x61
    dq 0

    dd EFI_BOOT_SERVICES_DATA
    dd 0
    dq 0x100000
    dq 0
    dq 0x100
    dq 0

    dd EFI_LOADER_DATA
    dd 0
    dq 0x200000
    dq 0
    dq 0x200
    dq 0

    dd EFI_CONVENTIONAL_MEMORY
    dd 0
    dq 0x400000
    dq 0
    dq 0x3C00
    dq 0

; EFI_SIMPLE_TEXT_INPUT_PROTOCOL_GUID = 3871773B-7B28-4F1A-A1B8-9F1E3F8C74B6
con_in_guid:
    db 0x3B, 0x77, 0x71, 0x38, 0x28, 0x7B, 0x1A, 0x4F
    db 0xA1, 0xB8, 0x9F, 0x1E, 0x3F, 0x8C, 0x74, 0xB6

; EFI_SIMPLE_TEXT_OUTPUT_PROTOCOL_GUID = E9A4F03C-2A3C-4F4D-A0F0-526F820F920F
con_out_guid:
    db 0x3C, 0xF0, 0xA4, 0xE9, 0x3C, 0x2A, 0x4D, 0x4F
    db 0xA0, 0xF0, 0x52, 0x6F, 0x82, 0x0F, 0x92, 0x0F

efi_image_end:
