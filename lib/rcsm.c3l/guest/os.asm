; "OS" payload for the reverse-CSM end-to-end test.
;
; It never executes INT 10h / INT 13h / INT 16h. It looks up the spoofed EFI
; table at 0x0000:0x9000, verifies its signature and calls OutputString through
; the far pointer in that table. From its point of view it is running on UEFI;
; in reality the call lands in the RCSM shim, which uses the BIOS underneath.

BITS 16
ORG 0xA000

EFI_TABLE equ 0x9000

start:
    xor ax, ax
    mov ds, ax
    mov es, ax
    mov ss, ax
    mov sp, 0x8E00              ; below the EFI table, never overwrites it

    ; Verify the spoofed EFI_SYSTEM_TABLE signature.
    mov si, efi_signature
    mov di, EFI_TABLE
    mov cx, 8
    repe cmpsb
    jne .no_efi

    ; DS:SI = message; far-call [ES:0x000A] from the table. The table lives at
    ; linear 0x9000, so ES must be 0x0900 (not 0) when reading its pointer.
    mov si, msg_os
    mov ax, 0x0900
    mov es, ax
    call far [es:0x000A]
.halt:
    hlt
    jmp .halt

.no_efi:
    mov si, msg_no_efi
    call .print_local
    jmp .halt

; Last-resort BIOS-free fallback: COM1 only, used only when no table exists.
.print_local:
.next:
    lodsb
    test al, al
    jz .done
    mov dx, 0x03F8
    out dx, al
    jmp .next
.done:
    ret

efi_signature db 'RCSM_EFI'
msg_os        db 'EFI OS OK (via RCSM)', 0x0D, 0x0A, 0
msg_no_efi    db 'NO EFI TABLE', 0
