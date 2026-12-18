import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { eos, EVENT } from '../eos.js';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const ENGINE = path.join(ROOT, 'build', 'eos-forge.wasm');
const GLUE = path.join(ROOT, 'build', 'eos-forge.cjs');
const QEMU_WASM = path.join(ROOT, 'vendor', 'qemu_wasm', 'qemu-system-x86_64.wasm');
const QEMU_JS = path.join(ROOT, 'vendor', 'qemu_wasm', 'qemu-system-x86_64.js');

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

test('qemu_wasm backend accepts UEFI firmware in config validation', { timeout: 15000 }, async () => {
	// Skip if QEMU WASM artifacts are not yet built.
	try {
		await fs.access(QEMU_WASM);
		await fs.access(QEMU_JS);
	} catch {
		test.skip('qemu_wasm artifacts not built; skipping');
		return;
	}

	const config = {
		version: 1,
		name: 'qemu-uefi-test',
		backend: 'qemu_wasm',
		memory: 256 * 1024 * 1024,
		vga_memory: 8 * 1024 * 1024,
		firmware: 'uefi',
		boot_order: 'cdrom',
		qemu: {
			wasm: QEMU_WASM,
			js: QEMU_JS,
		},
	};

	await withConfig(config, async (configPath) => {
		const errors = [];
		const vm = await eos.load({ config: configPath, engine: ENGINE, glue: GLUE });
		vm.event('error', (event) => errors.push(event.msg));

		await vm.mount('display');
		await vm.run();

		assert.equal(vm.state(), STATE.RUNNING);
		assert.deepEqual(errors, []);

		await vm.stop();
		await vm.destroy();
	});
});
