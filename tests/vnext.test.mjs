import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import vm from 'node:vm';
import { pathToFileURL } from 'node:url';
import { validateJsonSchema } from './fixtures/mini-json-schema.mjs';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const DIST = path.join(ROOT, 'dist');

function fileURLToPath(url) {
	return decodeURIComponent(url.pathname).replace(/^\/([A-Za-z]:)/, '$1');
}

async function serve(dir) {
	const server = http.createServer(async (req, res) => {
		const file = path.join(dir, decodeURIComponent(req.url.split('?')[0]));
		try {
			const data = await fs.readFile(file);
			res.setHeader('Content-Type', file.endsWith('.json') ? 'application/json' : 'application/octet-stream');
			res.end(data);
		} catch {
			res.statusCode = 404;
			res.end('not found');
		}
	});
	await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
	return { server, url: `http://127.0.0.1:${server.address().port}` };
}

const VALID_MANIFEST = {
	schema: 'forge-manifest/v1',
	name: 'vnext-test',
	memory: 128 * 1024 * 1024,
	firmware: 'uefi',
	uefi: { backend: 'u-boot', rom: '/machine/firmware/u-boot.rom' },
	kernel: '/machine/firmware/shellx64-bzimage.bin',
	display: { width: 1024, height: 768, depth: 32, backend: 'sdl' },
	input: { backend: 'sdl', keyboard: 'sdl', mouse: 'sdl' },
};

let Forge;
test('/forge.js loads vnext.js as the Web Worker manager and exposes the vnext contract', async () => {
	const source = await fs.readFile(path.join(DIST, 'forge.js'), 'utf8');
	assert.match(source, /from '\.\/vnext\.js'/, 'forge.js must load vnext.js');
	const workerLib = await fs.readFile(path.join(DIST, 'vnext.js'), 'utf8');
	assert.match(workerLib, /Web Worker management library/);

	const mod = await import(pathToFileURL(path.join(DIST, 'forge.js')).href);
	Forge = mod.default;
	assert.equal(typeof Forge.create, 'function');
	assert.equal(typeof Forge.validateManifest, 'function');
	assert.equal(typeof Forge.registerBackend, 'function');
	assert.equal(typeof Forge.backends, 'function');
	assert.equal(Forge.version, '2.0.0-vnext');
	assert.equal(Forge.engines, undefined, 'Q3: legacy engines removed');
	assert.equal(Forge.validateSystem, undefined, 'Q3: legacy validateSystem removed');
	assert.equal(typeof Forge.errors.ForgeManifestError, 'function');
	assert.equal(typeof Forge.errors.ForgeWorkerError, 'function');
	assert.equal(typeof globalThis.ForgeVNext.create, 'function');
	assert.equal(globalThis.Forge, Forge);
});

test('/forge.global.js is a valid classic script with bundled vnext worker manager', async () => {
	const code = await fs.readFile(path.join(DIST, 'forge.global.js'), 'utf8');
	const sandbox = { console, setTimeout, clearTimeout, queueMicrotask, fetch, URL, TextDecoder, AbortController };
	sandbox.globalThis = sandbox;
	sandbox.window = sandbox;
	vm.runInNewContext(code, sandbox, { filename: 'forge.global.js' });
	assert.equal(typeof sandbox.Forge.create, 'function');
	assert.equal(typeof sandbox.ForgeVNext.create, 'function');
});

test('validateManifest accepts object and URL forms and rejects legacy fields', async () => {
	const valid = Forge.validateManifest(VALID_MANIFEST);
	assert.equal(valid.valid, true, valid.errors.join('; '));
	assert.equal(valid.value.display.backend, 'sdl');
	assert.equal(valid.value.input.backend, 'sdl');

	const legacy = Forge.validateManifest({ ...VALID_MANIFEST, schema: 'forge-system/v1', engine: 'qemu-wasm' });
	assert.equal(legacy.valid, false);
	assert.match(legacy.errors[0], /forge-system\/v1/);

	const withEngine = Forge.validateManifest({ ...VALID_MANIFEST, engine: 'qemu-wasm' });
	assert.equal(withEngine.valid, false);
	assert.match(withEngine.errors[0], /engine/);

	const withSystem = Forge.validateManifest({ ...VALID_MANIFEST, system: 'x' });
	assert.equal(withSystem.valid, false);
	assert.match(withSystem.errors[0], /system/);

	const unsafe = Forge.validateManifest({ ...VALID_MANIFEST, kernel: 'javascript:alert(1)' });
	assert.equal(unsafe.valid, false);
	assert.match(unsafe.errors[0], /http: or https:/);

	const dir = await fs.mkdtemp(path.join(process.env.TEMP || '/tmp', 'forge-vnext-'));
	await fs.writeFile(path.join(dir, 'm.json'), JSON.stringify(VALID_MANIFEST));
	const srv = await serve(dir);
	try {
		const vm1 = await Forge.create({ manifest: `${srv.url}/m.json` });
		assert.equal(vm1.manifest().name, 'vnext-test');
		assert.equal(vm1.state(), 'new');
		await vm1.destroy();
	} finally {
		srv.server.close();
		await fs.rm(dir, { recursive: true, force: true });
	}
});

test('validateManifest rejects removed OVMF backend and pflash fields with migration error', async () => {
	const migration = /OVMF backend removed; use firmware:"uefi" with uefi\.rom/;
	const cases = [
		['backend ovmf', { ...VALID_MANIFEST, uefi: { backend: 'ovmf', rom: '/machine/firmware/u-boot.rom' } }],
		['uefi.code and uefi.vars', { ...VALID_MANIFEST, uefi: { code: '/machine/firmware/OVMF_CODE.fd', vars: '/machine/firmware/OVMF_VARS.fd' } }],
		['uefi.code with rom', { ...VALID_MANIFEST, uefi: { backend: 'u-boot', rom: '/machine/firmware/u-boot.rom', code: '/machine/firmware/OVMF_CODE.fd' } }],
		['uefi.vars with rom', { ...VALID_MANIFEST, uefi: { backend: 'u-boot', rom: '/machine/firmware/u-boot.rom', vars: '/machine/firmware/OVMF_VARS.fd' } }],
		['top-level ovmfCode and ovmfVars', { ...VALID_MANIFEST, ovmfCode: '/machine/firmware/OVMF_CODE.fd', ovmfVars: '/machine/firmware/OVMF_VARS.fd' }],
		['top-level ovmfCode', { ...VALID_MANIFEST, ovmfCode: '/machine/firmware/OVMF_CODE.fd' }],
	];
	for (const [label, manifest] of cases) {
		const result = Forge.validateManifest(manifest);
		assert.equal(result.valid, false, label);
		assert.ok(result.errors.every((error) => migration.test(error)), `${label}: ${result.errors.join('; ')}`);
	}

	const missingRom = Forge.validateManifest({ ...VALID_MANIFEST, uefi: { backend: 'u-boot' } });
	assert.equal(missingRom.valid, false);
	assert.match(missingRom.errors[0], /uefi\.rom/);
	assert.match(missingRom.errors[0], migration);

	const missingUefi = Forge.validateManifest({ ...VALID_MANIFEST, uefi: undefined });
	assert.equal(missingUefi.valid, false);
	assert.match(missingUefi.errors[0], /uefi\.rom/);

	const badBackend = Forge.validateManifest({ ...VALID_MANIFEST, uefi: { backend: 'tianocore', rom: '/machine/firmware/u-boot.rom' } });
	assert.equal(badBackend.valid, false);
	assert.match(badBackend.errors[0], /u-boot/);

	for (const manifest of cases.map(([, value]) => value)) {
		await assert.rejects(Forge.create({ manifest }), migration);
	}
	await assert.rejects(
		Forge.create({ manifest: { ...VALID_MANIFEST, uefi: { backend: 'u-boot' } } }),
		migration,
	);
});

test('manifest schema drops OVMF fields and requires uefi.rom for firmware uefi', async () => {
	for (const rel of ['systems/manifest.schema.json', path.join('dist', 'systems', 'manifest.schema.json')]) {
		const schema = JSON.parse(await fs.readFile(path.join(ROOT, rel), 'utf8'));
		assert.deepEqual(schema.properties.uefi.properties.backend, { enum: ['u-boot'] }, `${rel}: backend enum`);
		assert.equal(schema.properties.uefi.properties.code, undefined, `${rel}: uefi.code`);
		assert.equal(schema.properties.uefi.properties.vars, undefined, `${rel}: uefi.vars`);
		assert.equal(schema.properties.ovmfCode, undefined, `${rel}: ovmfCode`);
		assert.equal(schema.properties.ovmfVars, undefined, `${rel}: ovmfVars`);
		assert.equal(schema.properties.uefi.properties.rom?.type, 'string', `${rel}: uefi.rom`);
		const uefiRule = schema.allOf.find((rule) => rule.if?.properties?.firmware?.const === 'uefi');
		assert.ok(uefiRule, `${rel}: uefi firmware rule`);
		assert.deepEqual(uefiRule.then.required, ['uefi'], `${rel}: uefi required`);
		assert.deepEqual(uefiRule.then.properties.uefi.required, ['rom'], `${rel}: uefi.rom required`);
		const templateRule = schema.allOf.find((rule) => rule.if?.not?.anyOf !== undefined);
		assert.ok(templateRule, `${rel}: unbootable template rule`);
		assert.deepEqual(templateRule.then.required, ['name'], `${rel}: template name required`);
		assert.equal(templateRule.then.properties.name.pattern, '-template$', `${rel}: template name pattern`);
	}
});

test('unbootable *-template manifests are exempt from boot source in validateManifest but rejected by create', async () => {
	const template = {
		schema: 'forge-manifest/v1',
		name: 'demo-template',
		memory: 128 * 1024 * 1024,
		firmware: 'bios',
		media: [],
	};
	const validated = Forge.validateManifest(template);
	assert.equal(validated.valid, true, validated.errors.join('; '));
	const schema = JSON.parse(await fs.readFile(path.join(ROOT, 'systems', 'manifest.schema.json'), 'utf8'));
	assert.equal(validateJsonSchema(schema, template).valid, true);
	await assert.rejects(
		Forge.create({ manifest: template }),
		/Manifest "demo-template" is an unbootable template and cannot be started; copy it, add a boot source, and remove the "-template" suffix from name/,
	);

	const ordinary = { ...template, name: 'demo' };
	const rejected = Forge.validateManifest(ordinary);
	assert.equal(rejected.valid, false);
	assert.match(rejected.errors[0], /only unbootable templates named "\*-template" are exempt/);
	const schemaResult = validateJsonSchema(schema, ordinary);
	assert.equal(schemaResult.valid, false);
	assert.ok(schemaResult.errors.some((error) => /name/.test(error)), schemaResult.errors.join('; '));
	await assert.rejects(Forge.create({ manifest: ordinary }), /needs a boot source/);

	const flag = { ...template, template: true };
	assert.equal(Forge.validateManifest(flag).valid, false);
	assert.equal(validateJsonSchema(schema, flag).valid, false);
	const dotted = { ...template, name: 'demo-template.txt' };
	assert.equal(Forge.validateManifest(dotted).valid, false);
	assert.equal(validateJsonSchema(schema, dotted).valid, false);

	// Any real boot source makes a non-template manifest valid.
	for (const bootable of [
		{ ...ordinary, kernel: '/machine/guest/bzImage' },
		{ ...ordinary, media: [{ type: 'hda', url: '/machine/guest/rootfs.bin' }] },
		{ ...ordinary, firmware: 'uefi', uefi: { backend: 'u-boot', rom: '/machine/firmware/u-boot.rom' } },
	]) {
		assert.equal(Forge.validateManifest(bootable).valid, true);
		assert.equal(validateJsonSchema(schema, bootable).valid, true);
	}
});

test('runtime defaults to vnext; every other value is rejected clearly', async () => {
	const vm1 = await Forge.create({ manifest: VALID_MANIFEST });
	assert.equal(vm1.runtime.info().runtime, 'vnext');
	assert.equal(vm1.runtime.info().execution, 'worker');
	await vm1.destroy();

	await assert.rejects(
		Forge.create({ manifest: VALID_MANIFEST, runtime: 'legacy' }),
		/Unsupported runtime "legacy"\. Only "vnext" is supported/,
	);
	await assert.rejects(
		Forge.create({ system: '/systems/efi-shell.json' }),
		/options\.system is removed/,
	);
	await assert.rejects(
		Forge.create({ manifest: VALID_MANIFEST, qemuModule: '/machine/qemu.js' }),
		/qemuModule and options\.engineFactory are removed/,
	);
});

test('ForgeVM exposes manifest(), serial.send(), reset() UNSUPPORTED and catch-all on("")', async () => {
	const vm1 = await Forge.create({ manifest: VALID_MANIFEST });
	assert.equal(typeof vm1.manifest, 'function');
	assert.equal(vm1.system, undefined, 'Q12: vm.system() removed');
	assert.equal(vm1.sendKey, undefined, 'Q9: sendKey removed');
	assert.equal(vm1.input, undefined, 'Q9: vm.input removed');
	assert.deepEqual(vm1.serial.capabilities, { text: true, route: 'serial-pty' });
	assert.equal(typeof vm1.serial.send, 'function');
	await assert.rejects(vm1.reset(), (err) => err.code === 'FORGE_RESET_UNSUPPORTED');

	const all = [];
	const star = [];
	const off = vm1.on('', (event) => all.push(event.name));
	vm1.on('*', (event) => star.push(event.name));
	vm1.emit('warning', 'hello');
	vm1.emit('serial', 'data');
	assert.deepEqual(all, ['warning', 'serial']);
	assert.deepEqual(star, ['warning', 'serial']);
	off();
	vm1.emit('warning', 'again');
	assert.deepEqual(all, ['warning', 'serial']);
	await vm1.destroy();
});

test('start() without a mounted canvas warns "no display found" and does not block', async () => {
	const events = [];
	const vm1 = await Forge.create({ manifest: VALID_MANIFEST });
	vm1.on('', (event) => events.push({ name: event.name, message: event.message }));
	// No Worker in Node => start() fails at worker creation, but the Q8 warning
	// is emitted before worker creation, proving canvas is optional.
	await assert.rejects(vm1.start(), /Web Worker is not available/);
	assert.ok(events.some((e) => e.name === 'warning' && /no display found/.test(e.message)), JSON.stringify(events));
	await vm1.destroy();
});

test('registerBackend can narrow manifest display/input intent (Q11)', async () => {
	Forge.registerBackend({
		type: 'serial-only',
		apiVersion: 1,
		capabilities: { display: ['none'], input: { keyboard: false, mouse: false } },
		create: async () => ({}),
	});
	assert.ok(Forge.backends().includes('serial-only'));
	await assert.rejects(
		Forge.create({ manifest: VALID_MANIFEST, backend: { type: 'serial-only' } }),
		/does not support display\.backend "sdl"/,
	);
	const headless = {
		...VALID_MANIFEST,
		display: { width: 1024, height: 768, depth: 32, backend: 'none' },
		input: { backend: 'none', keyboard: 'none', mouse: 'none' },
	};
	const vm1 = await Forge.create({ manifest: headless, backend: { type: 'serial-only' } });
	assert.equal(vm1.manifest().display.backend, 'none');
	await vm1.destroy();
});

test('worker RPC transfers OffscreenCanvas, delivers serial.send and bounds event floods', async () => {
	const rpc = [];
	const workerUrl = 'http://127.0.0.1/mock-vnext.worker.js';
	const originalWorker = globalThis.Worker;
	class MockWorker {
		constructor(url) { this.url = url; }
		postMessage(msg, transfer) {
			rpc.push({ msg, transfer });
			if (msg.type === 'rpc' && msg.method === 'start') {
				this.onmessage?.({ data: { type: 'event', seq: 1, name: 'state', message: 'running' } });
				this.onmessage?.({ data: { type: 'rpc-result', id: msg.id, ok: true, result: { started: true } } });
			} else if (msg.type === 'rpc') {
				this.onmessage?.({ data: { type: 'rpc-result', id: msg.id, ok: true, result: {} } });
			}
		}
		terminate() {}
	}
	globalThis.Worker = MockWorker;
	try {
		const vm1 = await Forge.create({ manifest: VALID_MANIFEST, workerUrl });
		const warnings = [];
		vm1.on('warning', (e) => warnings.push(e.message));
		const offscreen = { width: 1024, height: 768, getContext: () => ({ fillRect() {} }) };
		const canvas = { tagName: 'CANVAS', transferControlToOffscreen: () => offscreen };
		vm1.display.mount(canvas);
		const t0 = Date.now();
		await vm1.start();
		assert.ok(Date.now() - t0 < 1000, 'start must not block the main thread');
		const startMsg = rpc.find((r) => r.msg.method === 'start');
		assert.equal(startMsg.msg.params.canvas, offscreen);
		assert.deepEqual(startMsg.transfer, [offscreen]);

		await vm1.serial.send('ver\r');
		assert.ok(rpc.some((r) => r.msg.method === 'serial.send' && r.msg.params.text === 'ver\r'));

		// Flood beyond the 512-event queue bound; overflow is explicit, not silent.
		for (let i = 0; i < 600; i++) vm1._onWorkerMessage({ type: 'event', name: 'serial', message: 'x' });
		await new Promise((resolve) => queueMicrotask(resolve));
		assert.ok(warnings.some((w) => /event queue overflow/.test(w)), JSON.stringify(warnings));
		await vm1.destroy();
	} finally {
		globalThis.Worker = originalWorker;
	}
});

test('vnext worker source renders a transferred OffscreenCanvas on the worker', async () => {
	const source = await fs.readFile(path.join(DIST, 'vnext.worker.js'), 'utf8');
	assert.match(source, /attachCanvas/);
	assert.match(source, /getContext\('2d'\)/);
	assert.match(source, /display\.guest-ready/);
	assert.match(source, /case 'serial\.send'/);
});

// --- Physical keyboard bridge (PS/2 path) tests -----------------------------

const EXPECTED_KEYS = [
	...Array.from({ length: 26 }, (_, i) => [`Key${String.fromCharCode(65 + i)}`, String.fromCharCode(97 + i), 65 + i, 0]),
	...Array.from({ length: 10 }, (_, i) => [`Digit${i}`, String(i), 48 + i, 0]),
	['Enter', 'Enter', 13, 0], ['NumpadEnter', 'Enter', 13, 3],
	['Backspace', 'Backspace', 8, 0], ['Tab', 'Tab', 9, 0], ['Escape', 'Escape', 27, 0],
	['Delete', 'Delete', 46, 0], ['Insert', 'Insert', 45, 0],
	['Home', 'Home', 36, 0], ['End', 'End', 35, 0],
	['PageUp', 'PageUp', 33, 0], ['PageDown', 'PageDown', 34, 0],
	['CapsLock', 'CapsLock', 20, 0], ['NumLock', 'NumLock', 144, 0], ['ScrollLock', 'ScrollLock', 145, 0],
	['Pause', 'Pause', 19, 0], ['ContextMenu', 'ContextMenu', 93, 0],
	...Array.from({ length: 12 }, (_, i) => [`F${i + 1}`, `F${i + 1}`, 112 + i, 0]),
	['ArrowLeft', 'ArrowLeft', 37, 0],
	['ArrowUp', 'ArrowUp', 38, 0],
	['ArrowRight', 'ArrowRight', 39, 0],
	['ArrowDown', 'ArrowDown', 40, 0],
	['ShiftLeft', 'Shift', 16, 1],
	['ShiftRight', 'Shift', 16, 2],
	['ControlLeft', 'Control', 17, 1],
	['ControlRight', 'Control', 17, 2],
	['AltLeft', 'Alt', 18, 1],
	['AltRight', 'Alt', 18, 2],
	['MetaLeft', 'Meta', 91, 1],
	['MetaRight', 'Meta', 92, 2],
	['Space', ' ', 32, 0],
	['Backquote', '`', 192, 0], ['Minus', '-', 189, 0], ['Equal', '=', 187, 0],
	['BracketLeft', '[', 219, 0], ['BracketRight', ']', 221, 0], ['Backslash', '\\', 220, 0],
	['Semicolon', ';', 186, 0], ['Quote', "'", 222, 0],
	['Comma', ',', 188, 0], ['Period', '.', 190, 0], ['Slash', '/', 191, 0],
	['IntlBackslash', '\\', 226, 0],
	...Array.from({ length: 10 }, (_, i) => [`Numpad${i}`, String(i), 96 + i, 3]),
	['NumpadMultiply', '*', 106, 3], ['NumpadAdd', '+', 107, 3], ['NumpadSubtract', '-', 109, 3],
	['NumpadDecimal', '.', 110, 3], ['NumpadDivide', '/', 111, 3],
];

function makeKeyboardMockCanvas() {
	const listeners = new Map();
	const offscreen = { width: 1024, height: 768, getContext: () => ({ fillRect() {}, putImageData() {} }) };
	const canvas = {
		tagName: 'CANVAS',
		tabIndex: -1,
		hasAttribute: () => false,
		transferControlToOffscreen: () => offscreen,
		addEventListener(type, listener, options) {
			if (!listeners.has(type)) listeners.set(type, []);
			listeners.get(type).push({ listener, capture: typeof options === 'boolean' ? options : !!options?.capture });
		},
		removeEventListener(type, listener, options) {
			const list = listeners.get(type) || [];
			const capture = typeof options === 'boolean' ? options : !!options?.capture;
			const index = list.findIndex((entry) => entry.listener === listener && entry.capture === capture);
			if (index >= 0) list.splice(index, 1);
		},
		dispatch(type, init = {}) {
			for (const entry of [...(listeners.get(type) || [])]) {
				entry.listener({ target: canvas, type, isTrusted: true, timeStamp: 1, ...init });
			}
		},
		listenerCount(type) { return (listeners.get(type) || []).length; },
	};
	return canvas;
}

function makeRpcMockWorker() {
	const rpc = [];
	class MockWorker {
		constructor(url) { this.url = url; }
		postMessage(msg, transfer) {
			rpc.push({ msg, transfer });
			if (msg.type !== 'rpc') return;
			let result = {};
			if (msg.method === 'start') {
				this.onmessage?.({ data: { type: 'event', seq: 1, name: 'state', message: 'running' } });
				result = { started: true };
			} else if (msg.method === 'input.key') {
				result = { accepted: true, delivered: 1 };
			} else if (msg.method === 'serial.send') {
				result = { accepted: true, bytes: String(msg.params?.text ?? '').length, delivered: true };
			}
			this.onmessage?.({ data: { type: 'rpc-result', id: msg.id, ok: true, result } });
		}
		terminate() {}
	}
	return { rpc, MockWorker };
}

function keyEvents(rpc) {
	return rpc.filter((entry) => entry.msg.method === 'input.key').map((entry) => entry.msg.params);
}

test('vNext engine config maps U-Boot ROM UEFI and never maps OVMF pflash', async () => {
	const { rpc, MockWorker } = makeRpcMockWorker();
	const originalWorker = globalThis.Worker;
	globalThis.Worker = MockWorker;
	try {
		const vm1 = await Forge.create({ manifest: VALID_MANIFEST, workerUrl: 'http://127.0.0.1/mock-vnext.worker.js' });
		await vm1.start();
		const start = rpc.find((entry) => entry.msg.method === 'start').msg;
		assert.equal(start.params.engineConfig.firmware, 'uefi');
		assert.equal(start.params.engineConfig.uefi_rom, 'http://localhost/machine/firmware/u-boot.rom');
		assert.equal(start.params.engineConfig.uefi_backend, 'u-boot');
		assert.equal(start.params.engineConfig.bios, undefined);
		assert.equal(start.params.engineConfig.ovmf_code, undefined);
		assert.equal(start.params.engineConfig.ovmf_vars, undefined);
		await vm1.destroy();
	} finally {
		globalThis.Worker = originalWorker;
	}
});

test('keyboard bridge maps every allowlisted key to input.key RPC (never serial) and sets preventDefault only for mapped keys', async () => {
	const { rpc, MockWorker } = makeRpcMockWorker();
	const originalWorker = globalThis.Worker;
	globalThis.Worker = MockWorker;
	try {
		const vm1 = await Forge.create({ manifest: VALID_MANIFEST, workerUrl: 'http://127.0.0.1/mock-vnext.worker.js' });
		const canvas = makeKeyboardMockCanvas();
		vm1.display.mount(canvas);
		assert.equal(canvas.tabIndex, 0, 'canvas without tabindex gets tabIndex=0');
		assert.equal(canvas.listenerCount('keydown'), 1);
		assert.equal(canvas.listenerCount('keyup'), 1);
		assert.equal(canvas.listenerCount('blur'), 1);
		await vm1.start();
		rpc.length = 0;

		for (const [code, key, keyCode, location] of EXPECTED_KEYS) {
			let prevented = 0;
			canvas.dispatch('keydown', { code, key, preventDefault() { prevented++; } });
			canvas.dispatch('keyup', { code, key, preventDefault() { prevented++; } });
			assert.equal(prevented, 2, `${code} must call preventDefault on keydown and keyup`);
		}
		const sent = keyEvents(rpc);
		assert.equal(sent.length, EXPECTED_KEYS.length * 2);
		EXPECTED_KEYS.forEach(([code, key, keyCode, location], index) => {
			const down = sent[index * 2];
			const up = sent[index * 2 + 1];
			for (const [payload, type] of [[down, 'keydown'], [up, 'keyup']]) {
				assert.equal(payload.type, type, `${code} ${type}`);
				assert.equal(payload.keyCode, keyCode, `${code} keyCode`);
				assert.equal(payload.which, keyCode, `${code} which`);
				assert.equal(payload.location, location, `${code} location`);
				assert.equal(payload.key, key, `${code} event.key`);
				assert.equal(payload.code, code, `${code} event.code`);
				assert.equal(payload.charCode, 0, `${code} charCode`);
				assert.equal(payload.repeat, false);
			}
		});
		assert.equal(rpc.some((entry) => entry.msg.method === 'serial.send'), false, 'keyboard path must not call serial.send');
		assert.equal(rpc.every((entry) => entry.msg.method === 'input.key'), true);
		rpc.length = 0;
		canvas.dispatch('keydown', { code: 'KeyA', key: 'a', location: 3 });
		assert.equal(keyEvents(rpc)[0].location, 0, 'allowlisted non-modifier keys keep their canonical location 0');
		await vm1.destroy();
	} finally {
		globalThis.Worker = originalWorker;
	}
});

test('keyboard bridge ignores untrusted events, other targets and unmapped keys; supports legacy keyCode fallback and modifiers', async () => {
	const { rpc, MockWorker } = makeRpcMockWorker();
	const originalWorker = globalThis.Worker;
	globalThis.Worker = MockWorker;
	try {
		const vm1 = await Forge.create({ manifest: VALID_MANIFEST, workerUrl: 'http://127.0.0.1/mock-vnext.worker.js' });
		const canvas = makeKeyboardMockCanvas();
		vm1.display.mount(canvas);
		await vm1.start();
		rpc.length = 0;

		let prevented = 0;
		canvas.dispatch('keydown', { code: 'KeyA', key: 'a', isTrusted: false, preventDefault() { prevented++; } });
		canvas.dispatch('keydown', { code: 'KeyA', key: 'a', target: {}, preventDefault() { prevented++; } });
		canvas.dispatch('keydown', { code: 'F13', key: 'F13', keyCode: 124, preventDefault() { prevented++; } });
		canvas.dispatch('keydown', { code: 'NumpadComma', key: ',', keyCode: 108, preventDefault() { prevented++; } });
		canvas.dispatch('keydown', { code: 'AudioVolumeUp', key: 'AudioVolumeUp', keyCode: 175, preventDefault() { prevented++; } });
		assert.equal(prevented, 0, 'untrusted, wrong-target and unmapped keys must not be prevented');
		assert.equal(keyEvents(rpc).length, 0);

		// Legacy fallback: only values present in the allowlist are accepted.
		canvas.dispatch('keydown', { code: '', key: 'a', keyCode: 65 });
		canvas.dispatch('keydown', { code: '', key: 'Shift', keyCode: 16, location: 2 });
		canvas.dispatch('keydown', { code: '', key: 'Shift', keyCode: 16 });
		canvas.dispatch('keydown', { code: '', key: 'x', keyCode: 999 });
		let sent = keyEvents(rpc);
		assert.equal(sent.length, 2);
		assert.equal(sent[0].keyCode, 65);
		assert.equal(sent[0].location, 0);
		assert.equal(sent[0].key, 'a');
		assert.equal(sent[1].keyCode, 16);
		assert.equal(sent[1].location, 2);
		rpc.length = 0;

		// Modifiers and repeat state come from the real trusted event.
		canvas.dispatch('keydown', { code: 'ShiftLeft', key: 'Shift', shiftKey: true, repeat: false });
		canvas.dispatch('keydown', { code: 'KeyV', key: 'V', shiftKey: true, repeat: true });
		canvas.dispatch('keyup', { code: 'KeyV', key: 'V', shiftKey: true, ctrlKey: false });
		canvas.dispatch('keyup', { code: 'ShiftLeft', key: 'Shift', shiftKey: false });
		canvas.dispatch('keydown', { code: 'KeyX', key: 'x'.repeat(60) });
		canvas.dispatch('keyup', { code: 'KeyX', key: 'x' });
		// Simulate a key pressed before focus/cleanup: keyup is still forwarded.
		canvas.dispatch('keyup', { code: 'KeyZ', key: 'z' });
		sent = keyEvents(rpc);
		assert.equal(sent.length, 7);
		assert.equal(sent[0].keyCode, 16);
		assert.equal(sent[0].shiftKey, true);
		assert.equal(sent[1].keyCode, 86);
		assert.equal(sent[1].shiftKey, true);
		assert.equal(sent[1].repeat, true);
		assert.equal(sent[1].key, 'V');
		assert.equal(sent[2].type, 'keyup');
		assert.equal(sent[2].repeat, false);
		assert.equal(sent[2].shiftKey, true);
		assert.equal(sent[3].type, 'keyup');
		assert.equal(sent[3].shiftKey, false);
		assert.equal(sent[4].key.length, 31, 'key is truncated to 31 characters');
		assert.equal(Buffer.byteLength(sent[4].key, 'utf8'), 31);
		assert.equal(sent[5].type, 'keyup');
		assert.equal(sent[6].type, 'keyup');
		assert.equal(sent[6].keyCode, 90);
		assert.ok(sent.every((payload) => Number.isFinite(payload.timeStamp)), 'missing DOM timeStamp gets a finite fallback');
		// Truncation is by UTF-8 bytes, never splitting a code point.
		rpc.length = 0;
		canvas.dispatch('keydown', { code: 'KeyX', key: 'ą'.repeat(20) });
		canvas.dispatch('keyup', { code: 'KeyX', key: 'x' });
		const multibyte = keyEvents(rpc)[0];
		assert.equal(multibyte.key, 'ą'.repeat(15), '20 code points * 2 UTF-8 bytes is truncated to 15 code points / 30 bytes');
		assert.equal(Buffer.byteLength(multibyte.key, 'utf8'), 30);
		await vm1.destroy();
	} finally {
		globalThis.Worker = originalWorker;
	}
});

test('keyboard bridge releases all held keys in reverse order on blur, preserves FIFO order and cleans up on unmount/stop/destroy', async () => {
	const { rpc, MockWorker } = makeRpcMockWorker();
	const originalWorker = globalThis.Worker;
	globalThis.Worker = MockWorker;
	try {
		const vm1 = await Forge.create({ manifest: VALID_MANIFEST, workerUrl: 'http://127.0.0.1/mock-vnext.worker.js' });
		const canvas = makeKeyboardMockCanvas();
		vm1.display.mount(canvas);
		await vm1.start();
		rpc.length = 0;

		// FIFO: keydown/keyup are never coalesced or reordered.
		canvas.dispatch('keydown', { code: 'KeyV', key: 'v' });
		canvas.dispatch('keyup', { code: 'KeyV', key: 'v' });
		canvas.dispatch('keydown', { code: 'KeyE', key: 'e' });
		canvas.dispatch('keyup', { code: 'KeyE', key: 'e' });
		assert.deepEqual(keyEvents(rpc).map((p) => `${p.type}:${p.keyCode}`), ['keydown:86', 'keyup:86', 'keydown:69', 'keyup:69']);
		assert.equal(vm1._pending.size, 0, 'fire-and-forget RPCs are resolved and removed from the pending map');
		rpc.length = 0;

		// Three held keys: blur sends synthetic keyup for every one, in reverse press order.
		canvas.dispatch('keydown', { code: 'ShiftLeft', key: 'Shift', shiftKey: true });
		canvas.dispatch('keydown', { code: 'ControlLeft', key: 'Control', shiftKey: true, ctrlKey: true });
		canvas.dispatch('keydown', { code: 'KeyV', key: 'V', shiftKey: true, ctrlKey: true });
		rpc.length = 0;
		canvas.dispatch('blur', {});
		let released = keyEvents(rpc);
		assert.deepEqual(released.map((p) => `${p.type}:${p.keyCode}:${p.location}`), ['keyup:86:0', 'keyup:17:1', 'keyup:16:1']);
		for (const payload of released) {
			assert.equal(payload.repeat, false);
			assert.equal(payload.ctrlKey, false);
			assert.equal(payload.shiftKey, false);
			assert.equal(payload.altKey, false);
			assert.equal(payload.metaKey, false);
		}
		rpc.length = 0;
		canvas.dispatch('blur', {});
		assert.equal(keyEvents(rpc).length, 0, 'second blur sends nothing');

		// Unmount releases held keys and removes DOM listeners.
		canvas.dispatch('keydown', { code: 'KeyQ', key: 'q' });
		rpc.length = 0;
		vm1.display.unmount();
		assert.deepEqual(keyEvents(rpc).map((p) => `${p.type}:${p.keyCode}`), ['keyup:81']);
		assert.equal(canvas.listenerCount('keydown'), 0);
		assert.equal(canvas.listenerCount('keyup'), 0);
		assert.equal(canvas.listenerCount('blur'), 0);
		rpc.length = 0;
		canvas.dispatch('keydown', { code: 'KeyQ', key: 'q' });
		assert.equal(keyEvents(rpc).length, 0, 'unmounted canvas sends nothing');

		// Stop clears held keys without sending a release to the stopped guest.
		vm1.display.mount(canvas);
		canvas.dispatch('keydown', { code: 'KeyW', key: 'w' });
		rpc.length = 0;
		await vm1.stop();
		canvas.dispatch('blur', {});
		assert.equal(keyEvents(rpc).length, 0);
		assert.equal(vm1._pressedKeys.size, 0);

		// Destroy detaches listeners.
		await vm1.destroy();
		assert.equal(canvas.listenerCount('keydown'), 0);
		assert.equal(canvas.listenerCount('keyup'), 0);
	} finally {
		globalThis.Worker = originalWorker;
	}
});

test('keyboard bridge releases held keys on pause and ignores key events until resume', async () => {
	const { rpc, MockWorker } = makeRpcMockWorker();
	const originalWorker = globalThis.Worker;
	globalThis.Worker = MockWorker;
	try {
		const vm1 = await Forge.create({ manifest: VALID_MANIFEST, workerUrl: 'http://127.0.0.1/mock-vnext.worker.js' });
		const canvas = makeKeyboardMockCanvas();
		vm1.display.mount(canvas);
		await vm1.start();
		canvas.dispatch('keydown', { code: 'ShiftLeft', key: 'Shift', shiftKey: true });
		assert.equal(vm1._pressedKeys.size, 1);
		rpc.length = 0;

		// pause() flushes held keys while the VM is still running, so the guest
		// does not keep Shift pressed across the pause.
		await vm1.pause();
		assert.equal(vm1.state(), 'paused');
		const released = keyEvents(rpc);
		assert.deepEqual(released.map((p) => `${p.type}:${p.keyCode}:${p.location}`), ['keyup:16:1']);
		assert.equal(released[0].shiftKey, false);
		assert.equal(vm1._pressedKeys.size, 0, 'held-key map is empty after pause');

		// keyup/keydown while paused are ignored (map stays empty), including the
		// real keyup for the key that pause already released.
		rpc.length = 0;
		canvas.dispatch('keyup', { code: 'ShiftLeft', key: 'Shift' });
		canvas.dispatch('keydown', { code: 'KeyA', key: 'A', shiftKey: true });
		assert.equal(keyEvents(rpc).length, 0, 'paused VM sends no input.key RPCs');
		assert.equal(vm1._pressedKeys.size, 0);

		await vm1.resume();
		assert.equal(vm1.state(), 'running');
		rpc.length = 0;
		canvas.dispatch('keydown', { code: 'KeyA', key: 'a' });
		canvas.dispatch('keyup', { code: 'KeyA', key: 'a' });
		const after = keyEvents(rpc);
		assert.deepEqual(after.map((p) => `${p.type}:${p.keyCode}`), ['keydown:65', 'keyup:65']);
		assert.equal(after[0].shiftKey, false, 'Shift is not left held after resume');
		await vm1.destroy();
	} finally {
		globalThis.Worker = originalWorker;
	}
});

test('keyboard bridge is gated by manifest display/input sdl settings', async () => {
	const originalWorker = globalThis.Worker;
	try {
		const cases = [
			{ name: 'input.keyboard none', manifest: { ...VALID_MANIFEST, input: { backend: 'sdl', keyboard: 'none', mouse: 'sdl' } }, enabled: false },
			{ name: 'input.backend none', manifest: { ...VALID_MANIFEST, input: { backend: 'none', keyboard: 'none', mouse: 'none' } }, enabled: false },
			{ name: 'display.backend none', manifest: { ...VALID_MANIFEST, display: { width: 1024, height: 768, depth: 32, backend: 'none' }, input: { backend: 'none', keyboard: 'none', mouse: 'none' } }, enabled: false },
			{ name: 'default sdl input', manifest: { schema: 'forge-manifest/v1', name: 'default-sdl', firmware: 'uefi', uefi: { backend: 'u-boot', rom: '/machine/firmware/u-boot.rom' }, kernel: '/machine/firmware/shellx64-bzimage.bin', display: { width: 1024, height: 768, depth: 32, backend: 'sdl' } }, enabled: true },
		];
		for (const scenario of cases) {
			const { rpc, MockWorker } = makeRpcMockWorker();
			globalThis.Worker = MockWorker;
			const vm1 = await Forge.create({ manifest: scenario.manifest, workerUrl: 'http://127.0.0.1/mock-vnext.worker.js' });
			const canvas = makeKeyboardMockCanvas();
			vm1.display.mount(canvas);
			const startMsg = (await vm1.start(), rpc.find((entry) => entry.msg.method === 'start').msg);
			assert.equal(startMsg.params.keyboardEnabled, scenario.enabled, scenario.name);
			rpc.length = 0;
			canvas.dispatch('keydown', { code: 'KeyA', key: 'a' });
			canvas.dispatch('keyup', { code: 'KeyA', key: 'a' });
			assert.equal(keyEvents(rpc).length, scenario.enabled ? 2 : 0, scenario.name);
			assert.equal(canvas.listenerCount('keydown'), scenario.enabled ? 1 : 0, scenario.name);
			if (scenario.enabled) assert.equal(canvas.tabIndex, 0, scenario.name);
			else assert.equal(canvas.tabIndex, -1, `${scenario.name}: tabIndex untouched when keyboard disabled`);
			await vm1.destroy();
		}
	} finally {
		globalThis.Worker = originalWorker;
	}
});

async function loadWorkerSandbox(withVmHook = false) {
	const source = await fs.readFile(path.join(DIST, 'vnext.worker.js'), 'utf8')
		+ (withVmHook ? '\n;globalThis.__setTestVm = (guest) => { vm = guest; stubActive = false; };' : '');
	const posted = [];
	const nativeListeners = [];
	const ctx = {
		console, setTimeout, clearTimeout, setInterval, clearInterval, queueMicrotask,
		URL, performance: { now: () => 123.5 },
		postMessage: (message) => posted.push(message),
		addEventListener: (type, listener, options) => {
			nativeListeners.push({ type, listener, options, capture: typeof options === 'boolean' ? options : !!options?.capture });
		},
		removeEventListener: (type, listener, options) => {
			const capture = typeof options === 'boolean' ? options : !!options?.capture;
			const index = nativeListeners.findIndex((entry) => entry.type === type && entry.listener === listener && entry.capture === capture);
			if (index >= 0) nativeListeners.splice(index, 1);
		},
		location: { href: 'http://127.0.0.1/vnext.worker.js' },
	};
	ctx.self = ctx;
	ctx.globalThis = ctx;
	vm.runInNewContext(source, ctx, { filename: 'vnext.worker.js' });
	const rpc = async (id, method, params) => {
		posted.length = 0;
		await ctx.onmessage({ data: { type: 'rpc', id, method, params } });
		const message = posted.filter((entry) => entry.type === 'rpc-result').at(-1);
		// Worker messages originate in the vm realm; clone to this realm so
		// assert.deepEqual compares plain objects rather than cross-realm prototypes.
		return message ? JSON.parse(JSON.stringify(message)) : message;
	};
	return { source, ctx, posted, nativeListeners, rpc };
}

test('worker keyboard bridge intercepts SDL2 key listeners and dispatches synthetic events for input.key with {accepted, delivered}', async () => {
	const { ctx, posted, nativeListeners, rpc } = await loadWorkerSandbox();
	const start = await rpc(1, 'start', { manifest: VALID_MANIFEST, keyboardEnabled: true, hasDisplay: false });
	assert.equal(start.ok, true);
	assert.equal(start.result.started, true);

	const observed = [];
	const onKeyDown = function onKeyDown(event) { observed.push({ event, target: this }); event.preventDefault(); };
	const onKeyUp = (event) => { observed.push({ event }); };
	const onKeyPress = (event) => { observed.push({ event }); };
	ctx.addEventListener('keydown', onKeyDown, true);
	ctx.addEventListener('keyup', onKeyUp, true);
	ctx.addEventListener('keypress', onKeyPress, false);
	assert.equal(nativeListeners.some((entry) => ['keydown', 'keyup', 'keypress'].includes(entry.type)), false, 'keyboard listeners must not be natively registered in the worker');

	const payload = {
		type: 'keydown', keyCode: 86, location: 0, ctrlKey: false, shiftKey: true, altKey: false, metaKey: false,
		repeat: false, timeStamp: 42, key: 'V', code: 'KeyV', which: 86, charCode: 0,
	};
	const result = await rpc(2, 'input.key', payload);
	assert.equal(result.ok, true);
	assert.deepEqual(result.result, { accepted: true, delivered: 1 });
	assert.equal(observed.length, 1);
	const synth = observed[0].event;
	assert.equal(vm.runInNewContext('(target) => target === self', ctx)(observed[0].target), true, 'listener is called with target as this');
	assert.equal(synth.type, 'keydown');
	assert.equal(synth.keyCode, 86);
	assert.equal(synth.which, 86);
	assert.equal(synth.location, 0);
	assert.equal(synth.shiftKey, true);
	assert.equal(synth.ctrlKey, false);
	assert.equal(synth.altKey, false);
	assert.equal(synth.metaKey, false);
	assert.equal(synth.repeat, false);
	assert.equal(synth.timeStamp, 42);
	assert.equal(synth.charCode, 0);
	assert.equal(synth.key, 'V');
	assert.equal(synth.code, 'KeyV');
	assert.equal(synth.char, '');
	assert.equal(synth.locale, '');
	assert.equal(synth.defaultPrevented, true);
	assert.equal(typeof synth.preventDefault, 'function');

	const up = await rpc(3, 'input.key', { ...payload, type: 'keyup', repeat: true, key: 'ą'.repeat(20), code: 'C'.repeat(80) });
	assert.deepEqual(up.result, { accepted: true, delivered: 1 });
	assert.equal(observed.at(-1).event.type, 'keyup');
	assert.equal(observed.at(-1).event.key, 'ą'.repeat(15), 'worker truncates key to 31 UTF-8 bytes');
	assert.equal(Buffer.byteLength(observed.at(-1).event.key, 'utf8'), 30);
	assert.equal(observed.at(-1).event.code, 'C'.repeat(31), 'worker truncates code to 31 bytes');
	assert.equal(observed.at(-1).event.which, 86, 'which is always keyCode');

	// keypress is captured but never forwarded from RPC; garbage is rejected.
	const keypress = await rpc(4, 'input.key', { ...payload, type: 'keypress', charCode: 118 });
	assert.deepEqual(keypress.result, { accepted: false, delivered: 0, reason: 'invalid-key' });
	assert.deepEqual((await rpc(5, 'input.key', { type: 'keydown', keyCode: Number.NaN })).result, { accepted: false, delivered: 0, reason: 'invalid-key' });
	assert.deepEqual((await rpc(6, 'input.key', null)).result, { accepted: false, delivered: 0, reason: 'invalid-key' });
	// Worker re-validates keyCode against the allowlist and location range.
	assert.deepEqual((await rpc(50, 'input.key', { type: 'keydown', keyCode: 999 })).result, { accepted: false, delivered: 0, reason: 'invalid-key' });
	assert.deepEqual((await rpc(51, 'input.key', { type: 'keydown', keyCode: 0 })).result, { accepted: false, delivered: 0, reason: 'invalid-key' });
	assert.deepEqual((await rpc(52, 'input.key', { type: 'keydown', keyCode: '65' })).result, { accepted: false, delivered: 0, reason: 'invalid-key' });
	assert.deepEqual((await rpc(53, 'input.key', { type: 'keydown', keyCode: 65, location: 9 })).result, { accepted: false, delivered: 0, reason: 'invalid-key' });
	assert.equal(observed.length, 2);

	// Listener dedupe, throwing listeners and exact unsubscribe.
	ctx.addEventListener('keydown', onKeyDown, true); // duplicate ignored
	const onSecond = (event) => { observed.push({ event, second: true }); };
	const onThrowing = () => { throw new Error('listener boom'); };
	ctx.addEventListener('keydown', onSecond, true);
	ctx.addEventListener('keydown', onThrowing, true);
	const multi = await rpc(7, 'input.key', { ...payload, keyCode: 69, key: 'e', code: 'KeyE' });
	assert.deepEqual(multi.result, { accepted: true, delivered: 2 }, 'duplicate ignored, throwing listener does not block others');
	assert.equal(observed.filter((entry) => entry.second).length, 1);
	ctx.removeEventListener('keydown', onSecond, true);
	ctx.removeEventListener('keydown', onThrowing, true);
	ctx.removeEventListener('keydown', onKeyDown, true);
	assert.equal(nativeListeners.some((entry) => entry.type === 'keydown'), false, 'keyboard unsubscribe must not hit native worker listeners');
	const none = await rpc(8, 'input.key', payload);
	assert.deepEqual(none.result, { accepted: false, delivered: 0, reason: 'no-key-handlers' });

	// Non-keyboard listener types pass straight through to the real worker target.
	const onMessage = () => {};
	ctx.addEventListener('message', onMessage, false);
	assert.equal(nativeListeners.some((entry) => entry.type === 'message' && entry.listener === onMessage), true);
	ctx.removeEventListener('message', onMessage, false);
	assert.equal(nativeListeners.some((entry) => entry.type === 'message' && entry.listener === onMessage), false);

	// Disabled manifest gate.
	assert.equal((await rpc(9, 'start', { manifest: VALID_MANIFEST, keyboardEnabled: false, hasDisplay: false })).ok, true);
	ctx.addEventListener('keydown', onKeyDown, true);
	assert.deepEqual((await rpc(10, 'input.key', payload)).result, { accepted: false, delivered: 0, reason: 'keyboard-disabled' });

	// Stop clears handlers and disables the gate; a fresh start has no handlers until SDL registers again.
	assert.equal((await rpc(11, 'start', { manifest: VALID_MANIFEST, keyboardEnabled: true, hasDisplay: false })).ok, true);
	assert.deepEqual((await rpc(12, 'input.key', payload)).result, { accepted: false, delivered: 0, reason: 'no-key-handlers' });
	ctx.addEventListener('keydown', onKeyDown, true);
	assert.deepEqual((await rpc(13, 'input.key', payload)).result, { accepted: true, delivered: 1 });
	assert.equal((await rpc(14, 'stop', {})).ok, true);
	assert.deepEqual((await rpc(15, 'input.key', payload)).result, { accepted: false, delivered: 0, reason: 'keyboard-disabled' });
	assert.equal(posted.some((message) => message.type === 'event' && message.name === 'serial'), false, 'input.key must never emit serial events');
});

test('worker keyboard bridge patches document/canvas shim targets and never uses serial in input.key', async () => {
	const { source, ctx, rpc } = await loadWorkerSandbox();
	// A start without a canvas still runs the DOM shim before the async guest import.
	const started = await rpc(1, 'start', {
		manifest: VALID_MANIFEST, keyboardEnabled: true, hasDisplay: false,
		engineConfig: { display: { width: 1024, height: 768, backend: 'sdl' }, memory: 128 * 1024 * 1024 },
		sdkBase: 'http://127.0.0.1/',
	});
	assert.equal(started.ok, true);
	assert.equal(vm.runInNewContext('!!document && window === self && window === globalThis', ctx), true, 'worker DOM shim exposes document and window===self');

	const docEvents = [];
	const onDocKey = (event) => { docEvents.push(event); };
	ctx.document.addEventListener('keydown', onDocKey, false);
	ctx.document.addEventListener('resize', () => { throw new Error('non-keyboard shim listeners must stay no-op'); });
	const result = await rpc(2, 'input.key', { type: 'keydown', keyCode: 65, location: 0, key: 'a', code: 'KeyA', which: 65, charCode: 0 });
	assert.deepEqual(result.result, { accepted: true, delivered: 1 });
	assert.equal(docEvents.length, 1);
	assert.equal(docEvents[0].keyCode, 65);
	ctx.document.removeEventListener('keydown', onDocKey, false);
	assert.deepEqual((await rpc(3, 'input.key', { type: 'keyup', keyCode: 65, location: 0, key: 'a', code: 'KeyA', which: 65 })).result, { accepted: false, delivered: 0, reason: 'no-key-handlers' });

	// Static guard: input.key must never bridge key characters to serial; it may
	// only schedule the deferred coalesced poll-wake helper.
	const inputCase = source.slice(source.indexOf("case 'input.key'"), source.indexOf("case 'serial.send'"));
	assert.ok(inputCase.length > 0);
	assert.match(inputCase, /refreshPs2PollWake\(\)/);
	assert.doesNotMatch(inputCase, /sendText|keyboard_send_text|keyboard_send_scancodes|_enqueueSerialInput|serial\.send|postEvent\('serial'/);
	const wake = source.slice(source.indexOf('function pulsePs2PollWake'), source.indexOf('function postEvent'));
	assert.match(wake, /setTimeout\(/, 'poll wake must be deferred, never synchronous');
	assert.match(wake, /Symbol\.for\('forge\.vnext\.guestWake'\)/, 'wake uses the internal zero-byte guest wake symbol');
	assert.match(wake, /PS2_POLL_WAKE_INTERVAL_MS/, 'continuous coalesced wake rhythm at ~80-100 ms');
	assert.match(wake, /PS2_POLL_WAKE_TAIL_MS/, '3 s tail after last keyboard event drains SDL stragglers');
	assert.doesNotMatch(wake, /keyboard_send_text|keyboard_send_scancodes|serial\.send|sendText|PS2_POLL_WAKE_BYTE|\\u0000|\\x00/, 'no COM1 bytes or NUL wake bytes');
	assert.doesNotMatch(source, /PS2_POLL_WAKE_BYTE/, 'no NUL/COM1 poll wake bytes remain');
	const decorate = source.slice(source.indexOf('function decorateGuestCanvas'), source.indexOf('async function bootGuest'));
	assert.match(decorate, /attachKeyboardAwareShimTarget\(offscreen\)/);
	assert.doesNotMatch(decorate, /offscreen\.addEventListener = \(\) => \{\}/);
});

test('PS/2 input.key starts coalesced continuous wake rhythm (~80-100 ms) with 3 s tail, never writes COM1', async () => {
	const { ctx, rpc } = await loadWorkerSandbox(true);
	assert.equal((await rpc(1, 'start', { manifest: VALID_MANIFEST, keyboardEnabled: true, hasDisplay: false })).ok, true);
	const sent = [];
	const wakes = [];
	let woken = 0;
	ctx.__setTestVm({
		sendText: (text) => sent.push(text),
		[Symbol.for('forge.vnext.guestWake')]: () => { wakes.push(Date.now()); return woken; },
	});
	const key = (keyCode, type = 'keydown') => ({
		type, keyCode, location: 0, key: 'v', code: 'KeyV', which: keyCode, charCode: 0,
	});

	// Register keyboard listeners so SDL2 has handlers to dispatch to.
	const onKeyDown = () => {};
	const onKeyUp = () => {};
	ctx.addEventListener('keydown', onKeyDown, true);
	ctx.addEventListener('keyup', onKeyUp, true);

	// Wake must be deferred, never synchronous inside the RPC.
	assert.deepEqual((await rpc(2, 'input.key', key(86))).result, { accepted: true, delivered: 1 });
	assert.deepEqual(wakes, [], 'wake is deferred, never synchronous inside the RPC');

	// First wake should fire after ~90 ms interval.
	await new Promise((resolve) => setTimeout(resolve, 130));
	assert.ok(wakes.length >= 1, 'first wake fires after coalesced interval');

	// Keyup also refreshes the rhythm.
	assert.deepEqual((await rpc(3, 'input.key', key(69, 'keyup'))).result, { accepted: true, delivered: 1 });
	await new Promise((resolve) => setTimeout(resolve, 130));
	const midWakes = wakes.length;
	assert.ok(midWakes >= 2, 'keydown and keyup both refresh the continuous rhythm');

	// Rhythm continues while in tail of last key event.
	await new Promise((resolve) => setTimeout(resolve, 200));
	assert.ok(wakes.length > midWakes, 'continuous rhythm keeps pulsing while in tail');

	// Zero bytes on COM1 in the PS/2 path.
	assert.deepEqual(sent, [], 'zero bytes on COM1 in the PS/2 path');

	// Stop clears the timer.
	assert.equal((await rpc(4, 'stop', {})).ok, true);
	const wakesAfterStop = wakes.length;
	await new Promise((resolve) => setTimeout(resolve, 200));
	assert.equal(wakes.length, wakesAfterStop, 'stop clears scheduled poll wake');
	assert.deepEqual(sent, [], 'never sends bytes on COM1');

	// After stop, input.key with keyboard disabled should not schedule wake.
	assert.equal((await rpc(5, 'start', { manifest: VALID_MANIFEST, keyboardEnabled: false, hasDisplay: false })).ok, true);
	const wakesBeforeDisabled = wakes.length;
	assert.deepEqual((await rpc(6, 'input.key', key(86))).result, { accepted: false, delivered: 0, reason: 'keyboard-disabled' });
	await new Promise((resolve) => setTimeout(resolve, 200));
	assert.equal(wakes.length, wakesBeforeDisabled, 'keyboard-disabled does not schedule wake');
});

test('PTY onSignal wakes idle waiters without bytes and guestWake symbol stays internal', async () => {
	const { default: QemuMachine } = await import(pathToFileURL(path.join(DIST, 'machine', 'qemu-wasm-module.js')).href);
	const machine = new QemuMachine();
	const pty = machine._makePty();
	const calls = [];
	const first = pty.onSignal(() => calls.push('first'));
	const second = pty.onSignal(() => calls.push('second'));
	assert.equal(machine._wakePtyWait(), 2);
	assert.deepEqual(calls, ['first', 'second']);
	first.dispose();
	assert.equal(machine._wakePtyWait(), 1);
	assert.deepEqual(calls, ['first', 'second', 'second']);
	second.dispose();
	assert.equal(machine._wakePtyWait(), 0);
	assert.equal(pty.readable, false, 'wake must not enqueue COM1/PTY input bytes');

	const eosSource = await fs.readFile(path.join(ROOT, 'js', 'eos.js'), 'utf8');
	const start = eosSource.indexOf("Symbol.for('forge.vnext.guestWake')");
	assert.ok(start > 0, 'eos.js defines the internal guest wake symbol');
	const wakeBlock = eosSource.slice(start, eosSource.indexOf("Symbol.for('forge.inspector.bridge')", start));
	assert.match(wakeBlock, /enumerable:\s*false/, 'wake hook must not become a public VM property');
	assert.match(wakeBlock, /_wakePtyWait/);
	assert.doesNotMatch(wakeBlock, /sendText|keyboard_send_|serial/i, 'wake hook never touches COM1');
});

test('PTY wake invokes only waiter handlers, never the permanent signal forwarder (B8)', async () => {
	const { default: QemuMachine } = await import(pathToFileURL(path.join(DIST, 'machine', 'qemu-wasm-module.js')).href);
	const machine = new QemuMachine();
	const pty = machine._makePty();
	const calls = [];
	// Vendor glue registers `signalName => _raise(...)` (arity 1); Emscripten
	// PTY waiters are argument-less closures (vendor qemu-system-x86_64.js:5577).
	const permanent = pty.onSignal((signalName) => calls.push(['raise', signalName]));
	const waiter = pty.onSignal(() => calls.push(['wake']));
	assert.deepEqual(calls, []);
	assert.equal(machine._signalHandlers.size, 1, 'only the waiter is stored for wake');
	assert.equal(machine._wakePtyWait(), 1, 'woken counts real waiters, not the forwarder');
	assert.deepEqual(calls, [['wake']], 'the signal forwarder is never invoked');
	waiter.dispose();
	permanent.dispose();
	assert.equal(machine._signalHandlers.size, 0);
	assert.equal(machine._wakePtyWait(), 0, 'no false-positive wake acknowledgement without waiters');
	assert.deepEqual(calls, [['wake']]);
	assert.equal(pty.readable, false, 'wake must not enqueue COM1/PTY input bytes');
});

test('main-thread keyboard allowlist and worker keyCode allowlist stay in sync for full PC/AT keys', async () => {
	const distVnext = await fs.readFile(path.join(DIST, 'vnext.js'), 'utf8');
	const distWorker = await fs.readFile(path.join(DIST, 'vnext.worker.js'), 'utf8');
	const mainBlock = distVnext.match(/const KEYBOARD_ALLOWLIST = new Map\(\[([\s\S]*?)\n\]\);/);
	const workerBlock = distWorker.match(/const KEYBOARD_ALLOWED_KEYCODES = new Set\(\[([\s\S]*?)\n\]\);/);
	assert.ok(mainBlock, 'dist/vnext.js defines KEYBOARD_ALLOWLIST');
	assert.ok(workerBlock, 'dist/vnext.worker.js defines KEYBOARD_ALLOWED_KEYCODES');
	const mainCodes = new Set(vm.runInNewContext(`[${mainBlock[1]}]`).map(([, [keyCode]]) => keyCode));
	const workerCodes = new Set(vm.runInNewContext(`[${workerBlock[1]}]`));
	assert.deepEqual([...mainCodes].sort((a, b) => a - b), [...workerCodes].sort((a, b) => a - b),
		'worker must accept exactly the keyCodes emitted by the main thread');
	const expectedCodes = [...new Set(EXPECTED_KEYS.map(([, , keyCode]) => keyCode))];
	for (const keyCode of expectedCodes) {
		assert.ok(mainCodes.has(keyCode), `allowlist covers keyCode ${keyCode}`);
	}

	const { ctx, rpc } = await loadWorkerSandbox();
	assert.equal((await rpc(1, 'start', { manifest: VALID_MANIFEST, keyboardEnabled: true, hasDisplay: false })).ok, true);
	const onKeyDown = () => {};
	ctx.addEventListener('keydown', onKeyDown, true);
	for (const [index, keyCode] of expectedCodes.entries()) {
		const result = await rpc(index + 2, 'input.key', {
			type: 'keydown', keyCode, location: 0, key: 'x', code: 'KeyX', which: keyCode, charCode: 0,
		});
		assert.deepEqual(result.result, { accepted: true, delivered: 1 }, `worker accepts keyCode ${keyCode}`);
	}
});

test('boot-kick is completely removed from the vNext worker and QEMU module', async () => {
	const workerSource = await fs.readFile(path.join(DIST, 'vnext.worker.js'), 'utf8');
	const moduleSource = await fs.readFile(path.join(DIST, 'machine', 'qemu-wasm-module.js'), 'utf8');
	const bootGuest = workerSource.slice(workerSource.indexOf('async function bootGuest'), workerSource.indexOf('self.onmessage = async'));
	assert.match(bootGuest, /guest\.on\('serial'/);
	assert.doesNotMatch(bootGuest, /sendText|serialTail|kicked|Shell>/, 'worker serial handler must never inject boot input');
	assert.doesNotMatch(moduleSource, /_watchForIdlePrompt|_displayKick|Shell>/, 'QEMU module must not inject a boot-kick Enter');
});
