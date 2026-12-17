; EOS Forge reverse-CSM boot sector.
;
; The real BIOS loads this sector at 0x7C00. It loads the RCSM shim from the
; following floppy sectors and jumps to it. Only BIOS INT 13h is used here.

BITS 16
ORG 0x7C00

SHIM_LOAD_OFF equ 0x7E00
SHIM_SECTORS  equ 16             ; sectors 2..17: real-mode loader + 64-bit EFI shim
DRIVE_SAVE    equ 0x7DF0

start:
    xor ax, ax
    mov ds, ax
    mov ss, ax
    mov sp, 0x7B00              ; stack below the boot sector
    mov [DRIVE_SAVE], dl        ; BIOS boot drive

    ; Read sectors 2..17 into 0x0000:0x7E00 (RCSM64 shim).
    mov bx, SHIM_LOAD_OFF
    mov es, ax
    mov ah, 0x02
    mov al, SHIM_SECTORS
    mov ch, 0x00
    mov cl, 0x02
    mov dh, 0x00
    mov dl, [DRIVE_SAVE]
    int 0x13
    jc .disk_error

    ; Far jump to 0x0000:0x7E00.
    push word 0x0000
    push word SHIM_LOAD_OFF
    retf

.disk_error:
    mov si, boot_error_msg
    call com_print
.halt:
    hlt
    jmp .halt

; DS:SI = NUL-terminated string.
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

boot_error_msg db 'RCSM BOOT READ ERROR', 0

times 510-($-$$) db 0
dw 0xAA55
