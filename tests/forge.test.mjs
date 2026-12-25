import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { pathToFileURL } from 'node:url';
import { spawnSync } from 'node:child_process';
import QemuMachine from '../js/qemu-wasm-module.js';
import { capturedConfig } from './fixtures/capturing-qemu-module.mjs';
import { validateJsonSchema } from './fixtures/mini-json-schema.mjs';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const DIST = path.join(ROOT, 'dist');

function fileURLToPath(url) {
	return decodeURIComponent(url.pathname).replace(/^\/([A-Za-z]:)/, '$1');
}

async function pathExists(file) {
	try {
		await fs.access(file);
		return true;
	} catch {
		return false;
	}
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
test('legacy 1.x bundle is an ES module with a default export and global (regression only)', async () => {
	const mod = await import(pathToFileURL(path.join(DIST, 'forge.legacy.js')).href);
	Forge = mod.default;
	assert.equal(typeof Forge.create, 'function');
	assert.equal(typeof Forge.validateSystem, 'function');
	assert.deepEqual(Forge.engines, ['qemu-wasm']);
	assert.equal(Forge.version, '1.0.0');
	assert.equal(globalThis.Forge, Forge);

	const alias = await import(pathToFileURL(path.join(DIST, 'forge.legacy.js')).href);
	assert.equal(alias.default.create, Forge.create);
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

test('display.backend accepts sdl and none, rejects bad values and defaults to sdl', async () => {
	const base = {
		schema: 'forge-system/v1',
		name: 'display-backend-test',
		engine: 'qemu-wasm',
		memory: 64 * 1024 * 1024,
		kernel: './bzImage',
	};
	const context = { base: new URL('https://forge.launchpage.pl/systems/') };
	const validate = (system) => Forge.validateSystem(system, context);

	const sdl = validate({ ...base, display: { width: 800, height: 600, depth: 32, backend: 'sdl' } });
	assert.equal(sdl.valid, true, sdl.errors.join('; '));
	assert.equal(sdl.value.display.backend, 'sdl');

	const none = validate({ ...base, display: { width: 800, height: 600, depth: 32, backend: 'none' } });
	assert.equal(none.valid, true, none.errors.join('; '));
	assert.equal(none.value.display.backend, 'none');

	const bad = validate({ ...base, display: { backend: 'gpu' } });
	assert.equal(bad.valid, false);
	assert.ok(bad.errors.some((e) => /display\.backend/.test(e)), bad.errors.join('; '));

	const missing = validate(base);
	assert.equal(missing.valid, true, missing.errors.join('; '));
	assert.equal(missing.value.display.backend, 'sdl');

	for (const rel of ['systems/schema.json', path.join('dist', 'systems', 'schema.json')]) {
		const schema = JSON.parse(await fs.readFile(path.join(ROOT, rel), 'utf8'));
		assert.deepEqual(schema.properties.display.properties.backend, {
			enum: ['sdl', 'none'], default: 'sdl',
		}, rel);
	}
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

let ForgeVNext;
async function getForgeVNext() {
	if (!ForgeVNext) {
		const previous = globalThis.Forge;
		ForgeVNext = (await import(pathToFileURL(path.join(DIST, 'forge.js')).href)).default;
		if (previous === undefined) delete globalThis.Forge;
		else globalThis.Forge = previous;
	}
	return ForgeVNext;
}

const SCHEMA_FILES = new Set(['schema.json', 'manifest.schema.json']);
async function listManifests(dir) {
	const names = (await fs.readdir(dir)).filter((name) => name.endsWith('.json') && !SCHEMA_FILES.has(name));
	return names.sort();
}

async function readManifestSchema() {
	return JSON.parse(await fs.readFile(path.join(ROOT, 'systems', 'manifest.schema.json'), 'utf8'));
}

test('public /systems files are forge-manifest/v1, pass vNext validation and manifest.schema.json', async () => {
	const vnext = await getForgeVNext();
	const schema = await readManifestSchema();
	const distSchema = JSON.parse(await fs.readFile(path.join(DIST, 'systems', 'manifest.schema.json'), 'utf8'));
	assert.deepEqual(distSchema, schema, 'dist system schema must match source');

	const distBase = new URL('https://forge.launchpage.pl/systems/');
	const names = await listManifests(path.join(ROOT, 'systems'));
	assert.ok(names.length >= 8, `expected all system manifests, found ${names.join(', ')}`);
	assert.deepEqual(await listManifests(path.join(DIST, 'systems')), names, 'dist/systems must mirror systems/*.json');

	for (const name of names) {
		const source = JSON.parse(await fs.readFile(path.join(ROOT, 'systems', name), 'utf8'));
		const dist = JSON.parse(await fs.readFile(path.join(DIST, 'systems', name), 'utf8'));
		for (const [label, config] of [[`systems/${name}`, source], [`dist/systems/${name}`, dist]]) {
			assert.equal(config.schema, 'forge-manifest/v1', `${label}: schema`);
			assert.equal(config.engine, undefined, `${label}: engine must be removed`);
			assert.notEqual(config.template, true, `${label}: template:true is forbidden in vNext`);
			const schemaResult = validateJsonSchema(schema, config);
			assert.equal(schemaResult.valid, true, `${label}: manifest.schema.json: ${schemaResult.errors.join('; ')}`);
			const result = vnext.validateManifest(config, { base: distBase });
			assert.equal(result.valid, true, `${label}: ${result.errors.join('; ')}`);
			if (config.name.endsWith('-template')) {
				await assert.rejects(vnext.create({ manifest: config, baseUrl: distBase.href }), /is an unbootable template and cannot be started/);
			} else {
				const vm = await vnext.create({ manifest: config, baseUrl: distBase.href });
				assert.equal(vm.manifest().name, config.name, `${label}: create`);
				assert.equal(vm.state(), 'new', `${label}: initial state`);
				await vm.destroy();
			}
		}
	}
});

test('public systems declare author and license metadata accepted by both schemas and validators', async () => {
	const vnext = await getForgeVNext();
	const manifestSchema = await readManifestSchema();
	const legacySchema = JSON.parse(await fs.readFile(path.join(ROOT, 'systems', 'schema.json'), 'utf8'));
	const distManifestSchema = JSON.parse(await fs.readFile(path.join(DIST, 'systems', 'manifest.schema.json'), 'utf8'));
	const distLegacySchema = JSON.parse(await fs.readFile(path.join(DIST, 'systems', 'schema.json'), 'utf8'));
	assert.deepEqual(distManifestSchema, manifestSchema, 'dist manifest schema must match source');
	assert.deepEqual(distLegacySchema, legacySchema, 'dist legacy schema must match source');

	const expectedMetadata = { type: 'string', minLength: 1, maxLength: 256 };
	for (const [label, schema] of [['systems/manifest.schema.json', manifestSchema], ['systems/schema.json', legacySchema]]) {
		for (const key of ['author', 'license']) {
			assert.deepEqual(schema.properties[key], expectedMetadata, `${label}: properties.${key}`);
			assert.equal(schema.required.includes(key), false, `${label}: ${key} must stay optional`);
		}
	}

	const names = await listManifests(path.join(ROOT, 'systems'));
	const requiredPublic = [
		'efi-shell-canvas-vga.json', 'efi-shell-canvas-vga.vnext.json',
		'efi-shell-uboot-qfw-probe.json', 'efi-shell-uboot.json', 'efi-shell.json',
		'freebsd.json', 'linux.json', 'windows.json',
	];
	for (const name of requiredPublic) {
		assert.ok(names.includes(name), `expected public manifest ${name}, found ${names.join(', ')}`);
	}
	assert.ok(names.length >= requiredPublic.length, `expected all public manifests, found ${names.join(', ')}`);
	assert.deepEqual(await listManifests(path.join(DIST, 'systems')), names, 'dist/systems must mirror systems/*.json');
	const base = new URL('https://forge.launchpage.pl/systems/');
	for (const name of names) {
		const sourceBytes = await fs.readFile(path.join(ROOT, 'systems', name));
		const distBytes = await fs.readFile(path.join(DIST, 'systems', name));
		assert.ok(sourceBytes.equals(distBytes), `dist/systems/${name} must match systems/${name}`);
		const config = JSON.parse(sourceBytes.toString('utf8'));
		for (const key of ['author', 'license']) {
			assert.equal(typeof config[key], 'string', `${name}: ${key} must be a string`);
			assert.ok(config[key].trim().length > 0, `${name}: ${key} must not be empty`);
			assert.ok(config[key].length <= 256, `${name}: ${key} must be at most 256 characters`);
		}
		assert.equal(config.author, 'Szymon Izdebski', name);
		assert.equal(config.license, 'BSD-3-Clause', name);

		const manifestSchemaResult = validateJsonSchema(manifestSchema, config);
		assert.equal(manifestSchemaResult.valid, true, `${name}: manifest.schema.json: ${manifestSchemaResult.errors.join('; ')}`);
		const validated = vnext.validateManifest(config, { base });
		assert.equal(validated.valid, true, `${name}: ${validated.errors.join('; ')}`);
		assert.equal(validated.value.author, config.author, name);
		assert.equal(validated.value.license, config.license, name);

		// The same metadata values are accepted by the legacy forge-system/v1
		// schema and validator; those stay optional for minimal configs.
		const legacyEquivalent = {
			schema: 'forge-system/v1', name: config.name, engine: 'qemu-wasm', memory: config.memory,
			kernel: './bzImage', author: config.author, license: config.license,
		};
		const legacySchemaResult = validateJsonSchema(legacySchema, legacyEquivalent);
		assert.equal(legacySchemaResult.valid, true, `${name}: schema.json: ${legacySchemaResult.errors.join('; ')}`);
		const legacyResult = Forge.validateSystem(legacyEquivalent, { base });
		assert.equal(legacyResult.valid, true, `${name}: ${legacyResult.errors.join('; ')}`);
		assert.equal(legacyResult.value.author, config.author, name);
		assert.equal(legacyResult.value.license, config.license, name);
	}
});

test('systems ships the BSD-3-Clause license text alongside the manifests', async () => {
	const source = await fs.readFile(path.join(ROOT, 'systems', 'LICENSE'));
	const dist = await fs.readFile(path.join(DIST, 'systems', 'LICENSE'));
	assert.ok(source.equals(dist), 'dist/systems/LICENSE must match systems/LICENSE');
	const license = source.toString('utf8');
	assert.match(license, /^BSD 3-Clause License\r?\n/);
	assert.match(license, /Copyright \(c\) 2026, Szymon Izdebski\r?\nAll rights reserved\./);
	assert.match(license, /Redistribution and use in source and binary forms, with or without\r?\nmodification, are permitted/);
	assert.match(license, /1\. Redistributions of source code must retain the above copyright notice/);
	assert.match(license, /2\. Redistributions in binary form must reproduce the above copyright notice/);
	assert.match(license, /3\. Neither the name of the copyright holder nor the names of its\r?\n   contributors may be used to endorse or promote products/);
	assert.match(license, /THIS SOFTWARE IS PROVIDED BY THE COPYRIGHT HOLDERS AND CONTRIBUTORS "AS IS"/);
	assert.match(license, /IN NO EVENT SHALL THE COPYRIGHT HOLDER OR CONTRIBUTORS BE LIABLE/);
});

test('author and license schemas and validators accept non-empty strings and reject empty or non-string values', async () => {
	const vnext = await getForgeVNext();
	const manifestSchema = await readManifestSchema();
	const legacySchema = JSON.parse(await fs.readFile(path.join(ROOT, 'systems', 'schema.json'), 'utf8'));
	const base = new URL('https://forge.launchpage.pl/systems/');
	const validManifest = {
		schema: 'forge-manifest/v1', name: 'metadata-test', memory: 134217728,
		firmware: 'bios', kernel: './bzImage',
		author: 'Example Author', license: 'Example-License',
	};
	const legacyBase = {
		schema: 'forge-system/v1', name: 'metadata-test', engine: 'qemu-wasm',
		memory: 134217728, kernel: './bzImage',
	};

	// Metadata is optional and any non-empty string up to 256 characters is accepted.
	const { author: _author, license: _license, ...manifestWithoutMetadata } = validManifest;
	assert.equal(validateJsonSchema(manifestSchema, manifestWithoutMetadata).valid, true);
	assert.equal(vnext.validateManifest(manifestWithoutMetadata, { base }).valid, true);
	assert.equal(validateJsonSchema(legacySchema, legacyBase).valid, true);
	assert.equal(Forge.validateSystem(legacyBase, { base }).valid, true);

	assert.equal(validateJsonSchema(manifestSchema, validManifest).valid, true);
	const validResult = vnext.validateManifest(validManifest, { base });
	assert.equal(validResult.valid, true, validResult.errors.join('; '));
	assert.equal(validResult.value.author, 'Example Author');
	assert.equal(validResult.value.license, 'Example-License');
	const validLegacy = Forge.validateSystem({ ...legacyBase, ...validManifest, schema: 'forge-system/v1', engine: 'qemu-wasm' }, { base });
	assert.equal(validLegacy.valid, true, validLegacy.errors.join('; '));
	assert.equal(validLegacy.value.author, 'Example Author');
	assert.equal(validLegacy.value.license, 'Example-License');
	for (const key of ['author', 'license']) {
		const maxManifest = { ...validManifest, [key]: 'x'.repeat(256) };
		assert.equal(validateJsonSchema(manifestSchema, maxManifest).valid, true, `${key}: schema 256 chars`);
		assert.equal(vnext.validateManifest(maxManifest, { base }).valid, true, `${key}: validator 256 chars`);
		const maxLegacy = { ...legacyBase, [key]: 'x'.repeat(256) };
		assert.equal(validateJsonSchema(legacySchema, maxLegacy).valid, true, `${key}: legacy schema 256 chars`);
		assert.equal(Forge.validateSystem(maxLegacy, { base }).valid, true, `${key}: legacy validator 256 chars`);
	}

	const schemaInvalidValues = [
		['empty string', ''], ['number', 123], ['null', null], ['boolean', true],
		['array', ['Example']], ['object', { value: 'Example' }], ['overlong string', 'x'.repeat(257)],
	];
	for (const key of ['author', 'license']) {
		for (const [label, bad] of schemaInvalidValues) {
			const badManifest = { ...validManifest, [key]: bad };
			const schemaResult = validateJsonSchema(manifestSchema, badManifest);
			assert.equal(schemaResult.valid, false, `manifest schema must reject ${key} ${label}`);
			const vnextResult = vnext.validateManifest(badManifest, { base });
			assert.equal(vnextResult.valid, false, `vnext must reject ${key} ${label}`);
			assert.ok(vnextResult.errors.some((error) => error.includes(key)), `vnext ${key} ${label}: ${vnextResult.errors.join('; ')}`);

			const badLegacy = { ...legacyBase, [key]: bad };
			assert.equal(validateJsonSchema(legacySchema, badLegacy).valid, false, `legacy schema must reject ${key} ${label}`);
			const legacyResult = Forge.validateSystem(badLegacy, { base });
			assert.equal(legacyResult.valid, false, `legacy validator must reject ${key} ${label}`);
			assert.ok(legacyResult.errors.some((error) => error.includes(key)), `legacy ${key} ${label}: ${legacyResult.errors.join('; ')}`);
		}
		// Validators also reject whitespace-only metadata as empty.
		const blankManifest = { ...validManifest, [key]: '   ' };
		const blankVnext = vnext.validateManifest(blankManifest, { base });
		assert.equal(blankVnext.valid, false, `vnext must reject blank ${key}`);
		assert.ok(blankVnext.errors.some((error) => error.includes(key)), blankVnext.errors.join('; '));
		const blankLegacy = Forge.validateSystem({ ...legacyBase, [key]: '   ' }, { base });
		assert.equal(blankLegacy.valid, false, `legacy validator must reject blank ${key}`);
		assert.ok(blankLegacy.errors.some((error) => error.includes(key)), blankLegacy.errors.join('; '));
	}
});

test('unbootable *-template manifests validate only through the explicit template exemption and cannot be started', async () => {
	const vnext = await getForgeVNext();
	const schema = await readManifestSchema();
	const base = new URL('https://forge.launchpage.pl/systems/');

	for (const name of ['freebsd.json', 'windows.json']) {
		const config = JSON.parse(await fs.readFile(path.join(ROOT, 'systems', name), 'utf8'));
		assert.equal(config.schema, 'forge-manifest/v1', name);
		assert.match(config.name, /-template$/, name);
		assert.equal(config.engine, undefined, name);
		assert.notEqual(config.template, true, name);
		assert.equal(config.kernel, undefined, name);
		assert.equal(config.firmware, 'bios', name);
		assert.deepEqual(config.media, [], name);

		const validated = vnext.validateManifest(config, { base });
		assert.equal(validated.valid, true, `${name}: ${validated.errors.join('; ')}`);
		assert.equal(validateJsonSchema(schema, config).valid, true, `${name} must pass manifest.schema.json`);

		await assert.rejects(
			vnext.create({ manifest: config, baseUrl: base.href }),
			(err) => err instanceof vnext.errors.ForgeManifestError
				&& err.message.includes(config.name)
				&& /is an unbootable template and cannot be started/.test(err.message)
				&& /copy it, add a boot source, and remove the "-template" suffix from name/.test(err.message),
			`${name} must not be startable`,
		);
	}

	const schemaInvalid = {
		schema: 'forge-manifest/v1', name: 'no-boot', memory: 134217728,
		firmware: 'bios', media: [],
	};
	const validatedInvalid = vnext.validateManifest(schemaInvalid, { base });
	assert.equal(validatedInvalid.valid, false);
	assert.match(validatedInvalid.errors[0], /needs a boot source.*only unbootable templates named "\*-template" are exempt/);
	const schemaResult = validateJsonSchema(schema, schemaInvalid);
	assert.equal(schemaResult.valid, false, 'manifest.schema.json must reject ordinary manifest without boot source');
	assert.ok(schemaResult.errors.some((error) => /name/.test(error)), schemaResult.errors.join('; '));

	// Suffix must be exactly "-template" and template:true stays rejected.
	const wrongSuffix = { ...schemaInvalid, name: 'template-extra' };
	assert.equal(vnext.validateManifest(wrongSuffix, { base }).valid, false);
	assert.equal(validateJsonSchema(schema, wrongSuffix).valid, false);
	const templateFlag = {
		schema: 'forge-manifest/v1', name: 'blank-template', memory: 134217728,
		firmware: 'bios', media: [], template: true,
	};
	assert.equal(vnext.validateManifest(templateFlag, { base }).valid, false);
	assert.match(vnext.validateManifest(templateFlag, { base }).errors[0], /template must be false or omitted/);
	assert.equal(validateJsonSchema(schema, templateFlag).valid, false);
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
			Forge.create({ system: `${srv.url}/windows.json`, baseUrl: pathToFileURL(path.join(DIST, 'forge.legacy.js')).href }),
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
			baseUrl: pathToFileURL(path.join(DIST, 'forge.legacy.js')).href,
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
			Forge.create({ system: `${srv.url}/big.json`, baseUrl: pathToFileURL(path.join(DIST, 'forge.legacy.js')).href }),
			/too large/
		);
	} finally {
		srv.server.close();
		await fs.rm(dir, { recursive: true, force: true });
	}
});

test('static distribution has required public URLs', async () => {
	for (const file of [
		'forge.js', 'forge.global.js', 'forge.esm.js', 'forge.legacy.js',
		'vnext.js', 'vnext.worker.js',
		'systems/manifest.schema.json', 'systems/efi-shell-canvas-vga.vnext.json',
		'machine/eos.wasm', 'machine/eos.js', 'machine/eos-host.js',
		'systems/linux.json', 'systems/freebsd.json', 'systems/windows.json', 'systems/efi-shell.json',
		'systems/efi-shell-uboot.json', 'systems/efi-shell-canvas-vga.json',
		'systems/efi-shell-uboot-qfw-probe.json', 'systems/schema.json', 'docs/index.html', 'LICENSE.txt', 'THIRD-PARTY.md',
		'examples/forge/index.html', 'examples/forge/README.md',
	]) {
		const stat = await fs.stat(path.join(DIST, file));
		assert.ok(stat.size > 0, `${file} must be non-empty`);
	}
});

test('static distribution has required QEMU WASM and firmware URLs when staged', async (t) => {
	if (!(await pathExists(path.join(DIST, 'machine/qemu.wasm')))) {
		t.skip('QEMU WASM assets are absent (vendor/qemu_wasm is gitignored; stage them with npm run qemu-assets and rebuild dist)');
		return;
	}
	if (!(await pathExists(path.join(DIST, 'machine/firmware/u-boot-x86_64-qfwprobe.rom')))) {
		t.skip('U-Boot QFW firmware assets are absent (stage them with npm run firmware and rebuild dist)');
		return;
	}
	for (const file of [
		'machine/qemu.wasm', 'machine/qemu.js', 'machine/qemu.worker.js',
		'machine/firmware/u-boot-x86_64-qfwprobe.rom', 'machine/firmware/shellx64-bzimage.bin',
	]) {
		const stat = await fs.stat(path.join(DIST, file));
		assert.ok(stat.size > 0, `${file} must be non-empty`);
	}
});

test('example pages use the vnext public SDK, not the internal host API', async () => {
	const source = await fs.readFile(path.join(ROOT, 'examples/forge/index.html'), 'utf8');
	const esmExample = await fs.readFile(path.join(DIST, 'examples/forge/index.html'), 'utf8');
	assert.equal(esmExample, source, 'dist example must match the source example');
	assert.match(esmExample, /import Forge from '\/forge\.js'/);
	assert.match(esmExample, /Forge\.create/);
	assert.match(esmExample, /manifest: '\/systems\/linux\.json'/);
	assert.match(esmExample, /vm\.on\('',/);
	assert.match(esmExample, /vm\.serial\.send\(/);
	assert.match(esmExample, /vm\.display\.mount\(/);
	assert.doesNotMatch(esmExample, /\bsystem:/);
	assert.doesNotMatch(esmExample, /qemuModule|engineFactory/);
	assert.doesNotMatch(esmExample, /\bengine:/);
	assert.doesNotMatch(esmExample, /\/src\//);
	assert.doesNotMatch(esmExample, /\/lib\/host/);
	assert.doesNotMatch(esmExample, /uboot-qfw-probe/);
	assert.doesNotMatch(esmExample, /efi-shell-canvas-vga\.vnext/);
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

test('QEMU PTY input is queued, wakes waiting readers and reaches guest stdin', async () => {
	const jsUrl = pathToFileURL(path.join(ROOT, 'tests/fixtures/capturing-qemu-module.mjs')).href;
	const machine = new QemuMachine({
		qemuJsUrl: jsUrl,
		qemuWasmUrl: 'https://forge.example/machine/qemu.wasm',
		qemuWorkerUrl: 'https://forge.example/machine/qemu.worker.js',
	});
	await machine.init();
	const pty = capturedConfig().pty;

	// Same contract QEMU's Emscripten TTY uses: empty read, then wait for
	// onReadable() before calling read(length) again.
	assert.equal(pty.readable, false);
	assert.deepEqual([...pty.read(64)], []);
	let wakeups = 0;
	const waiter = pty.onReadable(() => { wakeups++; });

	machine.keyboard_send_text('ver\r');
	assert.equal(wakeups, 1, 'queued input must wake the pending guest read');
	assert.equal(pty.readable, true);
	assert.equal(new TextDecoder().decode(pty.read(2)), 've', 'read(length) must honour the TTY buffer size');
	assert.equal(pty.readable, true);
	assert.equal(new TextDecoder().decode(pty.read(64)), 'r\r');
	assert.equal(pty.readable, false, 'an empty queue must not look readable');
	assert.equal(wakeups, 1, 'reading guest input must not re-notify the waiter');

	// Output bridge is unchanged: guest -> host serial events.
	const serial = [];
	machine.add_listener('serial0-output-byte', (byte) => serial.push(byte));
	pty.write(new Uint8Array([0x48, 0x69]));
	assert.deepEqual(serial, [0x48, 0x69]);

	// Disposed waiters are not called again; later input stays queued.
	waiter.dispose();
	machine.keyboard_send_text('ls\r');
	assert.equal(wakeups, 1);
	assert.equal(new TextDecoder().decode(pty.read(8)), 'ls\r');
});

test('EFI Shell prompt never injects automatic COM1 input on any display', async () => {
	const jsUrl = pathToFileURL(path.join(ROOT, 'tests/fixtures/capturing-qemu-module.mjs')).href;
	const canvas = { tagName: 'CANVAS' };
	const enc = new TextEncoder();
	const cases = [
		{ name: 'canvas display', display_backend: 'sdl', screen: { container: { tagName: 'DIV', querySelector: () => canvas } } },
		{ name: 'serial-only display' },
	];
	for (const scenario of cases) {
		const machine = new QemuMachine({
			qemuJsUrl: jsUrl,
			qemuWasmUrl: 'https://forge.example/machine/qemu.wasm',
			...scenario,
		});
		await machine.init();
		const pty = capturedConfig().pty;
		pty.write(enc.encode('Shell> '));
		await new Promise((resolve) => setTimeout(resolve, 10));
		assert.equal(pty.read(8).length, 0, `${scenario.name}: no boot-kick Enter on Shell> prompt`);
		await machine.destroy();
	}

	// Explicit host input still works; the prompt does not add anything to it.
	const typed = new QemuMachine({
		qemuJsUrl: jsUrl,
		qemuWasmUrl: 'https://forge.example/machine/qemu.wasm',
		display_backend: 'sdl',
		screen: { container: { tagName: 'DIV', querySelector: () => canvas } },
	});
	await typed.init();
	const typedPty = capturedConfig().pty;
	typed.keyboard_send_text('help\r');
	assert.equal(new TextDecoder().decode(typedPty.read(16)), 'help\r');
	typedPty.write(enc.encode('Shell> '));
	await new Promise((resolve) => setTimeout(resolve, 10));
	assert.equal(typedPty.read(8).length, 0, 'a prompt after host input must not inject extra input');
	await typed.destroy();
});

test('QEMU PTY keeps input queued before init and receives the same instance', async () => {
	const jsUrl = pathToFileURL(path.join(ROOT, 'tests/fixtures/capturing-qemu-module.mjs')).href;
	const machine = new QemuMachine({
		qemuJsUrl: jsUrl,
		qemuWasmUrl: 'https://forge.example/machine/qemu.wasm',
	});
	machine._prepareAssets = async () => ({ files: [], args: [] });

	// Host may type while assets are still downloading.
	machine.keyboard_send_text('fs0:\r');
	await machine.init();
	const pty = capturedConfig().pty;
	assert.equal(pty, machine._pty);
	assert.equal(new TextDecoder().decode(pty.read(16)), 'fs0:\r');
});

test('QEMU scancode input is translated to serial characters', () => {
	const machine = new QemuMachine({});
	// v e r Enter (XT set 1 make codes)
	machine.keyboard_send_scancodes([0x2f, 0x12, 0x13, 0x1c]);
	assert.equal(new TextDecoder().decode(machine._pty.read(16)), 'ver\r');

	// Left Shift held across calls, released by its break code.
	machine.keyboard_send_scancodes([0x2a, 0x2f]);
	machine.keyboard_send_scancodes([0xaa, 0x2f]);
	assert.equal(new TextDecoder().decode(machine._pty.read(16)), 'Vv');

	// Shifted digit, key-up of a regular key and extended keys are handled.
	machine.keyboard_send_scancodes([0x2a, 0x02, 0xaa, 0x83, 0xe0, 0x48, 0xe0, 0xc8, 0x12]);
	assert.equal(new TextDecoder().decode(machine._pty.read(16)), '!e');

	// Empty or invalid input is ignored, not thrown.
	assert.equal(machine.keyboard_send_scancodes(null), 0);
	assert.equal(machine.keyboard_send_text(''), 0);
	assert.equal(machine._pty.readable, false);
});

test('QEMU module can attach a hard disk as IDE for U-Boot EFI tests', async () => {
	const machine = new QemuMachine({
		media: [{ type: 'hda', url: 'https://forge.example/disk.img', interface: 'ide' }],
	});
	machine._fetch = async () => {};
	const { args } = await machine._prepareAssets();
	assert.ok(args.includes('-drive'));
	assert.ok(args.some((arg) => /^if=ide,index=0,media=disk,format=raw,file=/.test(arg)), args.join(' '));

	const virtio = new QemuMachine({
		media: [{ type: 'hda', url: 'https://forge.example/disk.img' }],
	});
	virtio._fetch = async () => {};
	const virtioArgs = (await virtio._prepareAssets()).args;
	assert.ok(virtioArgs.some((arg) => /^if=virtio,format=raw,file=/.test(arg)), virtioArgs.join(' '));

	const modern = new QemuMachine({
		media: [{ type: 'hda', url: 'https://forge.example/disk.img', transport: 'modern' }],
	});
	modern._fetch = async () => {};
	const modernArgs = (await modern._prepareAssets()).args;
	assert.ok(modernArgs.some((arg) => /^if=none,id=hd0,media=disk,format=raw,file=/.test(arg)), modernArgs.join(' '));
	assert.ok(modernArgs.some((arg) => /^virtio-blk-pci,drive=hd0,disable-legacy=on,disable-modern=off$/.test(arg)), modernArgs.join(' '));
});

test('QEMU module rejects OVMF pflash options and UEFI without ROM; keeps U-Boot ROM path', async () => {
	const pflash = new QemuMachine({
		ovmf_code: { url: 'https://forge.example/OVMF_CODE.fd' },
		ovmf_vars: { url: 'https://forge.example/OVMF_VARS.fd' },
	});
	await assert.rejects(() => pflash._prepareAssets(), /OVMF backend removed; use firmware:"uefi" with uefi\.rom/);

	const missingRom = new QemuMachine({ firmware: 'uefi' });
	await assert.rejects(() => missingRom._prepareAssets(), /uefi\.rom/);

	const uboot = new QemuMachine({
		firmware: 'uefi',
		uefi_rom: { url: 'https://forge.example/u-boot-x86_64.rom' },
		vga_bios: { url: 'https://forge.example/vgabios-stdvga.bin' },
	});
	uboot._fetch = async () => {};
	const { args } = await uboot._prepareAssets();
	const biosIndex = args.indexOf('-bios');
	assert.ok(biosIndex >= 0, args.join(' '));
	assert.equal(args[biosIndex + 1], '/pack/uefi-rom.bin');
	assert.equal(args.some((arg) => /OVMF|pflash/i.test(arg)), false, args.join(' '));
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
	// Emscripten #22442: the pinned emsdk proxies HTML5 input callbacks to the
	// pthread synchronously and deadlocks under PROXY_TO_PTHREAD. The build must
	// patch callback.c (not wrap JS callbacks) and force libhtml5.a to rebuild.
	assert.match(script, /system\/lib\/html5\/callback\.c/);
	assert.match(script, /emscripten_proxy_async\(q, t, do_callback, arg\)/);
	assert.match(script, /Temporary workaround for Emscripten #22442 mouse callback deadlock \(PROXY_TO_PTHREAD\); replace with proper upstream fix\./);
	assert.match(script, /embuilder\.py build libhtml5 --force/);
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
	// Read the FORG descriptor/pixels from shared HEAP on rAF; do not call into
	// WASM per frame because QEMU's display-resize path can deadlock the page.
	assert.match(source, /_forgen_get_framebuffer/);
	assert.match(source, /HEAPU32/);
	assert.match(source, /HEAPU8/);
	assert.match(source, /requestAnimationFrame/);
	assert.match(source, /createImageData/);
	assert.match(source, /putImageData/);
	assert.doesNotMatch(source, /_forgen_capture_framebuffer/);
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

test('default EFI shell system uses Das U-Boot ROM, forge-manifest/v1 and no OVMF pflash fields', async () => {
	const config = JSON.parse(await fs.readFile(path.join(ROOT, 'systems', 'efi-shell.json'), 'utf8'));
	const vnext = await getForgeVNext();
	const schema = await readManifestSchema();
	assert.equal(config.schema, 'forge-manifest/v1');
	assert.equal(config.engine, undefined);
	assert.equal(config.firmware, 'uefi');
	assert.equal(config.uefi?.backend, 'u-boot');
	assert.equal(config.uefi?.rom, '../machine/firmware/u-boot-x86_64.rom');
	assert.equal(config.memory, 134217728);
	assert.equal(config.bootOrder, 'hdd');
	assert.deepEqual(config.media, [
		{ type: 'hda', url: '../machine/firmware/efi-superfloppy.img', transport: 'modern' },
	]);
	assert.equal(config.ovmfCode, undefined);
	assert.equal(config.ovmfVars, undefined);
	assert.equal(config.uefi?.code, undefined);
	assert.equal(config.uefi?.vars, undefined);
	const schemaResult = validateJsonSchema(schema, config);
	assert.equal(schemaResult.valid, true, schemaResult.errors.join('; '));
	const result = vnext.validateManifest(config, { base: new URL('https://forge.launchpage.pl/systems/') });
	assert.equal(result.valid, true, result.errors.join('; '));
});

test('schema supports BIOS and U-Boot ROM UEFI and rejects OVMF with migration error', async () => {
	const base = {
		schema: 'forge-system/v1',
		name: 'firmware-test',
		engine: 'qemu-wasm',
		memory: 64 * 1024 * 1024,
		firmware: 'uefi',
		media: [{ type: 'hda', url: 'disk.img' }],
	};
	const { server, url } = await serve(path.join(ROOT, 'dist'));
	try {
		const res = await fetch(`${url}/systems/schema.json`);
		assert.ok(res.ok);
		const schema = await res.json();
		assert.deepEqual(schema.properties.uefi.properties.backend, { enum: ['u-boot'] });
		assert.equal(schema.properties.uefi.properties.code, undefined);
		assert.equal(schema.properties.uefi.properties.vars, undefined);
		assert.equal(schema.properties.ovmfCode, undefined);
		assert.equal(schema.properties.ovmfVars, undefined);
		const validate = (system) => Forge.validateSystem(system, {
			base: url,
			systemUrl: `${url}/systems/test.json`,
		});
		const valid = (system) => {
			const result = validate(system);
			assert.equal(result.valid, true, result.errors.join('; '));
		};
		const invalid = (system, expected) => {
			const result = validate(system);
			assert.equal(result.valid, false);
			assert.ok(result.errors.some((e) => expected.test(e)), result.errors.join('; '));
		};
		// BIOS and U-Boot ROM UEFI remain accepted.
		valid({ ...base, uefi: { backend: 'u-boot', rom: 'firmware/u-boot.rom' } });
		valid({ ...base, firmware: 'bios' });
		valid({ ...base, uefi: { backend: 'u-boot', rom: 'firmware/u-boot.rom' }, media: [{ type: 'hda', url: 'disk.img', interface: 'ide' }] });
		valid({ ...base, uefi: { backend: 'u-boot', rom: 'firmware/u-boot.rom' }, media: [{ type: 'hda', url: 'disk.img', transport: 'modern' }] });
		// OVMF pflash and its old aliases are rejected with a migration error.
		const migration = /OVMF backend removed; use firmware:"uefi" with uefi\.rom/;
		invalid({ ...base, uefi: { backend: 'ovmf', code: 'firmware/OVMF_CODE.fd', vars: 'firmware/OVMF_VARS.fd' } }, migration);
		invalid({ ...base, uefi: { backend: 'ovmf', rom: 'firmware/u-boot.rom' } }, migration);
		invalid({ ...base, uefi: { backend: 'u-boot', rom: 'firmware/u-boot.rom', code: 'firmware/OVMF_CODE.fd' } }, migration);
		invalid({ ...base, uefi: { backend: 'u-boot', rom: 'firmware/u-boot.rom', vars: 'firmware/OVMF_VARS.fd' } }, migration);
		invalid({ ...base, ovmfCode: 'firmware/OVMF_CODE.fd', ovmfVars: 'firmware/OVMF_VARS.fd' }, migration);
		invalid({ ...base, firmware: 'bios', uefi: { backend: 'ovmf' } }, migration);
		// Invalid combinations are rejected.
		invalid({ ...base }, /uefi\.rom/);
		invalid({ ...base, uefi: { backend: 'tianocore', rom: 'firmware/u-boot.rom' } }, /u-boot/);
		invalid({ ...base, firmware: 'bios', uefi: { rom: 'a.bin' } }, /require/);
		invalid({ ...base, uefi: { backend: 'u-boot', rom: 'firmware/u-boot.rom' }, media: [{ type: 'hda', url: 'disk.img', interface: 'scsi' }] }, /interface/);
		invalid({ ...base, uefi: { backend: 'u-boot', rom: 'firmware/u-boot.rom' }, media: [{ type: 'hda', url: 'disk.img', transport: 'legacy' }] }, /transport/);
	} finally {
		server.close();
	}
});

test('system and manifest schemas drop OVMF fields and require uefi.rom for firmware uefi', async () => {
	for (const rel of ['systems/schema.json', 'systems/manifest.schema.json']) {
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
	}
});

test('dist ships no OVMF pflash firmware assets', async () => {
	const firmwareDir = path.join(DIST, 'machine', 'firmware');
	if (!(await pathExists(firmwareDir))) return;
	const entries = await fs.readdir(firmwareDir);
	assert.equal(entries.some((name) => /^OVMF/i.test(name)), false, `OVMF assets must not ship in dist: ${entries.join(', ')}`);
});

test('.gitattributes pins LF endings and the firmware build chain stages all artifacts', async () => {
	const attrs = await fs.readFile(path.join(ROOT, '.gitattributes'), 'utf8');
	assert.match(attrs, /^\* text=auto eol=lf$/m);
	assert.match(attrs, /^\*\.sh text eol=lf$/m);
	const scriptsDir = path.join(ROOT, 'scripts');
	const shellScripts = (await fs.readdir(scriptsDir)).filter((entry) => entry.endsWith('.sh')).sort();
	assert.ok(shellScripts.includes('build-firmware.sh'));
	for (const name of shellScripts) {
		const bytes = await fs.readFile(path.join(scriptsDir, name));
		assert.equal(bytes.includes(0x0d), false, `scripts/${name} must use LF line endings`);
	}

	const pkg = JSON.parse(await fs.readFile(path.join(ROOT, 'package.json'), 'utf8'));
	assert.equal(pkg.scripts.firmware, 'bash scripts/build-firmware.sh');
	const chain = await fs.readFile(path.join(ROOT, 'scripts', 'build-firmware.sh'), 'utf8');
	const order = ['build-u-boot-firmware.sh', 'build-efi-shell-image.sh', 'build-uboot-qfw-firmware.sh']
		.map((name) => chain.indexOf(`bash scripts/${name}`));
	assert.ok(order.every((index) => index >= 0), 'firmware chain must call every prerequisite script');
	assert.deepEqual(order, [...order].sort((a, b) => a - b), 'firmware scripts must run in dependency order');
	const shellScript = await fs.readFile(path.join(ROOT, 'scripts', 'build-efi-shell-image.sh'), 'utf8');
	assert.match(shellScript, /cp "\$TMP\/\$SHELL_FILE" "\$OUT_SHELL"/);
	assert.match(shellScript, /efi-superfloppy\.img/);
	const syntax = spawnSync('bash', ['-n'], { input: chain, encoding: 'utf8' });
	assert.equal(syntax.status, 0, syntax.stderr);
});

test('U-Boot firmware build script pins sources and records provenance', async () => {
	const script = await fs.readFile(path.join(ROOT, 'scripts/build-u-boot-firmware.sh'), 'utf8');
	assert.match(script, /qemu-x86_64_defconfig/);
	assert.match(script, /CONFIG_EFI_LOADER/);
	assert.match(script, /u-boot-x86_64\.rom/);
	assert.match(script, /sha256/);
	assert.match(script, /docker/);
	assert.match(script, /U_BOOT_BOOTCMD/);
	assert.match(script, /CONFIG_VIRTIO_PCI_LEGACY/);
	assert.match(script, /U_BOOT_CONFIG/);
	assert.match(script, /U_BOOT_ARTIFACT/);
	// A stray apostrophe in the single-quoted Docker payload used to escape
	// the quote and execute config commands on the host instead.
	const syntax = spawnSync('bash', ['-n'], { input: script, encoding: 'utf8' });
	assert.equal(syntax.status, 0, syntax.stderr);
});

test('EFI shell disk build script pins the shell and creates an ESP', async () => {
	const script = await fs.readFile(path.join(ROOT, 'scripts/build-efi-shell-image.sh'), 'utf8');
	assert.match(script, /shellx64\.efi/);
	assert.match(script, /SHELL_SHA256/);
	assert.match(script, /EF00/);
	assert.match(script, /EFI\/BOOT\/BOOTX64\.EFI/);
});

test('U-Boot ROM and EFI disk artifacts have consistent provenance metadata', async (t) => {
	const firmwareDir = path.join(ROOT, 'vendor', 'qemu_wasm', 'firmware');
	if (!(await pathExists(firmwareDir))) {
		t.skip('QEMU WASM firmware assets are absent (vendor/qemu_wasm is gitignored; stage them with npm run qemu-assets)');
		return;
	}
	const romPath = path.join(firmwareDir, 'u-boot-x86_64.rom');
	const metaPath = path.join(firmwareDir, 'u-boot-x86_64.meta.json');
	const rom = await fs.readFile(romPath);
	const meta = JSON.parse(await fs.readFile(metaPath, 'utf8'));
	assert.equal(meta.artifact, 'u-boot-x86_64.rom');
	assert.equal(meta.source_ref, 'v2024.10');
	assert.match(meta.source_commit, /^[0-9a-f]{40}$/);
	assert.equal(meta.config, 'qemu-x86_64_defconfig');
	assert.match(meta.boot_command, /virtio scan/);
	assert.match(meta.boot_command, /bootefi/);
	assert.equal(meta.size_bytes, rom.length);
	const crypto = await import('node:crypto');
	assert.equal(meta.sha256, crypto.createHash('sha256').update(rom).digest('hex'));

	const diskPath = path.join(firmwareDir, 'efi-shell-disk.img');
	const diskMetaPath = path.join(firmwareDir, 'efi-shell-disk.meta.json');
	const disk = await fs.readFile(diskPath);
	const diskMeta = JSON.parse(await fs.readFile(diskMetaPath, 'utf8'));
	assert.equal(diskMeta.shell_sha256, '4922d9885ac92d8ab58e5da4eb8ad6cbfbe651ea9cdc03a1ba67355e5ede83b1');
	assert.equal(diskMeta.size_bytes, disk.length);
	assert.equal(diskMeta.disk_sha256, crypto.createHash('sha256').update(disk).digest('hex'));
	assert.equal(diskMeta.efi_path, 'EFI/BOOT/BOOTX64.EFI');
	// The ESP is smaller than 65536 sectors, so FAT16 must use the 16-bit
	// total-sector field at offset 19 (not the 32-bit field at offset 32).
	const espBootSector = 2048 * 512;
	assert.equal(disk.readUInt16LE(espBootSector + 19), 63454);
	assert.equal(disk.readUInt32LE(espBootSector + 32), 0);

	// GPT protective MBR + EF00 partition entry.
	assert.equal(disk[510], 0x55);
	assert.equal(disk[511], 0xaa);
	assert.equal(disk[450], 0xee); // protective MBR partition type
	// EFI System Partition type GUID C12A7328-F81F-11D2-BA4B-00A0C93EC93B,
	// stored by GPT in mixed-endian form in the first partition entry at LBA 2.
	const espGuid = Buffer.from('28732ac11ff8d211ba4b00a0c93ec93b', 'hex');
	assert.ok(disk.slice(1024, 1024 + 128).subarray(0, 16).equals(espGuid), 'EFI System Partition GUID not found');

	const floppyPath = path.join(firmwareDir, 'efi-superfloppy.img');
	const floppyMetaPath = path.join(firmwareDir, 'efi-superfloppy.meta.json');
	const floppy = await fs.readFile(floppyPath);
	const floppyMeta = JSON.parse(await fs.readFile(floppyMetaPath, 'utf8'));
	assert.equal(floppyMeta.shell_sha256, '4922d9885ac92d8ab58e5da4eb8ad6cbfbe651ea9cdc03a1ba67355e5ede83b1');
	assert.equal(floppyMeta.size_bytes, floppy.length);
	assert.equal(floppyMeta.disk_sha256, crypto.createHash('sha256').update(floppy).digest('hex'));
	assert.equal(floppyMeta.efi_path, 'EFI/BOOT/BOOTX64.EFI');
	assert.equal(floppy.length, 16 * 1024 * 1024);
	assert.equal(floppy.readUInt32LE(28), 0); // hidden sectors for an unpartitioned superfloppy
	assert.equal(floppy.readUInt16LE(19), 32768); // FAT16 total sector count
	assert.equal(floppy.readUInt32LE(32), 0);
});

test('QEMU init is single-flight and emits emulator-loaded once after ready', async () => {
	const fixtureUrl = pathToFileURL(path.join(ROOT, 'tests', 'fixtures', 'slow-qemu-module.mjs')).href;
	const fixture = await import(fixtureUrl);
	const machine = new QemuMachine({
		qemuJsUrl: fixtureUrl,
		qemuWasmUrl: 'https://forge.example/machine/qemu.wasm',
		qemuWorkerUrl: 'https://forge.example/machine/qemu.worker.js',
	});
	machine._prepareAssets = async () => ({ files: [], args: [] });
	const loaded = [];
	const serial = [];
	machine.add_listener('emulator-loaded', () => loaded.push({ ready: machine.ready, module: machine.module }));
	machine.add_listener('serial0-output-byte', (byte) => serial.push(byte));

	const [first, second] = await Promise.all([machine.init(), machine.init()]);
	assert.equal(fixture.slowCalls(), 1, 'concurrent init() callers must share one factory call');
	assert.equal(first, second);
	assert.deepEqual(first, { ok: true });
	assert.equal(machine.ready, true);
	assert.deepEqual(loaded, [{ ready: true, module: first }], 'emulator-loaded fires once, after ready');
	assert.equal(fixture.slowConfig().onRuntimeInitialized, undefined);
	fixture.slowConfig().print('serial must not go through Emscripten print');
	assert.deepEqual(serial, [], 'Emscripten print must not duplicate PTY serial bytes');

	await machine.run();
	await machine.run();
	assert.equal(fixture.slowCalls(), 1, 'run() must reuse the initialized module');
	assert.deepEqual(loaded, [{ ready: true, module: first }]);
});

test('QEMU keyboard_send_text queues raw byte views without re-encoding', () => {
	const machine = new QemuMachine({});
	assert.equal(machine.keyboard_send_text(Uint8Array.from([0x76, 0x65, 0x72, 0x0d])), 4);
	assert.equal(new TextDecoder().decode(machine._pty.read(16)), 'ver\r');

	const encoded = new TextEncoder().encode('abé');
	assert.equal(machine.keyboard_send_text(encoded.subarray(1)), 3);
	assert.equal(new TextDecoder().decode(machine._pty.read(16)), 'bé');

	assert.equal(machine.keyboard_send_text(new TextEncoder().encode('Z').buffer), 1);
	assert.equal(new TextDecoder().decode(machine._pty.read(16)), 'Z');
	assert.equal(machine._pty.readable, false);
});

test('QFW probe system boots EFI Shell from the fw_cfg kernel without block media', async () => {
	const config = JSON.parse(await fs.readFile(path.join(ROOT, 'systems', 'efi-shell-uboot-qfw-probe.json'), 'utf8'));
	const vnext = await getForgeVNext();
	const schema = await readManifestSchema();
	assert.equal(config.schema, 'forge-manifest/v1');
	assert.equal(config.engine, undefined);
	assert.equal(config.name, 'efi-shell-uboot-qfw-probe');
	assert.equal(config.firmware, 'uefi');
	assert.equal(config.uefi?.backend, 'u-boot');
	assert.equal(config.uefi?.rom, '../machine/firmware/u-boot-x86_64-qfwprobe.rom');
	assert.equal(config.kernel, '../machine/firmware/shellx64-bzimage.bin');
	assert.equal(config.media, undefined);
	assert.equal(config.template, undefined);
	assert.equal(validateJsonSchema(schema, config).valid, true);
	const result = vnext.validateManifest(config, { base: new URL('https://forge.launchpage.pl/systems/') });
	assert.equal(result.valid, true, result.errors.join('; '));
});

test('examples/forge ships only the canvas demo', async () => {
	for (const dir of [path.join(ROOT, 'examples/forge'), path.join(DIST, 'examples/forge')]) {
		const files = (await fs.readdir(dir)).sort();
		assert.deepEqual(files, ['README.md', 'index.html'], `${dir} must contain only the canvas demo and its README`);
	}
});

test('SDK propagates the qemuModule version query to host and engine assets', async () => {
	const sdk = await fs.readFile(path.join(DIST, 'forge.legacy.js'), 'utf8');
	assert.match(sdk, /assetQuery/);
	assert.match(sdk, /asset\('eos-host\.js'\)/);
	assert.match(sdk, /asset\('qemu\.wasm'\)/);
	const eos = await fs.readFile(path.join(ROOT, 'js', 'eos.js'), 'utf8');
	assert.match(eos, /import\(`\.\/qemu-backend\.js\$\{state\.assetQuery\}`\)/);
});

test('QFW generator pins inputs and patches the boot command', async () => {
	const script = await fs.readFile(path.join(ROOT, 'scripts', 'build-uboot-qfw-firmware.sh'), 'utf8');
	assert.match(script, /qfw load/);
	assert.match(script, /SHELL_SHA256/);
	assert.match(script, /BASE_ROM_SHA256/);
	assert.match(script, /u-boot-x86_64-qfwprobe\.rom/);
	assert.match(script, /shellx64-bzimage\.bin/);
	const syntax = spawnSync('bash', ['-n'], { input: script, encoding: 'utf8' });
	assert.equal(syntax.status, 0, syntax.stderr);

	const distScript = await fs.readFile(path.join(ROOT, 'scripts', 'build-dist.sh'), 'utf8');
	assert.match(distScript, /build-uboot-qfw-firmware\.sh/);
	assert.match(distScript, /examples\/forge\/index\.html/);
	assert.match(distScript, /examples\/forge\/README\.md/);
	assert.doesNotMatch(distScript, /classic\.html|uboot-qfw-probe\.html|efi-shell-canvas-vga\.html/);
});

test('QFW firmware artifacts have consistent provenance metadata', async (t) => {
	const firmwareDir = path.join(ROOT, 'vendor', 'qemu_wasm', 'firmware');
	if (!(await pathExists(firmwareDir))) {
		t.skip('QEMU WASM firmware assets are absent (vendor/qemu_wasm is gitignored; stage them with npm run qemu-assets)');
		return;
	}
	const crypto = await import('node:crypto');
	const sha256 = (data) => crypto.createHash('sha256').update(data).digest('hex');

	const rom = await fs.readFile(path.join(firmwareDir, 'u-boot-x86_64-qfwprobe.rom'));
	const romMeta = JSON.parse(await fs.readFile(path.join(firmwareDir, 'u-boot-x86_64-qfwprobe.meta.json'), 'utf8'));
	assert.equal(romMeta.artifact, 'u-boot-x86_64-qfwprobe.rom');
	assert.equal(romMeta.size_bytes, rom.length);
	assert.equal(romMeta.sha256, sha256(rom));
	assert.equal(romMeta.base_sha256, '1f63ce8fd2dab5ef4aa9b92b6ddb4638724a0ece190c53576bf2082a2e693afe');
	assert.equal(romMeta.source_ref, 'v2024.10');
	assert.equal(romMeta.boot_command, 'setenv stdout serial; setenv stderr serial; setenv bootargs; echo QFW_BOOT; qfw cpus; qfw load 0x1000000 0x2000000; bootefi 0x1000400:11c000');
	assert.ok(rom.includes(Buffer.from(romMeta.boot_command, 'ascii')), 'patched boot command missing from ROM');
	assert.ok(rom.includes(Buffer.from('stdout=serial\0', 'ascii')), 'default stdout must be serial-only');
	assert.ok(rom.includes(Buffer.from('stderr=serial\0', 'ascii')), 'default stderr must be serial-only');
	assert.ok(!rom.includes(Buffer.from('stdout=serial,vidconsole', 'ascii')));
	assert.equal(romMeta.sha256, '214d8cee6120d9b1d2ad22a8d7a2d5ad9c6e5ced3014bf672b7f7975b4307af4');

	const kernel = await fs.readFile(path.join(firmwareDir, 'shellx64-bzimage.bin'));
	const kernelMeta = JSON.parse(await fs.readFile(path.join(firmwareDir, 'shellx64-bzimage.meta.json'), 'utf8'));
	assert.equal(kernelMeta.artifact, 'shellx64-bzimage.bin');
	assert.equal(kernelMeta.size_bytes, kernel.length);
	assert.equal(kernelMeta.sha256, sha256(kernel));
	assert.equal(kernelMeta.sha256, '7c38ac2aaf5868c3fc41491039f045bb16b83ec9d4738053b3bc7597ef468f28');
	assert.equal(kernelMeta.setup_bytes, 1024);
	assert.equal(kernelMeta.payload_sha256, '4922d9885ac92d8ab58e5da4eb8ad6cbfbe651ea9cdc03a1ba67355e5ede83b1');
	assert.equal(kernel.length, 1024 + 1163264);
	assert.equal(kernel.subarray(0x202, 0x206).toString('ascii'), 'HdrS');
	assert.equal(kernel[0x1f1], 1); // setup_sects: (1 + 1) * 512 = 1024-byte setup area
	assert.equal(kernel.readUInt16LE(0x206), 0x0200); // boot protocol 2.00
	assert.equal(kernel[0x211], 0x01); // LOADED_HIGH
	assert.equal(kernel[0x1fe], 0x55);
	assert.equal(kernel[0x1ff], 0xaa);
	const shell = await fs.readFile(path.join(firmwareDir, 'shellx64.efi'));
	assert.equal(sha256(shell), kernelMeta.payload_sha256);
	assert.ok(kernel.subarray(1024).equals(shell), 'payload must be the real EFI Shell');
});

test('vm.fs.readdir/getFile throw ForgeUnsupportedError with driver message when no agent', async () => {
	const vnext = await getForgeVNext();
	const vm = await vnext.create({
		manifest: { schema: 'forge-manifest/v1', name: 'fs-test', memory: 64 * 1024 * 1024, firmware: 'bios', kernel: './bzImage' },
		baseUrl: new URL('https://forge.launchpage.pl/systems/'),
	});
	assert.equal(vm.fs.capabilities.guestFilesystem, false);
	assert.equal(vm.fs.capabilities.readdir, false);
	assert.equal(vm.fs.capabilities.getFile, false);
	await assert.rejects(vm.fs.readdir('etc'), /Guest Driver not found/);
	await assert.rejects(vm.fs.getFile('etc/os-release'), /Guest Driver not found/);
	await vm.destroy();
});

test('vm.fs rejects invalid paths after PING (path validation)', async () => {
	const vnext = await getForgeVNext();
	const vm = await vnext.create({
		manifest: { schema: 'forge-manifest/v1', name: 'fs-path-test', memory: 64 * 1024 * 1024, firmware: 'bios', kernel: './bzImage' },
		baseUrl: new URL('https://forge.launchpage.pl/systems/'),
	});
	// Simulate capabilities enabled (PING handshake done) to reach path validation.
	vm._fsCapabilities = Object.freeze({ guestFilesystem: true, readdir: true, getFile: true, stagedRuntimeAssets: true });
	// Nie wysyłaj ramek przez worker (brak środowiska Worker w teście Node).
	vm._sendFsFrame = () => {};

	const invalidPaths = ['etc/..', 'etc/../passwd', 'etc\0passwd', 'etc\npasswd', '..', '../etc', 'etc//..//passwd'];
	for (const p of invalidPaths) {
		await assert.rejects(vm.fs.readdir(p), /invalid path/);
		await assert.rejects(vm.fs.getFile(p), /invalid path/);
	}
	// Ścieżki absolutne ('/etc') oraz root ('/') są poprawne (normalizowane przez _validateFsPath).
	await vm.destroy();
});

test('guest FS frame parser tolerates garbage between frames', async () => {
	const vnext = await getForgeVNext();
	const vm = await vnext.create({
		manifest: { schema: 'forge-manifest/v1', name: 'fs-frame-test', memory: 64 * 1024 * 1024, firmware: 'bios', kernel: './bzImage' },
		baseUrl: new URL('https://forge.launchpage.pl/systems/'),
	});

	// Build a valid frame: PONG with seq=1 (guest answers host PING).
	const payload = JSON.stringify({ type: 'pong', seq: 1, ok: true });
	const payloadBytes = [];
	for (let i = 0; i < payload.length; i++) payloadBytes.push(payload.charCodeAt(i) & 0xff);
	const magic = [0x46, 0x4f, 0x52, 0x47];
	const hdr = [...magic, 0, 1, 0, 0, 0, 1, 0, 0, 0, payloadBytes.length];
	const crcData = [...hdr, ...payloadBytes];
	let crc = 0xffffffff;
	for (const b of crcData) {
		crc ^= b;
		for (let bit = 0; bit < 8; bit++) crc = (crc & 1) ? ((crc >>> 1) ^ 0xedb88320) : (crc >>> 1);
	}
	crc = (crc ^ 0xffffffff) >>> 0;
	const frame = [...hdr, (crc >>> 24) & 0xff, (crc >>> 16) & 0xff, (crc >>> 8) & 0xff, crc & 0xff, ...payloadBytes];
	const frameStr = String.fromCharCode(...frame);

	// Rejestruj oczekujący PING, aby PONG został przyjęty (seq=1).
	vm._fsPending.set(1, { resolve: () => {}, reject: () => {}, timer: null, method: 'ping', path: '' });

	// Feed with garbage before, between, and after frames.
	vm._feedFsSerial('kernel log garbage\nFORG' + frameStr.slice(4) + 'more garbage\n');
	// The partial FORG at the start should not match; the real frame starts at the second FORG.
	// Re-feed properly: garbage + full frame + garbage + full frame.
	vm._feedFsSerial('random kernel output\n' + frameStr + '\nanother log line\n' + frameStr);

	// Both PING frames should set capabilities (seq=1 is a duplicate, second is ignored as stale).
	assert.equal(vm._fsCapabilities.guestFilesystem, true);
	await vm.destroy();
});

test('guest FS CRC validation rejects corrupt frames', async () => {
	const vnext = await getForgeVNext();
	const vm = await vnext.create({
		manifest: { schema: 'forge-manifest/v1', name: 'fs-crc-test', memory: 64 * 1024 * 1024, firmware: 'bios', kernel: './bzImage' },
		baseUrl: new URL('https://forge.launchpage.pl/systems/'),
	});

	// Build a frame with a bad CRC byte.
	const payload = JSON.stringify({ type: 'ping', seq: 1, path: '' });
	const payloadBytes = [];
	for (let i = 0; i < payload.length; i++) payloadBytes.push(payload.charCodeAt(i) & 0xff);
	const magic = [0x46, 0x4f, 0x52, 0x47];
	const hdr = [...magic, 0, 1, 0, 0, 0, 1, 0, 0, 0, payloadBytes.length];
	const crcData = [...hdr, ...payloadBytes];
	let crc = 0xffffffff;
	for (const b of crcData) {
		crc ^= b;
		for (let bit = 0; bit < 8; bit++) crc = (crc & 1) ? ((crc >>> 1) ^ 0xedb88320) : (crc >>> 1);
	}
	crc = (crc ^ 0xffffffff) >>> 0;
	// Corrupt the CRC.
	const badFrame = [...hdr, 0xff, 0xff, 0xff, 0xff, ...payloadBytes];
	vm._feedFsSerial(String.fromCharCode(...badFrame));

	// Capabilities must stay false because the corrupt frame was dropped.
	assert.equal(vm._fsCapabilities.guestFilesystem, false);
	await vm.destroy();
});

test('guest FS frames are sent as raw bytes so UTF-8 encoding cannot corrupt CRC', async () => {
	const vnext = await getForgeVNext();
	const vm = await vnext.create({
		manifest: { schema: 'forge-manifest/v1', name: 'fs-bytes-test', memory: 64 * 1024 * 1024, firmware: 'bios', kernel: './bzImage' },
		baseUrl: new URL('https://forge.launchpage.pl/systems/'),
	});
	let sent = null;
	vm._rpc = async (method, params) => { sent = { method, params }; return { ok: true }; };
	vm._sendFsFrame('ping', 1, '');
	assert.equal(sent.method, 'serial.send');
	assert.ok(sent.params.text instanceof Uint8Array, 'FS frames must be Uint8Array');
	const frame = Array.from(sent.params.text);
	assert.equal(String.fromCharCode(...frame.slice(0, 4)), 'FORG');
	assert.ok(frame.some((b) => b >= 0x80), 'frame must contain high bytes (CRC)');
	let crc = 0xffffffff;
	for (const b of [...frame.slice(0, 14), ...frame.slice(18)]) {
		crc ^= b;
		for (let bit = 0; bit < 8; bit++) crc = (crc & 1) ? ((crc >>> 1) ^ 0xedb88320) : (crc >>> 1);
	}
	crc = (crc ^ 0xffffffff) >>> 0;
	const frameCrc = ((frame[14] << 24) | (frame[15] << 16) | (frame[16] << 8) | frame[17]) >>> 0;
	assert.equal(frameCrc, crc);
	await vm.destroy();
});

test('guest fs: capabilities stay false until PONG received', async () => {
	const vnext = await getForgeVNext();
	const vm = await vnext.create({
		manifest: { schema: 'forge-manifest/v1', name: 'fs-caps-test', memory: 64 * 1024 * 1024, firmware: 'bios', kernel: './bzImage' },
		baseUrl: new URL('https://forge.launchpage.pl/systems/'),
	});
	assert.equal(vm.fs.capabilities.guestFilesystem, false);
	// Rejestruj oczekujący PING (seq=99), aby niesolicytowany PONG nie przełączał capabilities.
	vm._fsPending.set(99, { resolve: () => {}, reject: () => {}, timer: null, method: 'ping', path: '' });
	// Feed a PONG frame manually to simulate driver response.
	const payload = JSON.stringify({ type: 'pong', seq: 99, ok: true });
	const payloadBytes = [];
	for (let i = 0; i < payload.length; i++) payloadBytes.push(payload.charCodeAt(i) & 0xff);
	const magic = [0x46, 0x4f, 0x52, 0x47];
	const hdr = [...magic, 0, 1, 0, 0, 0, 99, 0, 0, 0, payloadBytes.length];
	const crcData = [...hdr, ...payloadBytes];
	let crc = 0xffffffff;
	for (const b of crcData) {
		crc ^= b;
		for (let bit = 0; bit < 8; bit++) crc = (crc & 1) ? ((crc >>> 1) ^ 0xedb88320) : (crc >>> 1);
	}
	crc = (crc ^ 0xffffffff) >>> 0;
	const frame = [...hdr, (crc >>> 24) & 0xff, (crc >>> 16) & 0xff, (crc >>> 8) & 0xff, crc & 0xff, ...payloadBytes];
	vm._feedFsSerial(String.fromCharCode(...frame));
	assert.equal(vm.fs.capabilities.guestFilesystem, true);
	assert.equal(vm.fs.capabilities.readdir, true);
	assert.equal(vm.fs.capabilities.getFile, true);
	await vm.destroy();
});

test('dist ships guest FS driver installer with matching sha256', async () => {
	const driverPath = path.join(DIST, 'driver', 'linux-x64.sh');
	const shaPath = path.join(DIST, 'driver', 'linux-x64.sh.sha256');
	assert.ok(await pathExists(driverPath), 'dist/driver/linux-x64.sh must exist');
	assert.ok(await pathExists(shaPath), 'dist/driver/linux-x64.sh.sha256 must exist');
	const driver = await fs.readFile(driverPath);
	const shaFile = (await fs.readFile(shaPath, 'utf8')).trim();
	const crypto = await import('node:crypto');
	const actual = crypto.createHash('sha256').update(driver).digest('hex');
	const expected = shaFile.split(/\s+/)[0];
	assert.equal(actual, expected, 'driver sha256 must match the recorded checksum');
});

test('build-dist.sh copies examples/guest-fs into dist', async () => {
	const distScript = await fs.readFile(path.join(ROOT, 'scripts', 'build-dist.sh'), 'utf8');
	assert.match(distScript, /examples\/guest-fs/);
	assert.ok(await pathExists(path.join(DIST, 'examples', 'guest-fs', 'index.html')));
	assert.ok(await pathExists(path.join(DIST, 'examples', 'guest-fs', 'README.md')));
});

test('fs.capabilities event is emitted after PONG', async () => {
	const vnext = await getForgeVNext();
	const vm = await vnext.create({
		manifest: { schema: 'forge-manifest/v1', name: 'fs-event-test', memory: 64 * 1024 * 1024, firmware: 'bios', kernel: './bzImage' },
		baseUrl: new URL('https://forge.launchpage.pl/systems/'),
	});
	let capsEvent = null;
	vm.on('fs.capabilities', (caps) => { capsEvent = caps; });
	// Rejestruj oczekujący PING (seq=7), aby PONG został przyjęty.
	vm._fsPending.set(7, { resolve: () => {}, reject: () => {}, timer: null, method: 'ping', path: '' });
	const payload = JSON.stringify({ type: 'pong', seq: 7, ok: true });
	const payloadBytes = [];
	for (let i = 0; i < payload.length; i++) payloadBytes.push(payload.charCodeAt(i) & 0xff);
	const magic = [0x46, 0x4f, 0x52, 0x47];
	const hdr = [...magic, 0, 1, 0, 0, 0, 7, 0, 0, 0, payloadBytes.length];
	const crcData = [...hdr, ...payloadBytes];
	let crc = 0xffffffff;
	for (const b of crcData) {
		crc ^= b;
		for (let bit = 0; bit < 8; bit++) crc = (crc & 1) ? ((crc >>> 1) ^ 0xedb88320) : (crc >>> 1);
	}
	crc = (crc ^ 0xffffffff) >>> 0;
	const frame = [...hdr, (crc >>> 24) & 0xff, (crc >>> 16) & 0xff, (crc >>> 8) & 0xff, crc & 0xff, ...payloadBytes];
	vm._feedFsSerial(String.fromCharCode(...frame));
	assert.ok(capsEvent, 'fs.capabilities event must be emitted');
	assert.equal(capsEvent.name, 'fs.capabilities');
	assert.equal(vm.fs.capabilities.guestFilesystem, true);
	await vm.destroy();
});
