import { pathToFileURL, fileURLToPath } from 'node:url';
import path from 'node:path';
import { createRequire } from 'node:module';
import QemuMachine from './js/qemu-wasm-module.js';

// Node requires a filesystem path for workers; browsers use URLs.
const require = createRequire(import.meta.url);
const workerThreads = require('worker_threads');
const OriginalWorker = workerThreads.Worker;
workerThreads.Worker = class extends OriginalWorker {
	constructor(url, options) {
		super(url instanceof URL || String(url).startsWith('file:') ? fileURLToPath(url) : url, options);
	}
};

const root = process.cwd();
const smokeVendor = 'C:/Users/SzymonIzdebski/Documents/qemu-smoke-vendor';
const base = 'http://127.0.0.1:8099/vendor/qemu_wasm/';

// The Python server runs in WSL, so Windows Node cannot reach it. Serve the
// asset URLs from disk instead.
const realFetch = globalThis.fetch;
globalThis.fetch = async (url) => {
	if (typeof url === 'string' && url.startsWith(base)) {
		const file = path.join(root, 'vendor/qemu_wasm', url.slice(base.length));
		const bytes = await (await import('node:fs/promises')).readFile(file);
		return new Response(bytes, { status: 200 });
	}
	return realFetch(url);
};
const jsUrl = pathToFileURL(path.join(smokeVendor, 'qemu-system-x86_64.js')).href;
const wasmUrl = pathToFileURL(path.join(smokeVendor, 'qemu-system-x86_64.wasm')).href;

class DebugQemuMachine extends QemuMachine {
	async _prepareAssets() {
		const result = await super._prepareAssets();
		console.log('[smoke] QEMU argv:', JSON.stringify(result.args));
		return result;
	}
}

const emu = new DebugQemuMachine({
	qemuJsUrl: jsUrl,
	qemuWasmUrl: wasmUrl,
	memory_size: 128 * 1024 * 1024,
	bios: { url: base + 'pc-bios/bios-256k.bin' },
	vga_bios: { url: base + 'pc-bios/vgabios-stdvga.bin' },
	boot_order: 'auto',
	kernel: { url: base + 'guest/bzImage' },
	cmdline: 'earlyprintk=ttyS0,115200n8 console=ttyS0,115200n8 root=/dev/vda rootwait ro loglevel=7 noapic notsc clocksource=acpi_pm',
	media: [{ type: 'hda', url: base + 'guest/rootfs.bin' }],
});

let bytes = 0;
emu.add_listener('serial0-output-byte', (b) => {
	bytes++;
	process.stdout.write(String.fromCharCode(b & 0xff));
});
emu.add_listener('error', (e) => console.error('\n[ERROR EVENT]', e));
emu.add_listener('download-error', (e) => console.error('\n[DOWNLOAD ERROR]', e));

console.log('[smoke] init...');
await emu.init();
console.log('\n[smoke] initialized; run...');
await emu.run();
console.log('\n[smoke] running; collecting output for 25s (bytes:', bytes, ')');
await new Promise((r) => setTimeout(r, 25000));
console.log('\n[smoke] total serial bytes:', bytes);
process.exit(0);
