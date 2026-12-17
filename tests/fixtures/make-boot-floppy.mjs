// Generates a tiny real-mode guest image used by the host integration tests and
// the browser example. It prints a string to emulated COM1 and to the VGA text
// buffer, then halts. No operating system image is required.
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

export const BOOT_TEXT = 'EOS FORGE BOOT OK\r\n';

export function createBootFloppy() {
	const image = new Uint8Array(1440 * 1024);
	const msg = new TextEncoder().encode(BOOT_TEXT);
	const msgOffset = 0x30;
	const code = [];
	const push = (...bytes) => code.push(...bytes);

	push(0xb8, 0x00, 0x00);       // mov ax, 0
	push(0x8e, 0xd8);             // mov ds, ax
	push(0xb8, 0x00, 0xb8);       // mov ax, 0xb800
	push(0x8e, 0xc0);             // mov es, ax
	push(0x31, 0xff);             // xor di, di
	push(0xbe, 0x7c00 + msgOffset & 0xff, (0x7c00 + msgOffset) >> 8); // mov si, msg
	push(0xb4, 0x1f);             // mov ah, 0x1f (white on blue)

	const loop = code.length;
	push(0xac);                   // lodsb
	push(0x08, 0xc0);             // test al, al
	const jz = code.length;
	push(0x74, 0x00);             // jz done (patched below)
	push(0xba, 0xf8, 0x03);       // mov dx, 0x3f8 (COM1)
	push(0xee);                   // out dx, al
	push(0xab);                   // stosw (AL char, AH attribute)
	push(0xeb, loop - (code.length + 2) & 0xff); // jmp loop

	const done = code.length;
	code[jz + 1] = done - (jz + 2) & 0xff;
	push(0xf4);                   // hlt
	push(0xeb, 0xfd);             // jmp $

	if (code.length > msgOffset) throw new Error('boot code does not fit');
	image.set(code, 0);
	image.set(msg, msgOffset);
	image[510] = 0x55;
	image[511] = 0xaa;
	return image;
}

export const FLOPPY_PATH = fileURLToPath(new URL('./boot.flp', import.meta.url));

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
	await fs.writeFile(FLOPPY_PATH, createBootFloppy());
	console.log(`wrote ${FLOPPY_PATH}`);
}
