import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { eos } from '../eos.js';
import { capturedConfig } from './fixtures/capturing-qemu-module.mjs';
import { SERIAL_BURST } from './fixtures/serial-burst-qemu-module.mjs';
import { attachStats, resetAttachStats } from './fixtures/slow-attach-qemu-module.mjs';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const ENGINE = path.join(ROOT, 'build', 'eos-forge.wasm');
const GLUE = path.join(ROOT, 'build', 'eos-forge.cjs');
const MOCK_MODULE = pathToFileURL(path.join(ROOT, 'tests', 'fixtures', 'mock-qemu-module.mjs')).href;
const REAL_MODULE = pathToFileURL(path.join(ROOT, 'js', 'qemu-wasm-module.js')).href;
const CAPTURING_FACTORY = pathToFileURL(path.join(ROOT, 'tests', 'fixtures', 'capturing-qemu-module.mjs')).href;
const SERIAL_BURST_MODULE = pathToFileURL(path.join(ROOT, 'tests', 'fixtures', 'serial-burst-qemu-module.mjs')).href;
const SLOW_ATTACH_MODULE = pathToFileURL(path.join(ROOT, 'tests', 'fixtures', 'slow-attach-qemu-module.mjs')).href;

// Mirrors the ordinals of MachineState in src/types.c3.
const STATE = Object.freeze({ NEW: 0, READY: 1, RUNNING: 2, PAUSED: 3, STOPPED: 4, ERROR: 5 });

function baseConfig(overrides = {}) {
	return {
		version: 1,
		name: 'host-test',
		memory: 32 * 1024 * 1024,
		qemu_wasm: 'qemu-system-x86_64.wasm',
		qemu_js: 'qemu-system-x86_64.js',
		...overrides,
	};
}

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

async function loadMock(configPath) {
	return eos.load({
		config: configPath,
		engine: ENGINE,
		glue: GLUE,
		qemu: { module: MOCK_MODULE },
	});
}

test('config validation warns on unknown keys (including removed backend)', async () => {
	// `backend` was removed: QEMU WASM is the only backend, so the key is now
	// reported as unknown just like any other stray setting.
	const config = baseConfig({
		backend: 'null',
		future_key: true,
	});

	await withConfig(config, async (configPath) => {
		const warnings = [];
		const vm = await loadMock(configPath);
		vm.event('warning', (event) => warnings.push(event.msg));

		assert.equal(vm.state(), STATE.READY);
		assert.equal(await vm.mount('display'), vm);
		// The core parses the config during validation and again on create,
		// so each unknown key is reported twice.
		assert.equal(warnings.filter((msg) => msg.includes('unknown configuration key')).length, 4);

		await vm.destroy();
		assert.equal(vm.state(), -1);
	});
});

test('QEMU-only config and full machine lifecycle via mock backend', async () => {
	const config = baseConfig({
		name: 'qemu-lifecycle-test',
		boot_order: 'cdrom',
		firmware: 'uefi',
		vga_memory: 8 * 1024 * 1024,
		kernel: 'bzImage',
		cmdline: 'console=ttyS0 root=/dev/vda',
		media: [{ type: 'hda', url: 'rootfs.bin' }],
		bios: 'bios-256k.bin',
		vga_bios: 'vgabios-stdvga.bin',
	});

	await withConfig(config, async (configPath) => {
		const errors = [];
		const states = [];
		const boots = [];
		const vm = await loadMock(configPath);
		vm.event('error', (event) => errors.push(event.msg));
		vm.event('state', (event) => states.push(event.code));
		vm.event('boot', (event) => boots.push(event.msg));

		await vm.run();
		assert.equal(vm.state(), STATE.RUNNING);
		await vm.pause();
		assert.equal(vm.state(), STATE.PAUSED);
		await vm.resume();
		assert.equal(vm.state(), STATE.RUNNING);
		await vm.stop();
		assert.equal(vm.state(), STATE.STOPPED);

		assert.deepEqual(errors, []);
		assert.ok(boots.length >= 1, 'expected a boot event');
		assert.ok(states.includes(STATE.RUNNING));
		assert.ok(states.includes(STATE.PAUSED));
		assert.ok(states.includes(STATE.STOPPED));

		await vm.destroy();
		assert.equal(vm.state(), -1);
	});
});

test('configs missing QEMU WASM artifact paths are accepted (host supplies defaults)', async () => {
	const missingWasm = baseConfig();
	delete missingWasm.qemu_wasm;
	await withConfig(missingWasm, async (configPath) => {
		const vm = await loadMock(configPath);
		assert.equal(vm.state(), STATE.READY);
		await vm.destroy();
	});

	const missingJs = baseConfig();
	delete missingJs.qemu_js;
	await withConfig(missingJs, async (configPath) => {
		const vm = await loadMock(configPath);
		assert.equal(vm.state(), STATE.READY);
		await vm.destroy();
	});
});

test('vm.sendText forwards host input through the QEMU wrapper into the PTY', async () => {
	// Real QemuMachine + real Emscripten host glue path; only the WASM factory
	// is replaced by a capture double that records Module.pty.
	const config = baseConfig();
	await withConfig(config, async (configPath) => {
		const vm = await eos.load({
			config: configPath,
			engine: ENGINE,
			glue: GLUE,
			qemu: {
				module: REAL_MODULE,
				js: CAPTURING_FACTORY,
				wasm: 'https://forge.example/machine/qemu.wasm',
				worker: 'https://forge.example/machine/qemu.worker.js',
			},
		});
		await vm.run();
		const pty = capturedConfig().pty;
		let wakeups = 0;
		const waiter = pty.onReadable(() => { wakeups++; });
		try {
			vm.sendText('ver\r');
			assert.equal(wakeups, 1, 'host input must wake the guest read');
			assert.equal(new TextDecoder().decode(pty.read(64)), 'ver\r');
		} finally {
			waiter.dispose();
			await vm.destroy();
		}
	});
});

test('input typed while the backend attaches is queued and run() is single-flight', async () => {
	resetAttachStats();
	await withConfig(baseConfig(), async (configPath) => {
		const vm = await eos.load({
			config: configPath,
			engine: ENGINE,
			glue: GLUE,
			qemu: { module: SLOW_ATTACH_MODULE },
		});
		// Before run() there is no emulator and no attach in progress.
		assert.throws(() => vm.sendText('x'), /emulator is not running/);

		const first = vm.run();
		// The core flips to RUNNING inside run(), while the slow QEMU module
		// is still importing and initializing, so state.emu is not ready yet.
		while (vm.state() !== STATE.RUNNING) await new Promise((resolve) => setImmediate(resolve));
		vm.sendText('ver\r');
		vm.sendText(Uint8Array.from([0x0d]));
		const second = vm.run();

		await Promise.all([first, second]);
		assert.equal(attachStats().instances, 1, 'concurrent run() must attach one emulator');
		assert.deepEqual(attachStats().inputs, ['ver\r', '\r'], 'input queued during attach must flush in order');
		assert.equal(vm.state(), STATE.RUNNING);

		vm.sendText('after\r');
		assert.deepEqual(attachStats().inputs, ['ver\r', '\r', 'after\r']);
		await vm.destroy();
	});
});

test('invalid firmware and invalid boot order are rejected', async () => {
	await withConfig(baseConfig({ firmware: 'xen' }), async (configPath) => {
		await assert.rejects(loadMock(configPath), /firmware must be auto, bios or uefi/);
	});
	await withConfig(baseConfig({ boot_order: 'tape' }), async (configPath) => {
		await assert.rejects(loadMock(configPath), /boot_order must be auto, floppy, cdrom or hdd/);
	});
});

test('a serial boot burst larger than the core ring is delivered without drops', async () => {
	assert.ok(SERIAL_BURST.length > 128, 'burst must exceed the core event ring size');
	await withConfig(baseConfig(), async (configPath) => {
		const vm = await eos.load({
			config: configPath,
			engine: ENGINE,
			glue: GLUE,
			qemu: { module: SERIAL_BURST_MODULE },
		});
		const received = [];
		vm.on('serial', (event) => received.push(event.message));
		await vm.run();
		try {
			assert.equal(received.length, SERIAL_BURST.length);
			assert.equal(received.join(''), SERIAL_BURST);
		} finally {
			await vm.destroy();
		}
	});
});
