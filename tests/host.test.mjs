import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { eos, EVENT } from '../js/eos.js';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const ENGINE = path.join(ROOT, 'build', 'eos-forge.wasm');
const GLUE = path.join(ROOT, 'build', 'eos-forge.cjs');
const BIOS = path.join(ROOT, 'vendor', 'v86_64', 'bios', 'seabios.bin');
const VGA_BIOS = path.join(ROOT, 'vendor', 'v86_64', 'bios', 'vgabios.bin');
const FLOPPY_PATH = fileURLToPath(new URL('./fixtures/boot.flp', import.meta.url));
const FS_BASEFS = path.join(ROOT, 'tests', 'fixtures', 'fs', 'basefs.json');
const FS_FILES = path.join(ROOT, 'tests', 'fixtures', 'fs', 'files');
const RCSM_FLP = path.join(ROOT, 'build', 'rcsm.flp');

// Emitted by lib/rcsm.c3l/guest: BIOS loads the shim, which switches to 64-bit
// long mode, publishes an EFI 2.x-shaped table with real E820 map, pool,
// ConOut/ConIn and Boot Services, then hands RCX/RDX to a 64-bit payload that
// calls EFI services instead of BIOS interrupts.
const RCSM64_LM_TEXT = 'RCSM64 LONG MODE OK\r\n';
const RCSM64_EFI_TEXT = 'RCSM64 EFI TABLE OK\r\n';
const RCSM64_MEMORY_MAP_TEXT = 'EFI MEMORY MAP OK\r\n';
const RCSM64_POOL_TEXT = 'EFI POOL OK\r\n';
const RCSM64_CONIN_TEXT = 'EFI CONIN OK\r\n';
const RCSM64_BOOT_SERVICES_TEXT = 'EFI BOOT SERVICES OK\r\n';
const RCSM64_OS_TEXT = 'UEFI OS OK (via RCSM64)\r\n';

// Keep in sync with the `message` label in tests/fixtures/boot.asm.
const BOOT_TEXT = 'EOS FORGE BOOT OK\r\n';
// Keep in sync with tests/fixtures/fs/basefs.json.
const FS_TEXT = 'EOS-FS-OK\n';

// Mirrors the ordinals of MachineState in src/types.c3.
const STATE = Object.freeze({ NEW: 0, READY: 1, RUNNING: 2, PAUSED: 3, STOPPED: 4, ERROR: 5 });

async function withConfig(config, fn) {
	const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'eos-forge-test-'));
	const file = path.join(dir, 'config.json');
	await fs.writeFile(file, JSON.stringify(config));
	try {
		return await fn(file);
	} finally {
		await fs.rm(dir, { recursive: true, force: true });
	}
}

async function waitFor(predicate, timeoutMs = 20000, intervalMs = 25) {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if (predicate()) return;
		await new Promise((resolve) => setTimeout(resolve, intervalMs));
	}
	throw new Error(`condition not met within ${timeoutMs} ms`);
}

test('null backend covers config, events and machine lifecycle', { timeout: 15000 }, async () => {
	const config = {
		version: 1,
		name: 'host-test',
		backend: 'null',
		memory: 32 * 1024 * 1024,
		future_key: true, // must produce a warning from the C3 validator
	};

	await withConfig(config, async (configPath) => {
		const warnings = [];
		const states = [];
		const displays = [];

		const vm = await eos.load({ config: configPath, engine: ENGINE, glue: GLUE });
		vm.event('warning', (event) => warnings.push(event.msg));
		vm.event('state', (event) => states.push(event.code));
		vm.event('display', (event) => displays.push(event.msg));

		assert.equal(vm.state(), STATE.READY);
		assert.equal(await vm.mount('display'), vm);
		assert.equal(displays.length, 1);
		assert.ok(warnings.some((message) => message.includes('unknown configuration key')));

		await vm.run();
		assert.equal(vm.state(), STATE.RUNNING);
		await vm.pause();
		assert.equal(vm.state(), STATE.PAUSED);
		await vm.resume();
		assert.equal(vm.state(), STATE.RUNNING);
		await vm.stop();
		assert.equal(vm.state(), STATE.STOPPED);
		assert.deepEqual(states.slice(-4), [
			STATE.RUNNING, STATE.PAUSED, STATE.RUNNING, STATE.STOPPED,
		]);

		await vm.destroy();
		assert.equal(vm.state(), -1);
	});
});

test('real v86_64 boots a guest and forwards serial output as events', { timeout: 30000 }, async () => {
	const config = {
		version: 1,
		name: 'v86-boot-test',
		backend: 'x86_64',
		memory: 64 * 1024 * 1024,
		vga_memory: 4 * 1024 * 1024,
		bios: BIOS,
		vga_bios: VGA_BIOS,
		boot_order: 'floppy',
		media: [{ type: 'fda', url: FLOPPY_PATH }],
	};

	await withConfig(config, async (configPath) => {
		const serial = [];
		const errors = [];
		const ready = [];

		const vm = await eos.load({ config: configPath, engine: ENGINE, glue: GLUE });
		vm.event('ready', (event) => {
			assert.equal(event.type, EVENT.READY);
			ready.push(event.msg);
		});
		vm.event('error', (event) => errors.push(event.msg));
		vm.event('serial', (event) => {
			assert.equal(event.type, EVENT.SERIAL);
			serial.push(event.msg);
		});

		assert.equal(await vm.mount('display'), vm);
		await vm.run();
		assert.equal(vm.state(), STATE.RUNNING);

		await waitFor(() => serial.join('').includes(BOOT_TEXT));
		assert.equal(ready.length, 1);
		assert.deepEqual(errors, []);

		await vm.stop();
		await vm.destroy();
	});
});

test('BIOS -> RCSM64 long-mode -> UEFI OS chain runs real EFI-style services', { timeout: 30000 }, async () => {
	const config = {
		version: 1,
		name: 'rcsm-chain-test',
		backend: 'x86_64',
		memory: 64 * 1024 * 1024,
		vga_memory: 4 * 1024 * 1024,
		bios: BIOS,
		vga_bios: VGA_BIOS,
		boot_order: 'floppy',
		media: [{ type: 'fda', url: RCSM_FLP }],
	};

	await withConfig(config, async (configPath) => {
		const serial = [];
		const errors = [];
		const vm = await eos.load({ config: configPath, engine: ENGINE, glue: GLUE });
		vm.event('serial', (event) => serial.push(event.msg));
		vm.event('error', (event) => errors.push(event.msg));

		await vm.mount('display');
		await vm.run();
		// Give SeaBIOS time to finish its own keyboard probing, then inject a
		// real scancode for ConIn's ReadKeyStroke() to consume.
		await new Promise((resolve) => setTimeout(resolve, 200));
		await vm.sendText('a');

		await waitFor(() => {
			const output = serial.join('');
			return output.includes(RCSM64_LM_TEXT)
				&& output.includes(RCSM64_EFI_TEXT)
				&& output.includes(RCSM64_MEMORY_MAP_TEXT)
				&& output.includes(RCSM64_POOL_TEXT)
				&& output.includes(RCSM64_CONIN_TEXT)
				&& output.includes(RCSM64_BOOT_SERVICES_TEXT)
				&& output.includes(RCSM64_OS_TEXT);
		});
		assert.deepEqual(errors, []);

		await vm.stop();
		await vm.destroy();
	});
});

test('UEFI firmware is rejected instead of silently falling back to BIOS', async () => {
	const config = {
		version: 1,
		name: 'uefi-test',
		backend: 'x86_64',
		memory: 64 * 1024 * 1024,
		bios: BIOS,
		vga_bios: VGA_BIOS,
		firmware: 'uefi',
	};

	await withConfig(config, async (configPath) => {
		await assert.rejects(
			() => eos.load({ config: configPath, engine: ENGINE, glue: GLUE }),
			/not supported/i,
		);
	});
});

test('JavaScript reads guest filesystem files through v86_64 9p', { timeout: 30000 }, async () => {
	const config = {
		version: 1,
		name: 'fs-test',
		backend: 'x86_64',
		memory: 64 * 1024 * 1024,
		vga_memory: 4 * 1024 * 1024,
		bios: BIOS,
		vga_bios: VGA_BIOS,
		boot_order: 'floppy',
		media: [{ type: 'fda', url: FLOPPY_PATH }],
		filesystem: { basefs: FS_BASEFS, baseurl: FS_FILES },
	};

	await withConfig(config, async (configPath) => {
		const errors = [];
		const vm = await eos.load({ config: configPath, engine: ENGINE, glue: GLUE });
		vm.event('error', (event) => errors.push(event.msg));

		await vm.mount('display');
		await vm.run();

		assert.equal(await vm.fs.readText('/hello.txt'), FS_TEXT);
		assert.deepEqual(
			Array.from(await vm.fs.read('/hello.txt')),
			Array.from(new TextEncoder().encode(FS_TEXT)),
		);
		assert.deepEqual(errors, []);

		await vm.destroy();
	});
});
