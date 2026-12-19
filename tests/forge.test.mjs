import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { pathToFileURL } from 'node:url';
import vm from 'node:vm';
import QemuMachine from '../js/qemu-wasm-module.js';
import { capturedConfig } from './fixtures/capturing-qemu-module.mjs';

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

let Forge;
test('canonical /forge.js is an ES module with a default export and global', async () => {
	const mod = await import(pathToFileURL(path.join(DIST, 'forge.js')).href);
	Forge = mod.default;
	assert.equal(typeof Forge.create, 'function');
	assert.equal(typeof Forge.validateSystem, 'function');
	assert.deepEqual(Forge.engines, ['qemu-wasm']);
	assert.equal(Forge.version, '1.0.0');
	assert.equal(globalThis.Forge, Forge);

	const alias = await import(pathToFileURL(path.join(DIST, 'forge.js')).href);
	assert.equal(alias.default.create, Forge.create);
});

test('generated classic script defines window.Forge', async () => {
	const code = await fs.readFile(path.join(DIST, 'forge.global.js'), 'utf8');
	const sandbox = { console, setTimeout, clearTimeout, fetch, URL, TextEncoder, TextDecoder, AbortController };
	sandbox.globalThis = sandbox;
	sandbox.window = sandbox;
	vm.runInNewContext(code, sandbox, { filename: 'forge.global.js' });
	assert.equal(typeof sandbox.Forge.create, 'function');
});

test('shared schema accepts valid system and rejects unknown keys', async () => {
	const valid = {
		schema: 'forge-system/v1',
		name: 'linux-test',
		engine: 'qemu-wasm',
		memory: 128 * 1024 * 1024,
		kernel: './bzImage',
	};
	const result = Forge.validateSystem(valid, { base: new URL('https://forge.launchpage.pl/systems/') });
	assert.equal(result.valid, true, result.errors.join('; '));
	assert.equal(result.value.engine, 'qemu-wasm');

	const bad = Forge.validateSystem({ ...valid, evil: true }, { base: new URL('https://forge.launchpage.pl/systems/') });
	assert.equal(bad.valid, false);
	assert.ok(bad.errors.some((e) => e.includes('unknown keys')));
});

test('validateSystem rejects unsafe resource URLs and bad memory', async () => {
	const base = new URL('https://forge.launchpage.pl/systems/');
	const js = Forge.validateSystem({
		schema: 'forge-system/v1', name: 'x', engine: 'qemu-wasm',
		memory: 123, kernel: 'javascript:alert(1)',
	}, { base });
	assert.equal(js.valid, false);
	assert.ok(js.errors.some((e) => e.includes('power of two')));
	assert.ok(js.errors.some((e) => e.includes('http: or https:')));
});

test('public /systems files validate against the shared schema', async () => {
	const base = new URL('https://forge.launchpage.pl/systems/');
	for (const name of ['linux.json', 'freebsd.json', 'windows.json']) {
		const config = JSON.parse(await fs.readFile(path.join(DIST, 'systems', name), 'utf8'));
		const result = Forge.validateSystem(config, { base });
		assert.equal(result.valid, true, `${name}: ${result.errors.join('; ')}`);
	}
});

test('reference Linux guest also writes to the VGA console', async () => {
	const config = JSON.parse(await fs.readFile(path.join(DIST, 'systems/linux.json'), 'utf8'));
	assert.match(config.cmdline, /(?:^|\s)console=tty0(?:\s|$)/);
	assert.match(config.cmdline, /console=ttyS0/);
});

test('Forge.create rejects template systems with a clear error', async () => {
	const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'forge-test-'));
	const config = {
		schema: 'forge-system/v1', name: 'windows-template', engine: 'qemu-wasm',
		memory: 268435456, template: true,
	};
	await fs.writeFile(path.join(dir, 'windows.json'), JSON.stringify(config));
	const srv = await serve(dir);
	try {
		await assert.rejects(
			Forge.create({ system: `${srv.url}/windows.json`, baseUrl: pathToFileURL(path.join(DIST, 'forge.js')).href }),
			/template/
		);
	} finally {
		srv.server.close();
		await fs.rm(dir, { recursive: true, force: true });
	}
});

test('Forge.create loads a system and drives a mock engine through its lifecycle', async () => {
	const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'forge-test-'));
	await fs.writeFile(path.join(dir, 'linux.json'), JSON.stringify({
		schema: 'forge-system/v1', name: 'linux-test', engine: 'qemu-wasm',
		memory: 128 * 1024 * 1024, kernel: './bzImage',
	}));
	const srv = await serve(dir);
	try {
		let stateCode = 1; // ready
		const listeners = new Map();
		let mounted = false;
		const raw = {
			event(name, callback) {
				if (!listeners.has(name)) listeners.set(name, new Set());
				listeners.get(name).add(callback);
				return () => listeners.get(name)?.delete(callback);
			},
			state: () => stateCode,
			async run() {
				stateCode = 2;
				for (const callback of listeners.get('boot') || []) callback({ name: 'boot', msg: 'ok' });
			},
			async pause() { stateCode = 3; },
			async resume() { stateCode = 2; },
			async stop() { stateCode = 4; },
			async destroy() { stateCode = 4; },
			async mount(kind) { mounted = kind === 'display'; },
			fs: { async read() { return new Uint8Array([1, 2, 3]); } },
		};
		const events = [];
		const vm = await Forge.create({
			system: `${srv.url}/linux.json`,
			baseUrl: pathToFileURL(path.join(DIST, 'forge.js')).href,
			engineFactory: async (system) => {
				assert.equal(system.name, 'linux-test');
				return raw;
			},
		});
		assert.equal(vm.state(), 'ready');
		vm.on('serial', (event) => events.push(event.message));
		for (const callback of listeners.get('serial') || []) callback({ name: 'serial', msg: 'A' });

		await vm.start();
		assert.equal(vm.state(), 'running');
		await vm.pause();
		assert.equal(vm.state(), 'paused');
		await vm.resume();
		assert.equal(vm.state(), 'running');
		await vm.stop();
		assert.equal(vm.state(), 'stopped');
		assert.deepEqual(events, ['A']);
		await assert.rejects(vm.fs.readdir('/'), /not supported/);
		await assert.rejects(vm.fs.getFile('/etc/os-release'), /not supported/);
		await vm.destroy();
		assert.equal(mounted, false); // display.mount was not called in Node
	} finally {
		srv.server.close();
		await fs.rm(dir, { recursive: true, force: true });
	}
});

test('Forge.create rejects oversized remote config', async () => {
	const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'forge-test-'));
	await fs.writeFile(path.join(dir, 'big.json'), 'x'.repeat(256 * 1024 + 10));
	const srv = await serve(dir);
	try {
		await assert.rejects(
			Forge.create({ system: `${srv.url}/big.json`, baseUrl: pathToFileURL(path.join(DIST, 'forge.js')).href }),
			/too large/
		);
	} finally {
		srv.server.close();
		await fs.rm(dir, { recursive: true, force: true });
	}
});

test('static distribution has required public URLs', async () => {
	for (const file of [
		'forge.js', 'forge.global.js', 'forge.esm.js',
		'machine/eos.wasm', 'machine/eos.js', 'machine/eos-host.js',
		'machine/qemu.wasm', 'machine/qemu.js', 'machine/qemu.worker.js',
		'systems/linux.json', 'systems/freebsd.json', 'systems/windows.json', 'systems/efi-shell.json',
		'systems/schema.json', 'docs/index.html', 'LICENSE.txt', 'THIRD-PARTY.md',
		'examples/forge/index.html', 'examples/forge/classic.html',
	]) {
		const stat = await fs.stat(path.join(DIST, file));
		assert.ok(stat.size > 0, `${file} must be non-empty`);
	}
});

test('example pages use the public SDK, not the internal host API', async () => {
	const esmExample = await fs.readFile(path.join(DIST, 'examples/forge/index.html'), 'utf8');
	assert.match(esmExample, /import Forge from '\/forge\.js'/);
	assert.match(esmExample, /Forge\.create\(\{ system: '\/systems\/efi-shell\.json' \}\)/);
	assert.match(esmExample, /<canvas id="screen" width="1024" height="768"><\/canvas>/);
	assert.match(esmExample, /vm\.display\.mount\(byId\('screen'\)\)/);
	assert.match(esmExample, /vm\.on\('/);
	assert.match(esmExample, /vm\.fs\.getFile\(/);
	assert.doesNotMatch(esmExample, /eos\.js|build\/eos-forge/);

	const classicExample = await fs.readFile(path.join(DIST, 'examples/forge/classic.html'), 'utf8');
	assert.match(classicExample, /<script src="\/forge\.global\.js"><\/script>/);
	assert.match(classicExample, /Forge\.create\(\{ system: '\/systems\/efi-shell\.json' \}\)/);
	assert.match(classicExample, /await vm\.start\(/);
	assert.match(classicExample, /<canvas id="screen" width="1024" height="768"><\/canvas>/);
	assert.match(classicExample, /vm\.display\.mount\(document\.getElementById\('screen'\)\)/);
	assert.doesNotMatch(classicExample, /eos\.js|build\/eos-forge/);
});

test('QEMU module config gives pthread workers an absolute main module URL', async () => {
	const jsUrl = pathToFileURL(path.join(ROOT, 'tests/fixtures/capturing-qemu-module.mjs')).href;
	const machine = new QemuMachine({
		qemuJsUrl: jsUrl,
		qemuWasmUrl: 'https://forge.example/machine/qemu.wasm',
		qemuWorkerUrl: 'https://forge.example/machine/qemu.worker.js',
	});
	machine._prepareAssets = async () => ({ files: [], args: [] });
	await machine.init();

	const config = capturedConfig();
	assert.equal(config.mainScriptUrlOrBlob, jsUrl);
	assert.equal(config.locateFile('qemu-system-x86_64.wasm'), 'https://forge.example/machine/qemu.wasm');
	assert.equal(config.locateFile('qemu-system-x86_64.worker.js'), 'https://forge.example/machine/qemu.worker.js');
	assert.equal(machine.ready, true);
});

test('QEMU module config uses SDL framebuffer args when a canvas is mounted', async () => {
	const jsUrl = pathToFileURL(path.join(ROOT, 'tests/fixtures/capturing-qemu-module.mjs')).href;
	const canvas = { tagName: 'CANVAS' };
	const machine = new QemuMachine({
		qemuJsUrl: jsUrl,
		qemuWasmUrl: 'https://forge.example/machine/qemu.wasm',
		qemuWorkerUrl: 'https://forge.example/machine/qemu.worker.js',
		display_backend: 'sdl',
		screen: { container: { tagName: 'DIV', querySelector: () => canvas } },
	});
	await machine.init();

	const config = capturedConfig();
	assert.equal(config.canvas, canvas);
	assert.ok(config.arguments.includes('-display'));
	assert.ok(config.arguments.includes('sdl'));
	assert.ok(config.arguments.includes('-vga'));
	assert.ok(config.arguments.includes('std'));
	assert.ok(config.arguments.includes('-serial'));
	assert.ok(config.arguments.includes('stdio'));
	assert.ok(config.arguments.includes('-monitor'));
	assert.ok(config.arguments.includes('none'));
	assert.ok(!config.arguments.includes('-nographic'));
});

test('QEMU asset build script enables SDL and exports a guest framebuffer', async () => {
	const script = await fs.readFile(path.join(ROOT, 'scripts/fetch-qemu-assets.sh'), 'utf8');
	assert.match(script, /QEMU_WASM_SDL:-1/);
	assert.match(script, /--enable-sdl/);
	assert.match(script, /SDL_RENDERER_SOFTWARE/);
	assert.match(script, /width <= 0/);
	assert.match(script, /height <= 0/);
	assert.match(script, /Module\['canvas'\]/);
	assert.match(script, /target === '#canvas'/);
	assert.match(script, /forgen_get_framebuffer/);
	assert.match(script, /forgen_capture_framebuffer/);
	assert.match(script, /EMSCRIPTEN_KEEPALIVE/);
	assert.doesNotMatch(script, /forge_sdl_refresh/);
	assert.doesNotMatch(script, /forge_refresh_ticks/);
	assert.doesNotMatch(script, /Emscripten unwinds/);
	assert.doesNotMatch(script, /100 \* SCALE_MS/);
	assert.doesNotMatch(script, /MAIN_THREAD_EM_ASM/);
	assert.doesNotMatch(script, /forgeRefreshListener/);
	assert.doesNotMatch(script, /establishStackSpace/);
	assert.doesNotMatch(script, /stackSave,stackRestore/);
	assert.doesNotMatch(script, /-sEXPORTED_FUNCTIONS=_main,_forge_sdl_refresh/);
});

test('QEMU adapter blits the exported framebuffer on animation frames', async () => {
	const source = await fs.readFile(path.join(ROOT, 'js', 'qemu-wasm-module.js'), 'utf8');
	assert.match(source, /_forgen_capture_framebuffer/);
	assert.match(source, /_forgen_get_framebuffer/);
	assert.match(source, /requestAnimationFrame/);
	assert.match(source, /createImageData/);
	assert.match(source, /putImageData/);
	assert.doesNotMatch(source, /_forge_sdl_refresh/);
	assert.doesNotMatch(source, /runningWorkers/);
	assert.doesNotMatch(source, /forgeRefresh/);
	assert.doesNotMatch(source, /setInterval\(/);
	assert.doesNotMatch(source, /clearInterval\(/);
});

test('distributed notice keeps the full QEMU GPLv2/source notice', async () => {
	const notice = await fs.readFile(path.join(DIST, 'THIRD-PARTY.md'), 'utf8');
	assert.match(notice, /GNU GPLv2/);
	assert.ok(notice.includes('**not**') && notice.includes('relicensed under GPL-3.0'));
	assert.match(notice, /corresponding source/i);
	assert.match(notice, /0ef7b4e2814b231705d8371dd7997f5b72e70baf/);
});
