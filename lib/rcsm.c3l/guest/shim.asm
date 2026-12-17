; RCSM shim — the middle of BIOS <-> RCSM <-> OS.
;
; Runs at 0x0000:0x7E00 after the BIOS boot sector. It builds a spoofed EFI
; system table at 0x0000:0x9000 whose OutputString service is implemented on
; top of BIOS/COM1+VGA, loads the "OS" payload at 0x0000:0xA000 and hands off.
; The payload calls the table instead of using BIOS interrupts.

BITS 16
ORG 0x7E00

EFI_TABLE    equ 0x9000
PAYLOAD_OFF  equ 0xA000
PAYLOAD_SECT equ 9              ; 1-based floppy sector (boot sector is 1)
DRIVE_SAVE   equ 0x7DF0
VGA_CURSOR   equ 0x7DF2

start:
    xor ax, ax
    mov ds, ax
    mov es, ax
    mov ss, ax
    mov sp, 0x7B00
    mov word [VGA_CURSOR], 0

    ; Copy the spoofed EFI_SYSTEM_TABLE into its well-known address.
    mov si, efi_table
    mov di, EFI_TABLE
    mov cx, EFI_TABLE_LEN
    rep movsb

    mov si, msg_shim
    call com_print

    ; Load the OS payload from sector 9 into 0x0000:0xA000.
    mov bx, PAYLOAD_OFF
    mov ah, 0x02
    mov al, 0x01
    mov ch, 0x00
    mov cl, PAYLOAD_SECT
    mov dh, 0x00
    mov dl, [DRIVE_SAVE]
    int 0x13
    jc .disk_error

    ; Hand off to the "OS" at 0x0000:0xA000.
    push word 0x0000
    push word PAYLOAD_OFF
    retf

.disk_error:
    mov si, shim_error_msg
    call com_print
.halt:
    hlt
    jmp .halt

; --- Spoofed EFI Boot Service ------------------------------------------------
; Far-called by the OS: DS:SI = NUL-terminated string. Uses COM1 and VGA text,
; both reachable only through the BIOS machine underneath RCSM.
output_string:
.next:
    lodsb
    test al, al
    jz .done
    mov dx, 0x03F8
    out dx, al

    push es
    push ax
    mov ax, 0xB800
    mov es, ax
    pop ax                      ; restore the character in AL
    mov di, [VGA_CURSOR]
    mov ah, 0x1F                ; white on blue
    stosw
    mov [VGA_CURSOR], di
    pop es
    jmp .next
.done:
    retf

; Near debug print used by the shim itself (not part of the EFI contract).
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

; Layout: 8-byte signature, 2-byte revision, 4-byte far pointer to service.
efi_table:
    db 'RCSM_EFI'
    dw 0x0001
    dw output_string
    dw 0x0000
EFI_TABLE_LEN equ ($ - efi_table)

msg_shim db 'RCSM SHIM OK', 0x0D, 0x0A, 0
shim_error_msg db 'RCSM SHIM READ ERROR', 0
