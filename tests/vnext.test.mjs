import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import vm from 'node:vm';
import { pathToFileURL } from 'node:url';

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
