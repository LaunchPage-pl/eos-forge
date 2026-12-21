// Forge public SDK runtime.
//
// This file deliberately contains no static `import` / `export` statements so
// that scripts/build-sdk.mjs can embed it in all public entry points:
//   dist/forge.js       - canonical ES module, default export + window.Forge
//   dist/forge.global.js - classic script, sets window.Forge
//   dist/forge.esm.js   - compatibility alias of forge.js
//
// The runtime is the only layer SDK consumers see. It validates untrusted
// system JSON, resolves every runtime asset from the SDK origin (/machine/) and
// adapts the existing EOS Forge host API. QEMU-specific details never leak
// into this file's public objects.

function createForge(entryUrl) {
	'use strict';

	const VERSION = '1.0.0';
	const SCHEMA_ID = 'forge-system/v1';
	const SYSTEM_MAX_BYTES = 256 * 1024;
	const DEFAULT_TIMEOUT_MS = 30_000;
	const RESOURCE_LIMITS = Object.freeze({
		firmware: 16 * 1024 * 1024,
		kernel: 64 * 1024 * 1024,
		initrd: 64 * 1024 * 1024,
		media: 512 * 1024 * 1024,
	});
	const MEDIA_TYPES = Object.freeze(['fda', 'fdb', 'cdrom', 'hda', 'hdb', 'multiboot']);
	const BOOT_ORDERS = Object.freeze(['auto', 'floppy', 'cdrom', 'hdd']);
	const EVENT_NAMES = Object.freeze([
		'ready', 'warning', 'error', 'state', 'boot', 'display', 'input', 'backend', 'serial', '*',
	]);
	const STATE_NAMES = Object.freeze([
		'new', 'ready', 'running', 'paused', 'stopped', 'error',
	]);
	const IS_NODE = typeof process !== 'undefined' && Boolean(process.versions?.node);
	const encoder = new TextEncoder();
	const decoder = new TextDecoder();

	class ForgeError extends Error {
		constructor(message, code, details) {
			super(message);
			this.name = 'ForgeError';
			this.code = code || 'FORGE_ERROR';
			this.details = details || {};
			if (details?.cause) this.cause = details.cause;
		}
	}

	class ForgeConfigError extends ForgeError {
		constructor(message, details) {
			super(message, 'FORGE_CONFIG_ERROR', details);
			this.name = 'ForgeConfigError';
		}
	}

	class ForgeResourceError extends ForgeError {
		constructor(message, details) {
			super(message, 'FORGE_RESOURCE_ERROR', details);
			this.name = 'ForgeResourceError';
		}
	}

	class ForgeUnsupportedError extends ForgeError {
		constructor(operation, reason) {
			super(`${operation} is not supported by this engine: ${reason}`, 'FORGE_UNSUPPORTED', { operation });
			this.name = 'ForgeUnsupportedError';
		}
	}

	function isPlainObject(value) {
		if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
		const proto = Object.getPrototypeOf(value);
		return proto === Object.prototype || proto === null;
	}

	// Additive diagnostics namespace. Core and built-in modules are concatenated
	// next to this runtime by scripts/build-sdk.mjs, so the public SDK remains
	// one dependency-free file and still works in Node tests.
	const diagnostics = createForgeDiagnostics({
		ForgeError, isPlainObject, version: VERSION, isNode: IS_NODE,
	});
	registerForgeKeyboardInspector(diagnostics);
	const diagnosticsInternal = diagnostics[Symbol.for('forge.diagnostics.internal')];

	function isLoopback(hostname) {
		return hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '[::1]' || hostname === '::1';
	}

	// Every resource URL in a system file is untrusted. Only http(s) is allowed;
	// non-HTTP schemes (file:, data:, javascript:, blob:, ws:) and embedded
	// credentials are rejected before any fetch or module import happens.
	function safeUrl(spec, base, label) {
		if (typeof spec !== 'string' || spec.length === 0 || spec.length > 2048) {
			throw new ForgeConfigError(`${label} must be a URL string of at most 2048 characters`);
		}
		if (/[\u0000-\u001f\u007f]/.test(spec)) {
			throw new ForgeConfigError(`${label} contains control characters`);
		}
		let url;
		try {
			url = new URL(spec, base);
		} catch (error) {
			throw new ForgeConfigError(`${label} is not a valid URL: ${spec}`, { cause: error });
		}
		if (url.protocol !== 'https:' && url.protocol !== 'http:') {
			throw new ForgeConfigError(`${label} must use http: or https: (got ${url.protocol})`);
		}
		if (url.protocol === 'http:' && !isLoopback(url.hostname)) {
			throw new ForgeConfigError(`${label} must use https: unless the host is localhost`);
		}
		if (url.username || url.password) {
			throw new ForgeConfigError(`${label} must not contain credentials`);
		}
		return url.href;
	}

	// Bounded download: timeout, Content-Length pre-check and a streaming byte
	// cap. Used for system JSON and (via the engine adapter) for guest assets.
	async function fetchLimited(url, options = {}) {
		const maxBytes = options.maxBytes || SYSTEM_MAX_BYTES;
		const timeoutMs = options.timeoutMs || DEFAULT_TIMEOUT_MS;
		const label = options.label || 'resource';
		const controller = new AbortController();
		const timer = setTimeout(() => controller.abort(new Error('timeout')), timeoutMs);
		let response;
		try {
			response = await fetch(url, { signal: controller.signal, mode: 'cors', credentials: 'omit' });
		} catch (error) {
			throw new ForgeResourceError(`cannot download ${label}: ${url}: ${error.message}`, {
				url, cause: error,
			});
		}
		try {
			if (!response.ok) {
				throw new ForgeResourceError(`cannot download ${label}: ${url}: HTTP ${response.status}`, {
					url, status: response.status,
				});
			}
			const declared = Number(response.headers?.get?.('content-length'));
			if (Number.isFinite(declared) && declared > maxBytes) {
				throw new ForgeResourceError(
					`${label} is too large: ${declared} bytes exceeds the ${maxBytes} byte limit`, { url },
				);
			}
			if (!response.body || typeof response.body.getReader !== 'function') {
				const bytes = new Uint8Array(await response.arrayBuffer());
				if (bytes.length > maxBytes) {
					throw new ForgeResourceError(`${label} is too large: ${bytes.length} bytes`, { url });
				}
				return bytes;
			}
			const reader = response.body.getReader();
			const chunks = [];
			let total = 0;
			for (;;) {
				const { done, value } = await reader.read();
				if (done) break;
				const chunk = value instanceof Uint8Array ? value : new Uint8Array(value);
				total += chunk.length;
				if (total > maxBytes) {
					controller.abort();
					throw new ForgeResourceError(
						`${label} is too large: more than ${maxBytes} bytes`, { url },
					);
				}
				chunks.push(chunk);
			}
			const bytes = new Uint8Array(total);
			let offset = 0;
			for (const chunk of chunks) {
				bytes.set(chunk, offset);
				offset += chunk.length;
			}
			return bytes;
		} finally {
			clearTimeout(timer);
		}
	}

	function stringField(errors, value, key, options = {}) {
		const { required = false, max = 2048, allowEmpty = false } = options;
		if (value === undefined) {
			if (required) errors.push(`missing '${key}'`);
			return undefined;
		}
		if (typeof value !== 'string') {
			errors.push(`'${key}' must be a string`);
			return undefined;
		}
		if (!allowEmpty && value.length === 0) errors.push(`'${key}' must not be empty`);
		if (value.length > max) errors.push(`'${key}' must be at most ${max} characters`);
		if (/[\u0000-\u001f\u007f]/.test(value) && key !== 'cmdline') {
			errors.push(`'${key}' contains control characters`);
		}
		return value;
	}

	function intField(errors, value, key, min, max) {
		if (!Number.isInteger(value) || value < min || value > max) {
			errors.push(`'${key}' must be an integer in ${min}..${max}`);
			return undefined;
		}
		return value;
	}

	function isPowerOfTwo(value) {
		return Number.isInteger(value) && value > 0 && (value & (value - 1)) === 0;
	}

	// The single schema shared by every /systems/*.json file. Validation is
	// strict: additional keys are rejected so a config cannot inject runtime
	// paths, scripts or arbitrary backend settings.
	function validateSystem(input, context = {}) {
		const errors = [];
		// Guest resource URLs in a system file are relative to that file, not
		// to the SDK origin. Engine/runtime URLs are resolved separately from
		// context.base (/machine/ on the SDK origin).
		const base = context.systemUrl
			? new URL('./', context.systemUrl)
			: context.base
				|| (entryUrl ? new URL('./', entryUrl) : (typeof location !== 'undefined' ? new URL('./', location.href) : undefined));
		if (!isPlainObject(input)) {
			return { valid: false, errors: ['system configuration must be a JSON object'], value: null };
		}
		const raw = input;
		if (raw.schema !== SCHEMA_ID) errors.push(`'schema' must be '${SCHEMA_ID}'`);
		stringField(errors, raw.name, 'name', { required: true, max: 63 });
		if (raw.description !== undefined) stringField(errors, raw.description, 'description', { max: 2048, allowEmpty: true });
		if (raw.notes !== undefined) stringField(errors, raw.notes, 'notes', { max: 4096, allowEmpty: true });
		if (raw.engine !== 'qemu-wasm') errors.push(`'engine' must be 'qemu-wasm' (available engines: qemu-wasm)`);
		if (!isPowerOfTwo(raw.memory) || raw.memory < 16 * 1024 * 1024 || raw.memory > 1024 * 1024 * 1024) {
			errors.push("'memory' must be a power of two in 16 MiB..1 GiB");
		}
		if (raw.template !== undefined && typeof raw.template !== 'boolean') errors.push("'template' must be a boolean");
		if (raw.bootOrder !== undefined && !BOOT_ORDERS.includes(raw.bootOrder)) {
			errors.push(`'bootOrder' must be one of ${BOOT_ORDERS.join(', ')}`);
		}
		if (raw.firmware !== undefined && raw.firmware !== 'bios' && raw.firmware !== 'uefi') {
			errors.push("'firmware' must be 'bios' or 'uefi'");
		}
		if (raw.cmdline !== undefined) stringField(errors, raw.cmdline, 'cmdline', { max: 4096, allowEmpty: true });
		if (raw.kernel !== undefined) stringField(errors, raw.kernel, 'kernel', { max: 2048 });
		if (raw.initrd !== undefined) stringField(errors, raw.initrd, 'initrd', { max: 2048 });

		// UEFI firmware can be provided either as a ROM-style image (e.g. U-Boot,
		// loaded via -bios) or as an OVMF pflash pair. Legacy top-level ovmfCode/
		// ovmfVars are accepted as aliases for OVMF pflash.
		let uefi = null;
		if (raw.uefi !== undefined) {
			if (!isPlainObject(raw.uefi)) {
				errors.push("'uefi' must be an object");
			} else {
				const extras = Object.keys(raw.uefi).filter((key) => !['backend', 'rom', 'code', 'vars'].includes(key));
				if (extras.length) errors.push(`'uefi' has unknown keys: ${extras.join(', ')}`);
				if (raw.uefi.backend !== undefined && !['u-boot', 'ovmf'].includes(raw.uefi.backend)) {
					errors.push("'uefi.backend' must be 'u-boot' or 'ovmf'");
				}
				if (raw.uefi.rom !== undefined) stringField(errors, raw.uefi.rom, 'uefi.rom', { max: 2048 });
				if (raw.uefi.code !== undefined) stringField(errors, raw.uefi.code, 'uefi.code', { max: 2048 });
				if (raw.uefi.vars !== undefined) stringField(errors, raw.uefi.vars, 'uefi.vars', { max: 2048 });
				uefi = {
					backend: raw.uefi.backend,
					rom: raw.uefi.rom,
					code: raw.uefi.code,
					vars: raw.uefi.vars,
				};
			}
		}

		// Back-compat aliases.
		if (raw.ovmfCode !== undefined) stringField(errors, raw.ovmfCode, 'ovmfCode', { max: 2048 });
		if (raw.ovmfVars !== undefined) stringField(errors, raw.ovmfVars, 'ovmfVars', { max: 2048 });
		const ovmfCode = uefi?.code || raw.ovmfCode;
		const ovmfVars = uefi?.vars || raw.ovmfVars;
		const uefiRom = uefi?.rom;

		if (raw.firmware === 'uefi') {
			const hasRom = typeof uefiRom === 'string';
			const hasOvmf = typeof ovmfCode === 'string' && typeof ovmfVars === 'string';
			if (!hasRom && !hasOvmf) {
				errors.push("'firmware' 'uefi' requires either 'uefi.rom' (U-Boot/ROM firmware) or OVMF pflash ('uefi.code'+'uefi.vars' or 'ovmfCode'+'ovmfVars')");
			}
			if (uefiRom !== undefined && (ovmfCode !== undefined || ovmfVars !== undefined)) {
				errors.push("use either 'uefi.rom' or OVMF pflash fields, not both");
			}
			if ((typeof ovmfCode === 'string') !== (typeof ovmfVars === 'string')) {
				errors.push("OVMF pflash requires both code and vars");
			}
		}
		if (raw.firmware !== 'uefi' && (uefi !== null || raw.ovmfCode !== undefined || raw.ovmfVars !== undefined)) {
			errors.push("UEFI firmware fields require 'firmware' to be 'uefi'");
		}

		const media = [];
		if (raw.media !== undefined) {
			if (!Array.isArray(raw.media)) {
				errors.push("'media' must be an array");
			} else if (raw.media.length > 8) {
				errors.push("'media' must contain at most 8 entries");
			} else {
				raw.media.forEach((entry, index) => {
					if (!isPlainObject(entry)) {
						errors.push(`media[${index}] must be an object`);
						return;
					}
					const extra = Object.keys(entry).filter((key) => !['type', 'url', 'async', 'interface', 'transport'].includes(key));
					if (extra.length) errors.push(`media[${index}] has unknown keys: ${extra.join(', ')}`);
					if (!MEDIA_TYPES.includes(entry.type)) errors.push(`media[${index}].type is unsupported`);
					stringField(errors, entry.url, `media[${index}].url`, { required: true });
					if (entry.async !== undefined && typeof entry.async !== 'boolean') {
						errors.push(`media[${index}].async must be a boolean`);
					}
					if (entry.interface !== undefined && !['virtio', 'ide'].includes(entry.interface)) {
						errors.push(`media[${index}].interface must be 'virtio' or 'ide'`);
					}
					if (entry.transport !== undefined && !['transitional', 'modern'].includes(entry.transport)) {
						errors.push(`media[${index}].transport must be 'transitional' or 'modern'`);
					}
					if (typeof entry.url === 'string') media.push({
						type: entry.type, url: entry.url, async: Boolean(entry.async),
						interface: entry.interface || 'virtio',
						transport: entry.transport || 'transitional',
					});
				});
			}
		}

		let display = { width: 1024, height: 768, depth: 32, backend: 'sdl' };
		if (raw.display !== undefined) {
			if (!isPlainObject(raw.display)) {
				errors.push("'display' must be an object");
			} else {
				const allowedDisplayKeys = ['width', 'height', 'depth', 'backend'];
				const extras = Object.keys(raw.display).filter((key) => !allowedDisplayKeys.includes(key));
				if (extras.length) errors.push(`'display' has unknown keys: ${extras.join(', ')}`);
				// Accept optional backend ('sdl'|'none'), default 'sdl'
				if (raw.display.backend !== undefined && raw.display.backend !== 'sdl' && raw.display.backend !== 'none') {
					errors.push("'display.backend' must be 'sdl' or 'none'");
				}
				if (raw.display.backend !== undefined) display.backend = raw.display.backend;
				const w = intField(errors, raw.display.width, 'display.width', 1, 8192);
				const h = intField(errors, raw.display.height, 'display.height', 1, 8192);
				const d = intField(errors, raw.display.depth, 'display.depth', 8, 32);
				if (w !== undefined && h !== undefined && d !== undefined && [8, 16, 24, 32].includes(d)) {
					display = { width: w, height: h, depth: d, backend: display.backend };
				}
			}
		}

		const allowed = [
			'schema', 'name', 'description', 'notes', 'engine', 'memory', 'template',
			'bootOrder', 'firmware', 'uefi', 'cmdline', 'kernel', 'initrd', 'ovmfCode', 'ovmfVars', 'media', 'display',
		];
		const extraKeys = Object.keys(raw).filter((key) => !allowed.includes(key));
		if (extraKeys.length) {
			errors.push(`unknown keys are not allowed: ${extraKeys.join(', ')}`);
		}

		// A non-template configuration must have a boot source. Templates may be
		// intentionally unbootable and are clearly marked for SDK consumers.
		if (!raw.template && !raw.kernel && media.length === 0 && raw.firmware !== 'uefi') {
			errors.push("a non-template system needs 'kernel', at least one 'media' entry, or UEFI firmware");
		}

		// Validate URL syntax here as well so bad configs fail before download.
		for (const [label, spec] of [
			['kernel', raw.kernel], ['initrd', raw.initrd],
			['uefi.rom', uefi?.rom], ['uefi.code', ovmfCode], ['uefi.vars', ovmfVars],
			...media.map((entry, i) => [`media[${i}].url`, entry.url]),
		]) {
			if (typeof spec !== 'string') continue;
			try {
				safeUrl(spec, base, label);
			} catch (error) {
				errors.push(error.message);
			}
		}

		if (errors.length) return { valid: false, errors, value: null };
		return {
			valid: true,
			errors: [],
			value: {
				schema: SCHEMA_ID,
				name: raw.name,
				description: raw.description || '',
				notes: raw.notes || '',
				engine: raw.engine,
				memory: raw.memory,
				template: Boolean(raw.template),
				bootOrder: raw.bootOrder || 'auto',
				firmware: raw.firmware || 'bios',
				uefi: raw.firmware === 'uefi' ? {
					backend: uefi?.backend || (typeof uefiRom === 'string' ? 'u-boot' : 'ovmf'),
					rom: uefiRom,
					code: ovmfCode,
					vars: ovmfVars,
				} : undefined,
				cmdline: raw.cmdline || '',
				kernel: raw.kernel,
				initrd: raw.initrd,
				ovmfCode,
				ovmfVars,
				media,
				display,
			},
		};
	}

	// Translate the public schema into the existing C3/QEMU host config. All
	// runtime paths come from the SDK origin, never from the system JSON.
	function toEngineConfig(system, context) {
		const machine = new URL('./machine/', context.base).href;
		const resolve = (spec) => new URL(spec, context.systemUrl).href;
		const config = {
			version: 1,
			name: system.name,
			memory: system.memory,
			vga_memory: 8 * 1024 * 1024,
			qemu_wasm: new URL('qemu.wasm', machine).href,
			qemu_js: new URL('qemu.js', machine).href,
			boot_order: system.bootOrder,
			firmware: system.firmware || 'bios',
			devices: { keyboard: false, mouse: false },
			// The SDK owns the display backend implementation and all runtime
			// paths. System JSON may select 'sdl' (canvas framebuffer + input) or
			// 'none' (serial-only, no canvas), but cannot inject an engine module
			// or executable URL.
			display: { ...system.display, backend: system.display.backend || 'sdl' },
			media: system.media.map((entry) => ({
				type: entry.type, url: resolve(entry.url), async: entry.async,
				interface: entry.interface || 'virtio',
				transport: entry.transport || 'transitional',
			})),
		};
		if (system.firmware === 'uefi') {
			// UEFI can be provided as a ROM-style firmware (e.g. Das U-Boot, loaded
			// via -bios) or as an OVMF pflash pair. ROM mode is preferred for
			// lightweight EFI shell/boot scenarios.
			if (system.uefi?.rom) {
				config.uefi_rom = resolve(system.uefi.rom);
				config.uefi_backend = system.uefi.backend || 'u-boot';
				// Expose VGA BIOS/option ROMs; U-Boot on QEMU x86 may use stdvga.
				config.vga_bios = new URL('pc-bios/vgabios-stdvga.bin', machine).href;
			} else {
				config.uefi_backend = system.uefi?.backend || 'ovmf';
				if (system.ovmfCode) config.ovmf_code = resolve(system.ovmfCode);
				if (system.ovmfVars) config.ovmf_vars = resolve(system.ovmfVars);
				// OVMF uses its own GOP/VGA drivers; stdvga ROM is still exposed.
				config.vga_bios = new URL('pc-bios/vgabios-stdvga.bin', machine).href;
			}
		} else {
			config.bios = new URL('pc-bios/bios-256k.bin', machine).href;
			config.vga_bios = new URL('pc-bios/vgabios-stdvga.bin', machine).href;
		}
		if (system.kernel) config.kernel = resolve(system.kernel);
		if (system.initrd) config.initrd = resolve(system.initrd);
		if (system.cmdline) config.cmdline = system.cmdline;
		return config;
	}

	// Emscripten's Node glue reads WASM from a filesystem path, not a file: URL.
	function hostPath(url) {
		if (!IS_NODE || url.protocol !== 'file:') return url.href;
		return decodeURIComponent(url.pathname).replace(/^\/([A-Za-z]:)/, '$1');
	}

	// The QEMU engine adapter. It reuses the existing EOS Forge host API and
	// QEMU adapter; only the asset locations are forced to /machine/.
	async function createQemuEngine(system, context) {
		const machine = new URL('./machine/', context.base).href;
		const qemuModuleUrl = context.options.qemuModule || new URL('qemu-wasm-module.js', machine).href;
		// A cache-busting query on the web SDK module also versions the host and
		// engine assets, so a hard refresh cannot mix code from two builds.
		let assetQuery = '';
		try {
			assetQuery = new URL(qemuModuleUrl, context.base).search;
		} catch {
			assetQuery = '';
		}
		const asset = (name) => new URL(name + assetQuery, machine).href;
		const hostUrl = asset('eos-host.js');
		const engineUrl = hostPath(new URL('eos.wasm' + assetQuery, machine));
		const glueUrl = hostPath(new URL((IS_NODE ? 'eos.cjs' : 'eos.js') + assetQuery, machine));
		const { eos } = await import(hostUrl);
		const config = toEngineConfig(system, context);
		return eos.load({
			configText: JSON.stringify(config),
			engine: engineUrl,
			glue: glueUrl,
			qemu: {
				wasm: asset('qemu.wasm'),
				js: asset('qemu.js'),
				worker: asset('qemu.worker.js'),
				module: qemuModuleUrl,
			},
		});
	}

	const ENGINES = Object.freeze({ 'qemu-wasm': createQemuEngine });

	function normalizeEvent(name) {
		if (typeof name !== 'string' || !EVENT_NAMES.includes(name)) {
			throw new ForgeConfigError(`unknown event '${name}'; valid events: ${EVENT_NAMES.join(', ')}`);
		}
		return name;
	}

	function wrapPayload(payload) {
		const message = payload?.msg ?? payload?.message ?? '';
		return Object.freeze({
			type: payload?.name || 'unknown',
			name: payload?.name || 'unknown',
			code: payload?.code ?? 0,
			message,
			msg: message,
		});
	}

	class ForgeVM {
		constructor(raw, system, context) {
			this._raw = raw;
			this._system = system;
			this._context = context;
			this._vmId = diagnosticsInternal.registerVm(this);
			this._started = false;
			this._listeners = new Map();
			this._displayTarget = null;
			this._displayCanvas = null;
			this._displayUnsubscribe = null;
			this._displayText = '';
			this._displayFlush = null;

			this.fs = Object.freeze({
				capabilities: Object.freeze({
					guestFilesystem: false,
					readdir: false,
					getFile: false,
					stagedRuntimeAssets: true,
				}),
				readdir: (path) => {
					this._assertPath(path, 'vm.fs.readdir');
					return Promise.reject(new ForgeUnsupportedError(
						'vm.fs.readdir', 'the QEMU adapter has no generic guest filesystem bridge',
					));
				},
				getFile: (path) => {
					this._assertPath(path, 'vm.fs.getFile');
					return Promise.reject(new ForgeUnsupportedError(
						'vm.fs.getFile', 'the QEMU adapter has no generic guest filesystem bridge',
					));
				},
				// Explicitly NOT a guest filesystem API: these are files staged
				// into the Emscripten runtime (kernel, initrd, firmware, media).
				readStagedAsset: async (path) => {
					this._assertPath(path, 'vm.fs.readStagedAsset');
					if (typeof this._raw.fs?.read !== 'function') {
						throw new ForgeUnsupportedError('vm.fs.readStagedAsset', 'no staged asset is available');
					}
					return this._raw.fs.read(path);
				},
			});

			this.display = Object.freeze({
				capabilities: Object.freeze({
					framebuffer: true,
					serialConsole: true,
					keyboard: true,
					mouse: true,
				}),
				mount: (element) => this._mountDisplay(element),
				unmount: () => this._unmountDisplay(),
			});
		}

		_assertPath(path, operation) {
			if (typeof path !== 'string' || path.length === 0 || path.length > 4096) {
				throw new ForgeConfigError(`${operation}: path must be a non-empty string of at most 4096 characters`);
			}
		}

		_mountDisplay(element) {
			if (typeof document === 'undefined' || !element || typeof element.appendChild !== 'function') {
				throw new ForgeConfigError('vm.display.mount expects a DOM element');
			}
			this._unmountDisplay();
			const isCanvas = String(element.tagName).toLowerCase() === 'canvas';
			if (isCanvas) {
				// QEMU's display arguments are fixed when the engine initialises.
				// Mounting a canvas later would silently keep the headless build.
				if (this._started) {
					throw new ForgeConfigError('vm.display.mount(canvas) must be called before vm.start()');
				}
				this._displayTarget = element;
				this._displayCanvas = element;
				// The C3 host wraps the canvas and exposes it to the QEMU adapter
				// as `screen.container`; SDL2 then renders into this canvas.
				void Promise.resolve(this._raw.mount('display', element)).catch((error) => {
					this.emit('warning', `display attach failed: ${error.message}`);
				});
				diagnosticsInternal.notifyDisplayChange(this);
				return this;
			}

			// A non-canvas element keeps the real serial-console view. No fake
			// framebuffer is painted into a <pre>.
			const isPre = String(element.tagName).toLowerCase() === 'pre';
			const target = isPre ? element : document.createElement('pre');
			if (!isPre) {
				target.style.margin = '0';
				target.style.whiteSpace = 'pre-wrap';
				target.style.font = '14px/1.4 monospace';
				target.style.overflow = 'auto';
				element.appendChild(target);
			}
			this._displayTarget = target;
			this._displayUnsubscribe = this.on('serial', (event) => {
				this._displayText += event.message;
				if (this._displayFlush) return;
				const flush = () => {
					this._displayFlush = null;
					if (this._displayTarget === target) {
						target.textContent = this._displayText;
						target.scrollTop = target.scrollHeight;
					}
				};
				this._displayFlush = typeof requestAnimationFrame === 'function'
					? requestAnimationFrame(flush)
					: (queueMicrotask(flush), true);
			});
			void Promise.resolve(this._raw.mount('display')).catch((error) => {
				this.emit('warning', `display attach failed: ${error.message}`);
			});
			return this;
		}

		_unmountDisplay() {
			const hadDisplay = Boolean(this._displayTarget || this._displayCanvas);
			if (this._displayUnsubscribe) this._displayUnsubscribe();
			this._displayUnsubscribe = null;
			if (this._displayFlush !== null && typeof cancelAnimationFrame === 'function' && this._displayFlush !== true) {
				cancelAnimationFrame(this._displayFlush);
			}
			this._displayFlush = null;
			this._displayTarget = null;
			this._displayCanvas = null;
			if (hadDisplay) diagnosticsInternal.notifyDisplayChange(this);
			return this;
		}

		on(event, callback) {
			const name = normalizeEvent(event);
			if (typeof callback !== 'function') throw new ForgeConfigError('vm.on expects a callback function');
			const wrapped = (payload) => callback(wrapPayload(payload));
			const unsubscribe = this._raw.event(name, wrapped);
			let entries = this._listeners.get(name);
			if (!entries) {
				entries = new Set();
				this._listeners.set(name, entries);
			}
			const entry = { callback, unsubscribe, wrapped };
			entries.add(entry);
			return () => this.off(name, callback);
		}

		off(event, callback) {
			const name = normalizeEvent(event);
			const entries = this._listeners.get(name);
			if (!entries) return this;
			for (const entry of entries) {
				if (entry.callback === callback) {
					entry.unsubscribe?.();
					entries.delete(entry);
				}
			}
			if (!entries.size) this._listeners.delete(name);
			return this;
		}

		emit(event, message, code = 0) {
			const payload = { name: event, code, msg: String(message) };
			for (const entry of this._listeners.get(event) || []) entry.wrapped(payload);
			for (const entry of this._listeners.get('*') || []) entry.wrapped(payload);
			return this;
		}

		state() {
			const code = this._raw.state();
			return STATE_NAMES[code] || 'unknown';
		}

		system() {
			return Object.freeze({ ...this._system, media: this._system.media.map((m) => ({ ...m })) });
		}

		async start() {
			if (this._started) return this;
			try {
				await this._raw.run();
			} catch (error) {
				throw new ForgeError(`vm.start failed: ${error.message}`, 'FORGE_START_ERROR', { cause: error });
			}
			this._started = true;
			return this;
		}

		async pause() {
			try {
				await this._raw.pause();
			} catch (error) {
				throw new ForgeError(`vm.pause failed: ${error.message}`, 'FORGE_PAUSE_ERROR', { cause: error });
			}
			return this;
		}

		async resume() {
			try {
				await this._raw.resume();
			} catch (error) {
				throw new ForgeError(`vm.resume failed: ${error.message}`, 'FORGE_RESUME_ERROR', { cause: error });
			}
			return this;
		}

		async stop() {
			try {
				await this._raw.stop();
			} catch (error) {
				throw new ForgeError(`vm.stop failed: ${error.message}`, 'FORGE_STOP_ERROR', { cause: error });
			}
			return this;
		}

		async destroy() {
			diagnosticsInternal.onVmDestroying(this);
			this._unmountDisplay();
			for (const [name, entries] of this._listeners) {
				for (const entry of entries) entry.unsubscribe?.();
				this._listeners.delete(name);
			}
			try {
				await this._raw.destroy();
			} finally {
				diagnosticsInternal.onVmDestroyed(this);
			}
			return this;
		}
	}

	async function create(options = {}) {
		if (!isPlainObject(options)) throw new ForgeConfigError('Forge.create expects an options object');
		if (typeof options.system !== 'string' || options.system.length === 0) {
			throw new ForgeConfigError('Forge.create requires options.system (a URL to a system JSON file)');
		}
		const base = options.baseUrl
			? new URL(options.baseUrl)
			: (entryUrl ? new URL('./', entryUrl) : new URL('./', typeof location !== 'undefined' ? location.href : 'http://localhost/'));
		const systemUrl = safeUrl(options.system, base, 'options.system');
		const bytes = await fetchLimited(systemUrl, {
			maxBytes: SYSTEM_MAX_BYTES, label: 'system configuration',
		});
		let parsed;
		try {
			parsed = JSON.parse(decoder.decode(bytes));
		} catch (error) {
			throw new ForgeConfigError(`system configuration is not valid JSON: ${error.message}`, {
				url: systemUrl, cause: error,
			});
		}
		const result = validateSystem(parsed, { base, systemUrl });
		if (!result.valid) {
			throw new ForgeConfigError(`invalid system configuration ${systemUrl}:\n- ${result.errors.join('\n- ')}`, {
				url: systemUrl, errors: result.errors,
			});
		}
		// Templates are intentionally unbootable placeholders. Fail early with
		// a clear message instead of downloading a placeholder "image" URL.
		if (result.value.template) {
			throw new ForgeConfigError(
				`system ${systemUrl} is a template and cannot be started; supply your own boot image URLs in a copy of this file`,
				{ url: systemUrl, template: true, notes: result.value.notes }
			);
		}
		const context = { base, systemUrl, options };
		const engineFactory = options.engineFactory || ENGINES[result.value.engine];
		if (typeof engineFactory !== 'function') {
			throw new ForgeUnsupportedError('Forge.create', `unknown engine '${result.value.engine}'`);
		}
		let raw;
		try {
			raw = await engineFactory(result.value, context);
		} catch (error) {
			throw new ForgeError(`cannot initialize engine '${result.value.engine}': ${error.message}`, 'FORGE_ENGINE_ERROR', {
				cause: error,
			});
		}
		return new ForgeVM(raw, result.value, context);
	}

	return Object.freeze({
		version: VERSION,
		create,
		validateSystem,
		diagnostics,
		engines: Object.freeze(Object.keys(ENGINES)),
		errors: Object.freeze({
			ForgeError, ForgeConfigError, ForgeResourceError, ForgeUnsupportedError,
			ForgeDiagnosticsError: diagnostics.errors.ForgeDiagnosticsError,
		}),
		limit: Object.freeze({ systemBytes: SYSTEM_MAX_BYTES, resources: RESOURCE_LIMITS }),
		_internal: Object.freeze({ fetchLimited, safeUrl, encoder, decoder }),
	});
}
