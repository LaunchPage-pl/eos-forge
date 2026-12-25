// EOS Forge vNext - Web Worker management library loaded by /forge.js.
// This module owns worker lifecycle, SAB/COOP+COEP expectations, OffscreenCanvas
// transfer, manifest validation, RPC event streaming and backend registration.
// The public SDK entrypoint is /forge.js, which imports this library.
// Decision-aligned (Q1-Q15): manifest object/URL, no system/engine, runtime vnext default,
// canvas optional (warning "no display found"), no sendKey, vm.serial.send(), vm.manifest(),
// reset() throws UNSUPPORTED, vm.on("", cb) catch-all, registerBackend().

const VERSION = '2.0.0-vnext';
const SCHEMA_ID = 'forge-manifest/v1';
const OVMF_REMOVED_ERROR = 'OVMF backend removed; use firmware:"uefi" with uefi.rom';
// Runtime assets belong to the SDK origin, never to the untrusted manifest.
const SDK_BASE = (() => {
	try { return new URL('./', import.meta.url).href; }
	catch { return globalThis.location?.href || 'http://localhost/'; }
})();
const EVENT_NAMES = Object.freeze([
	'ready', 'warning', 'error', 'state', 'boot', 'display', 'input', 'backend', 'serial', 'fs.capabilities', '*'
]);
const STATE_NAMES = Object.freeze(['new', 'ready', 'running', 'paused', 'stopped', 'error']);

class ForgeError extends Error {
	constructor(message, code = 'FORGE_ERROR', details = {}) {
		super(message);
		this.name = 'ForgeError';
		this.code = code;
		this.details = details;
		if (details?.cause) this.cause = details.cause;
	}
}
class ForgeConfigError extends ForgeError {
	constructor(message, details = {}) { super(message, 'FORGE_CONFIG_ERROR', details); this.name = 'ForgeConfigError'; }
}
class ForgeManifestError extends ForgeConfigError {
	constructor(message, details = {}) { super(message, details); this.name = 'ForgeManifestError'; }
}
class ForgeResourceError extends ForgeError {
	constructor(message, details = {}) { super(message, 'FORGE_RESOURCE_ERROR', details); this.name = 'ForgeResourceError'; }
}
class ForgeUnsupportedError extends ForgeError {
	constructor(operation, reason, code = 'FORGE_UNSUPPORTED') {
		super(`${operation} is not supported: ${reason}`, code, { operation });
		this.name = 'ForgeUnsupportedError';
	}
}
class ForgeWorkerError extends ForgeError {
	constructor(message, details = {}) { super(message, 'FORGE_WORKER_ERROR', details); this.name = 'ForgeWorkerError'; }
}
class ForgeBackendError extends ForgeError {
	constructor(message, details = {}) { super(message, 'FORGE_BACKEND_ERROR', details); this.name = 'ForgeBackendError'; }
}

function isPlainObject(value) {
	if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
	const proto = Object.getPrototypeOf(value);
	return proto === Object.prototype || proto === null;
}
function isLoopback(hostname) { return hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '[::1]' || hostname === '::1'; }
function safeUrl(spec, base, label) {
	if (typeof spec !== 'string' || spec.length === 0 || spec.length > 2048) throw new ForgeConfigError(`${label} must be a URL string of at most 2048 characters`);
	if (/[\u0000-\u001f\u007f]/.test(spec)) throw new ForgeConfigError(`${label} contains control characters`);
	let url;
	try { url = new URL(spec, base); } catch (error) { throw new ForgeConfigError(`${label} is not a valid URL: ${spec}`, { cause: error }); }
	if (url.protocol !== 'https:' && url.protocol !== 'http:') throw new ForgeConfigError(`${label} must use http: or https: (got ${url.protocol})`);
	if (url.protocol === 'http:' && !isLoopback(url.hostname)) throw new ForgeConfigError(`${label} must use https: unless the host is localhost`);
	if (url.username || url.password) throw new ForgeConfigError(`${label} must not contain credentials`);
	return url.href;
}
async function fetchJson(url, label) {
	const MAX_BYTES = 256 * 1024;
	const controller = new AbortController();
	const timer = setTimeout(() => controller.abort(new Error('timeout')), 30_000);
	let response;
	try {
		response = await fetch(url, { mode: 'cors', credentials: 'omit', signal: controller.signal });
	} catch (error) {
		throw new ForgeResourceError(`cannot download ${label}: ${url}: ${error.message}`, { url, cause: error });
	}
	try {
		if (!response.ok) throw new ForgeResourceError(`${label} could not be fetched: HTTP ${response.status}`, { url, status: response.status });
		const declared = Number(response.headers?.get?.('content-length'));
		if (Number.isFinite(declared) && declared > MAX_BYTES) {
			throw new ForgeResourceError(`${label} is too large: ${declared} bytes exceeds the ${MAX_BYTES} byte limit`, { url });
		}
		const bytes = new Uint8Array(await response.arrayBuffer());
		if (bytes.length > MAX_BYTES) throw new ForgeResourceError(`${label} is too large: ${bytes.length} bytes`, { url });
		try { return JSON.parse(new TextDecoder().decode(bytes)); }
		catch (error) { throw new ForgeManifestError(`${label} is not valid JSON: ${error.message}`, { url, cause: error }); }
	} finally {
		clearTimeout(timer);
	}
}

function validateManifest(input, baseUrl) {
	if (!isPlainObject(input)) throw new ForgeManifestError('Manifest must be a JSON object');
	if (input.schema === 'forge-system/v1') {
		throw new ForgeManifestError('legacy forge-system/v1 is not supported in vnext; migrate to forge-manifest/v1');
	}
	if (input.schema !== SCHEMA_ID) throw new ForgeManifestError(`Manifest schema must be "${SCHEMA_ID}"`);
	if (input.engine !== undefined) throw new ForgeManifestError('Manifest must not contain "engine" (Q2; use options.backend)');
	if (input.system !== undefined) throw new ForgeManifestError('Manifest must not contain "system"; use top-level manifest (Q3)');
	if (input.ovmfCode !== undefined || input.ovmfVars !== undefined) throw new ForgeManifestError(OVMF_REMOVED_ERROR);
	if (isPlainObject(input.uefi) && (input.uefi.backend === 'ovmf' || input.uefi.code !== undefined || input.uefi.vars !== undefined)) {
		throw new ForgeManifestError(OVMF_REMOVED_ERROR);
	}
	const allowed = new Set(['schema','name','description','notes','author','license','memory','template','bootOrder','firmware','uefi','kernel','initrd','cmdline','media','display','input']);
	for (const key of Object.keys(input)) if (!allowed.has(key)) throw new ForgeManifestError(`Manifest contains unknown key "${key}"`);
	if (typeof input.name !== 'string' || !input.name.trim() || input.name.length > 63) {
		throw new ForgeManifestError('Manifest "name" is required (1..63 characters)');
	}
	for (const key of ['author', 'license']) {
		const value = input[key];
		if (value !== undefined && (typeof value !== 'string' || !value.trim() || value.length > 256)) {
			throw new ForgeManifestError(`Manifest "${key}" must be a non-empty string of at most 256 characters`);
		}
	}
	if (input.template === true) throw new ForgeManifestError('Manifest template must be false or omitted');
	const memory = input.memory ?? 134217728;
	if (!Number.isInteger(memory) || memory < 16 * 1024 * 1024 || memory > 1024 * 1024 * 1024 || (memory & (memory - 1)) !== 0) {
		throw new ForgeManifestError('Manifest "memory" must be a power of two between 16 MiB and 1 GiB');
	}
	const manifest = structuredClone(input);
	manifest.memory = memory;
	manifest.display = manifest.display ?? { width: 1024, height: 768, depth: 32, backend: 'sdl' };
	if (!isPlainObject(manifest.display)) throw new ForgeManifestError('Manifest "display" must be an object');
	manifest.display.backend = manifest.display.backend ?? 'sdl';
	if (!['sdl','none'].includes(manifest.display.backend)) throw new ForgeManifestError('Manifest display.backend must be "sdl" or "none"');
	const defaultInputBackend = manifest.display.backend === 'none' ? 'none' : 'sdl';
	manifest.input = manifest.input ?? { backend: defaultInputBackend, keyboard: defaultInputBackend, mouse: defaultInputBackend };
	if (!isPlainObject(manifest.input)) throw new ForgeManifestError('Manifest "input" must be an object');
	const inputKeys = new Set(['backend','keyboard','mouse']);
	for (const key of Object.keys(manifest.input)) if (!inputKeys.has(key)) throw new ForgeManifestError(`Manifest input contains unknown key "${key}"`);
	manifest.input.backend = manifest.input.backend ?? manifest.input.keyboard ?? defaultInputBackend;
	if (!['sdl','none'].includes(manifest.input.backend)) throw new ForgeManifestError('Manifest input.backend must be "sdl" or "none"');
	if (manifest.input.keyboard !== undefined && !['sdl','none'].includes(manifest.input.keyboard)) {
		throw new ForgeManifestError('Manifest input.keyboard must be "sdl" or "none"');
	}
	if (manifest.input.mouse !== undefined && !['sdl','none'].includes(manifest.input.mouse)) {
		throw new ForgeManifestError('Manifest input.mouse must be "sdl" or "none"');
	}
	// Guest resources are untrusted URLs; resolve and validate them against the
	// manifest's base URL (or explicit baseUrl for inline object manifests).
	const base = baseUrl || 'http://localhost/';
	const resource = (spec, label) => { safeUrl(spec, base, label); };
	for (const key of ['kernel', 'initrd']) {
		if (manifest[key] !== undefined) resource(manifest[key], `manifest.${key}`);
	}
	if (manifest.uefi !== undefined) {
		if (!isPlainObject(manifest.uefi)) throw new ForgeManifestError('Manifest "uefi" must be an object');
		for (const key of Object.keys(manifest.uefi)) {
			if (!['backend','rom'].includes(key)) throw new ForgeManifestError(`Manifest uefi contains unknown key "${key}"`);
			if (key === 'rom') resource(manifest.uefi[key], 'manifest.uefi.rom');
		}
		if (manifest.uefi.backend !== undefined && manifest.uefi.backend !== 'u-boot') {
			throw new ForgeManifestError('Manifest uefi.backend must be "u-boot"');
		}
	}
	if (manifest.firmware === 'uefi') {
		if (!isPlainObject(manifest.uefi) || typeof manifest.uefi.rom !== 'string' || manifest.uefi.rom.length === 0) {
			throw new ForgeManifestError(`Manifest firmware "uefi" requires "uefi.rom" (${OVMF_REMOVED_ERROR})`);
		}
	}
	if (manifest.media !== undefined) {
		if (!Array.isArray(manifest.media) || manifest.media.length > 8) throw new ForgeManifestError('Manifest "media" must be an array of at most 8 items');
		for (const item of manifest.media) {
			if (!isPlainObject(item)) throw new ForgeManifestError('Manifest media items must be objects');
			resource(item.url, 'manifest.media[].url');
		}
	}
	const hasBootSource = manifest.kernel !== undefined || manifest.media?.length > 0 || manifest.firmware === 'uefi';
	const isUnbootableTemplate = !hasBootSource && manifest.name.endsWith('-template');
	if (!hasBootSource && !isUnbootableTemplate) {
		throw new ForgeManifestError('Manifest needs a boot source: "kernel", "media", or firmware "uefi" (only unbootable templates named "*-template" are exempt)');
	}
	return Object.freeze(manifest);
}

async function normalizeManifest(manifestOption, baseUrl) {
	if (manifestOption === undefined || manifestOption === null) throw new ForgeConfigError('Forge.create requires options.manifest (object or URL string)');
	if (typeof manifestOption === 'string') {
		const url = safeUrl(manifestOption, baseUrl, 'manifest');
		const json = await fetchJson(url, 'manifest');
		return { manifest: validateManifest(json, url), manifestUrl: url };
	}
	if (isPlainObject(manifestOption)) return { manifest: validateManifest(manifestOption, baseUrl), manifestUrl: null };
	throw new ForgeConfigError('options.manifest must be an object or URL string');
}

// Translate the validated manifest into the QEMU/EOS host config. All runtime
// paths come from the SDK origin; guest resources are resolved against the
// manifest URL (or the caller's baseUrl for inline object manifests).
function toEngineConfig(manifest, baseUrl) {
	const machine = new URL('./machine/', SDK_BASE).href;
	const resolve = (spec) => new URL(spec, baseUrl).href;
	const config = {
		version: 1,
		name: manifest.name,
		memory: manifest.memory,
		vga_memory: 8 * 1024 * 1024,
		qemu_wasm: new URL('qemu.wasm', machine).href,
		qemu_js: new URL('qemu.js', machine).href,
		boot_order: manifest.bootOrder || 'hdd',
		firmware: manifest.firmware || 'bios',
		devices: { keyboard: false, mouse: false },
		display: { ...manifest.display, backend: manifest.display.backend || 'sdl' },
		media: (manifest.media || []).map((entry) => ({
			type: entry.type, url: resolve(entry.url), async: entry.async,
			interface: entry.interface || 'virtio',
			transport: entry.transport || 'transitional',
		})),
	};
	if (config.firmware === 'uefi') {
		if (!manifest.uefi?.rom) {
			throw new ForgeManifestError(`Manifest firmware "uefi" requires "uefi.rom" (${OVMF_REMOVED_ERROR})`);
		}
		config.uefi_rom = resolve(manifest.uefi.rom);
		config.uefi_backend = manifest.uefi.backend || 'u-boot';
		config.vga_bios = new URL('pc-bios/vgabios-stdvga.bin', machine).href;
	} else {
		config.bios = new URL('pc-bios/bios-256k.bin', machine).href;
		config.vga_bios = new URL('pc-bios/vgabios-stdvga.bin', machine).href;
	}
	if (manifest.kernel) config.kernel = resolve(manifest.kernel);
	if (manifest.initrd) config.initrd = resolve(manifest.initrd);
	if (manifest.cmdline) config.cmdline = manifest.cmdline;
	return config;
}

function makeEmitter() {
	const listeners = new Map();
	const on = (name, handler) => {
		if (typeof name !== 'string') throw new ForgeConfigError('Event name must be a string');
		// Q14: "" is catch-all. "*" also catch-all. Named events validated.
		if (name !== '' && name !== '*' && !EVENT_NAMES.includes(name)) throw new ForgeConfigError(`Unknown event "${name}"`);
		if (typeof handler !== 'function') throw new ForgeConfigError('Event handler must be a function');
		if (!listeners.has(name)) listeners.set(name, new Set());
		listeners.get(name).add(handler);
		return () => off(name, handler);
	};
	const off = (name, handler) => {
		if (typeof name !== 'string') throw new ForgeConfigError('Event name must be a string');
		listeners.get(name)?.delete(handler);
		return api;
	};
	const emit = (name, message = '', code = 0) => {
		const payload = Object.freeze({ type: name, name, code, message: String(message ?? ''), msg: String(message ?? '') });
		const seen = new Set();
		const deliver = (set) => {
			for (const cb of set || []) {
				if (seen.has(cb)) continue;
				seen.add(cb);
				try { cb(payload); } catch (_e) { /* listener error must not break delivery */ }
			}
		};
		deliver(listeners.get(name));
		deliver(listeners.get(''));  // Q14 catch-all
		deliver(listeners.get('*')); // wildcard catch-all
		return api;
	};
	const clear = () => listeners.clear();
	const api = { on, off, emit, clear };
	return api;
}

// --- Physical keyboard bridge (PS/2 path, never COM1) ----------------------
// The guest's SDL2 keyboard handler is registered inside the vNext Web Worker
// (js/vnext.worker.js). The main thread only captures trusted DOM key events on
// the focused canvas, maps them onto the legacy keyCode/location contract that
// SDL2/Emscripten reads, and forwards them as asynchronous RPCs. Nothing here
// touches WASM, the serial PTY or blocks the main thread.
// Full PC/AT keyboard for OS consoles and bootloaders: letters, digits,
// punctuation, navigation, function row, numpad and left/right modifiers.
// keyCode + location is the legacy contract SDL2/Emscripten reads from WASM.
const KEYBOARD_ALLOWLIST = new Map([
	['KeyA', [65, 0]], ['KeyB', [66, 0]], ['KeyC', [67, 0]], ['KeyD', [68, 0]], ['KeyE', [69, 0]],
	['KeyF', [70, 0]], ['KeyG', [71, 0]], ['KeyH', [72, 0]], ['KeyI', [73, 0]], ['KeyJ', [74, 0]],
	['KeyK', [75, 0]], ['KeyL', [76, 0]], ['KeyM', [77, 0]], ['KeyN', [78, 0]], ['KeyO', [79, 0]],
	['KeyP', [80, 0]], ['KeyQ', [81, 0]], ['KeyR', [82, 0]], ['KeyS', [83, 0]], ['KeyT', [84, 0]],
	['KeyU', [85, 0]], ['KeyV', [86, 0]], ['KeyW', [87, 0]], ['KeyX', [88, 0]], ['KeyY', [89, 0]], ['KeyZ', [90, 0]],
	['Digit0', [48, 0]], ['Digit1', [49, 0]], ['Digit2', [50, 0]], ['Digit3', [51, 0]], ['Digit4', [52, 0]],
	['Digit5', [53, 0]], ['Digit6', [54, 0]], ['Digit7', [55, 0]], ['Digit8', [56, 0]], ['Digit9', [57, 0]],
	['Enter', [13, 0]], ['NumpadEnter', [13, 3]], ['Backspace', [8, 0]], ['Tab', [9, 0]], ['Escape', [27, 0]],
	['Delete', [46, 0]], ['Insert', [45, 0]], ['Home', [36, 0]], ['End', [35, 0]],
	['PageUp', [33, 0]], ['PageDown', [34, 0]],
	['CapsLock', [20, 0]], ['NumLock', [144, 0]], ['ScrollLock', [145, 0]],
	['Pause', [19, 0]], ['ContextMenu', [93, 0]],
	...Array.from({ length: 12 }, (_, i) => [`F${i + 1}`, [112 + i, 0]]),
	['ArrowLeft', [37, 0]], ['ArrowUp', [38, 0]], ['ArrowRight', [39, 0]], ['ArrowDown', [40, 0]],
	['ShiftLeft', [16, 1]], ['ShiftRight', [16, 2]],
	['ControlLeft', [17, 1]], ['ControlRight', [17, 2]],
	['AltLeft', [18, 1]], ['AltRight', [18, 2]],
	['MetaLeft', [91, 1]], ['MetaRight', [92, 2]],
	['Space', [32, 0]],
	['Backquote', [192, 0]], ['Minus', [189, 0]], ['Equal', [187, 0]],
	['BracketLeft', [219, 0]], ['BracketRight', [221, 0]], ['Backslash', [220, 0]],
	['Semicolon', [186, 0]], ['Quote', [222, 0]],
	['Comma', [188, 0]], ['Period', [190, 0]], ['Slash', [191, 0]],
	['IntlBackslash', [226, 0]],
	...Array.from({ length: 10 }, (_, i) => [`Numpad${i}`, [96 + i, 3]]),
	['NumpadMultiply', [106, 3]], ['NumpadAdd', [107, 3]], ['NumpadSubtract', [109, 3]],
	['NumpadDecimal', [110, 3]], ['NumpadDivide', [111, 3]],
]);
const KEYBOARD_MODIFIER_KEYCODES = new Set([16, 17, 18]);
const KEYBOARD_LEGACY_KEYCODES = new Map();
for (const [, [keyCode]] of KEYBOARD_ALLOWLIST) {
	if (!KEYBOARD_MODIFIER_KEYCODES.has(keyCode) && !KEYBOARD_LEGACY_KEYCODES.has(keyCode)) KEYBOARD_LEGACY_KEYCODES.set(keyCode, [keyCode, 0]);
}
function isKeyboardInputEnabled(manifest) {
	return manifest?.display?.backend === 'sdl'
		&& manifest?.input?.backend === 'sdl'
		&& (manifest?.input?.keyboard ?? 'sdl') !== 'none';
}
function keyboardNow() {
	return (typeof performance !== 'undefined' && typeof performance.now === 'function') ? performance.now() : Date.now();
}
function resolveKeyboardMapping(event) {
	const code = typeof event.code === 'string' ? event.code : '';
	const direct = KEYBOARD_ALLOWLIST.get(code);
	if (direct) return direct;
	const legacy = Number(event.keyCode);
	if (!Number.isFinite(legacy)) return null;
	if (KEYBOARD_MODIFIER_KEYCODES.has(legacy)) {
		return (event.location === 1 || event.location === 2) ? [legacy, event.location] : null;
	}
	return KEYBOARD_LEGACY_KEYCODES.get(legacy) || null;
}
function truncateUtf8(value, maxBytes) {
	if (typeof value !== 'string') return '';
	// ASCII fast path (all allowlisted key/code names); otherwise trim whole
	// code points until the UTF-8 byte budget fits.
	if (value.length <= maxBytes && /^[\x00-\x7f]*$/.test(value)) return value;
	let out = '';
	let bytes = 0;
	for (const ch of value) {
		const size = ch.codePointAt(0) <= 0x7f ? 1 : ch.codePointAt(0) <= 0x7ff ? 2 : ch.codePointAt(0) <= 0xffff ? 3 : 4;
		if (bytes + size > maxBytes) break;
		out += ch;
		bytes += size;
	}
	return out;
}
function buildKeyboardPayload(event, type, mapping) {
	const [keyCode, location] = mapping;
	const code = truncateUtf8(event.code, 31);
	const key = truncateUtf8(event.key, 31);
	return {
		type,
		keyCode,
		location,
		ctrlKey: !!event.ctrlKey,
		shiftKey: !!event.shiftKey,
		altKey: !!event.altKey,
		metaKey: !!event.metaKey,
		repeat: type === 'keydown' ? !!event.repeat : false,
		timeStamp: Number.isFinite(event.timeStamp) ? event.timeStamp : keyboardNow(),
		key,
		code,
		which: keyCode,
		charCode: 0,
	};
}

class ForgeVM {
	constructor({ manifest, manifestUrl, baseUrl, backend, workerUrl }) {
		this._manifest = manifest;
		this._manifestUrl = manifestUrl;
		this._baseUrl = baseUrl;
		this._backend = backend;
		this._workerUrl = workerUrl;
		this._worker = null;
		this._state = 'new';
		this._started = false;
		this._canvas = null;
		this._offscreen = null;
		this._displayMounted = false;
		this._keyboardEnabled = isKeyboardInputEnabled(manifest);
		this._pressedKeys = new Map();
		this._keyboardTarget = null;
		this._keyboardListeners = null;
		this._keyboardOptions = null;
		this._onCanvasKeyDown = null;
		this._onCanvasKeyUp = null;
		this._onCanvasBlur = null;
		this._onVisibilityChange = null;
		this._events = makeEmitter();
		this._pending = new Map();
		this._seq = 0;
		this._destroyed = false;
		// Q7: bounded main-thread event queue, drained in microtasks (never Atomics.wait).
		this._eventQueue = [];
		this._eventDrainScheduled = false;
		this._eventSeq = 0;
		this._eventDropped = 0;
		// Guest filesystem bridge over the serial console (ttyS0).
		// Capabilities start false; they switch to true only after a
		// successful PING handshake with the guest driver.
		this._fsCapabilities = Object.freeze({ guestFilesystem: false, readdir: false, getFile: false, stagedRuntimeAssets: true });
		this._fsPending = new Map();
		this._fsSeq = 0;
		this._fsBuffer = '';
		this._fsPingResolved = false;
		this.display = Object.freeze({
			capabilities: Object.freeze({ framebuffer: true, serialConsole: true, keyboard: true, mouse: true, gop: false }),
			mount: (element) => this._mountDisplay(element),
			unmount: () => this._unmountDisplay(),
		});
		this.fs = Object.defineProperties({}, {
			capabilities: {
				enumerable: true,
				get: () => this._fsCapabilities,
			},
			readdir: {
				enumerable: true,
				value: async (path) => this._fsRequest('list', path),
			},
			getFile: {
				enumerable: true,
				value: async (path) => this._fsRequest('read', path),
			},
			ping: {
				enumerable: true,
				value: async () => {
					await this._sendFsPing();
				},
			},
			readStagedAsset: {
				enumerable: true,
				value: async (path) => {
					this._assertPath(path, 'vm.fs.readStagedAsset');
					if (typeof this._raw.fs?.read !== 'function') {
						throw new ForgeUnsupportedError('vm.fs.readStagedAsset', 'no staged asset is available');
					}
					return this._raw.fs.read(path);
				},
			},
		});
		this.serial = Object.freeze({
			capabilities: Object.freeze({ text: true, route: 'serial-pty' }),
			send: async (text) => this._serialSend(text),
		});
		this.runtime = Object.freeze({
			info: () => Object.freeze({
				runtime: 'vnext',
				backend: this._backend?.type || 'qemu-wasm',
				execution: 'worker',
				crossOriginIsolated: typeof globalThis !== 'undefined' && globalThis.crossOriginIsolated === true,
				mainThreadBlocking: 'unknown',
			}),
		});
	}
	manifest() { return structuredClone(this._manifest); }
	state() { return this._state; }
	on(name, handler) { return this._events.on(name, handler); }
	off(name, handler) { return this._events.off(name, handler); }
	emit(name, message, code = 0) { return this._events.emit(name, message, code); }

	_mountDisplay(element) {
		if (this._destroyed) throw new ForgeConfigError('VM is destroyed');
		if (!element) throw new ForgeConfigError('display.mount requires a canvas element');
		if (this._keyboardListeners) {
			this._releaseAllKeys();
			this._detachKeyboard();
		}
		const tag = String(element.tagName || '').toLowerCase();
		if (tag !== 'canvas') {
			// Serial/text mount is allowed as no-canvas display target.
			this._displayMounted = true;
			this._canvas = element;
			this.emit('display', 'mounted-text');
			return this;
		}
		if (typeof element.transferControlToOffscreen !== 'function') {
			throw new ForgeUnsupportedError('vm.display.mount', 'OffscreenCanvas is not supported by this browser/canvas');
		}
		this._canvas = element;
		this._offscreen = element.transferControlToOffscreen(); // Q5/Q8: canvas on worker
		this._displayMounted = true;
		this._attachKeyboard(element);
		this.emit('display', 'mounted-offscreen-canvas');
		return this;
	}
	_unmountDisplay() {
		this._releaseAllKeys();
		this._detachKeyboard();
		this._canvas = null;
		this._offscreen = null;
		this._displayMounted = false;
		return this;
	}
	_attachKeyboard(element) {
		if (!this._keyboardEnabled || !element || typeof element.addEventListener !== 'function') return;
		// Make the canvas focusable only when the consumer did not choose a tabindex.
		const hasTabindex = typeof element.hasAttribute === 'function' && element.hasAttribute('tabindex');
		if (!hasTabindex) element.tabIndex = 0;
		this._keyboardTarget = element;
		this._keyboardOptions = { passive: false };
		this._onCanvasKeyDown = (event) => this._handleCanvasKey(event, 'keydown');
		this._onCanvasKeyUp = (event) => this._handleCanvasKey(event, 'keyup');
		this._onCanvasBlur = () => this._releaseAllKeys();
		element.addEventListener('keydown', this._onCanvasKeyDown, this._keyboardOptions);
		element.addEventListener('keyup', this._onCanvasKeyUp, this._keyboardOptions);
		element.addEventListener('blur', this._onCanvasBlur);
		if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
			this._onVisibilityChange = () => {
				if (document.visibilityState === 'hidden' || document.hidden === true) this._releaseAllKeys();
			};
			document.addEventListener('visibilitychange', this._onVisibilityChange);
		}
		this._keyboardListeners = { element };
	}
	_detachKeyboard() {
		const element = this._keyboardTarget;
		if (element && typeof element.removeEventListener === 'function') {
			try { element.removeEventListener('keydown', this._onCanvasKeyDown, this._keyboardOptions); } catch (_e) { /* listener already gone */ }
			try { element.removeEventListener('keyup', this._onCanvasKeyUp, this._keyboardOptions); } catch (_e) { /* listener already gone */ }
			try { element.removeEventListener('blur', this._onCanvasBlur); } catch (_e) { /* listener already gone */ }
		}
		if (this._onVisibilityChange && typeof document !== 'undefined' && typeof document.removeEventListener === 'function') {
			try { document.removeEventListener('visibilitychange', this._onVisibilityChange); } catch (_e) { /* listener already gone */ }
		}
		this._keyboardTarget = null;
		this._keyboardListeners = null;
		this._keyboardOptions = null;
		this._onCanvasKeyDown = null;
		this._onCanvasKeyUp = null;
		this._onCanvasBlur = null;
		this._onVisibilityChange = null;
	}
	_canSendKeyboard() {
		return !this._destroyed && this._keyboardEnabled && this._displayMounted && this._state === 'running';
	}
	_sendKeyRpc(payload) {
		if (!this._canSendKeyboard()) return false;
		try {
			// Fire-and-forget async RPC: the worker acknowledges with {accepted, delivered}.
			const pending = this._rpc('input.key', payload);
			if (pending && typeof pending.catch === 'function') pending.catch(() => {});
			return true;
		} catch (_e) {
			return false;
		}
	}
	_handleCanvasKey(event, type) {
		if (!event || !this._canSendKeyboard()) return;
		if (event.target !== this._canvas || event.isTrusted !== true) return;
		const mapping = resolveKeyboardMapping(event);
		if (!mapping) return; // unmapped keys keep their normal browser behaviour
		if (typeof event.preventDefault === 'function') event.preventDefault();
		const payload = buildKeyboardPayload(event, type, mapping);
		// keyCode+location uniquely identifies every allowlisted key (including
		// left/right modifiers) and stays stable if keyup lacks `code`.
		const identity = `${payload.keyCode}:${payload.location}`;
		if (type === 'keydown') this._pressedKeys.set(identity, payload);
		else this._pressedKeys.delete(identity);
		this._sendKeyRpc(payload);
	}
	_releaseAllKeys() {
		if (!this._pressedKeys || this._pressedKeys.size === 0) return;
		const held = Array.from(this._pressedKeys.values()).reverse();
		this._pressedKeys.clear();
		if (!this._canSendKeyboard()) return;
		const timeStamp = keyboardNow();
		for (const entry of held) {
			this._sendKeyRpc({
				...entry,
				type: 'keyup',
				repeat: false,
				ctrlKey: false, shiftKey: false, altKey: false, metaKey: false,
				timeStamp,
			});
		}
	}

	_ensureWorker() {
		if (this._worker) return this._worker;
		if (typeof Worker === 'undefined') throw new ForgeWorkerError('Web Worker is not available in this environment');
		const isolated = (typeof globalThis !== 'undefined' && globalThis.crossOriginIsolated === true);
		if (!isolated) {
			this.emit('warning', 'crossOriginIsolated is not enabled; SharedArrayBuffer/worker mode may be unavailable');
		}
		const workerUrl = this._workerUrl || new URL('./vnext.worker.js', import.meta.url);
		const worker = new Worker(workerUrl, { type: 'module' });
		worker.onmessage = (ev) => this._onWorkerMessage(ev.data);
		worker.onerror = (err) => {
			const msg = err?.message || 'worker error';
			this.emit('error', msg);
			this._rejectAllPending(new ForgeWorkerError(msg, { cause: err }));
		};
		this._worker = worker;
		return worker;
	}

	_onWorkerMessage(data) {
		if (!data || typeof data !== 'object') return;
		if (data.type === 'event') {
			const name = data.name || 'backend';
			const msg = data.message ?? data.msg ?? '';
			const code = data.code ?? 0;
			// Guest filesystem bridge: intercept serial output from the guest
			// and parse request-response frames (PING/PONG/LIST/READ).
			if (name === 'serial') {
				this._feedFsSerial(msg);
			}
			if (name === 'state') this._state = this._mapState(msg);
			this._enqueueEvent({ name, msg, code, seq: data.seq ?? ++this._eventSeq });
			return;
		}
		if (data.type === 'rpc-result') {
			const pending = this._pending.get(data.id);
			if (!pending) return;
			this._pending.delete(data.id);
			if (data.ok) pending.resolve(data.result);
			else pending.reject(new ForgeWorkerError(data.error?.message || 'worker rpc failed', data.error || {}));
		}
	}
	_enqueueEvent(event) {
		const MAX_QUEUE = 512;
		const coalescable = (name) => name === 'serial' || name === 'display' || name === 'input';
		if (this._eventQueue.length >= MAX_QUEUE) {
			if (coalescable(event.name)) {
				this._eventDropped++;
				return;
			}
			// Control events are never silently lost: coalesce the oldest
			// non-control event to make room, and report the overflow.
			const index = this._eventQueue.findIndex((e) => coalescable(e.name));
			if (index >= 0) {
				this._eventDropped++;
				this._eventQueue.splice(index, 1);
			}
		}
		this._eventQueue.push(event);
		if (!this._eventDrainScheduled) {
			this._eventDrainScheduled = true;
			queueMicrotask(() => this._drainEvents());
		}
	}
	_drainEvents() {
		this._eventDrainScheduled = false;
		const BATCH = 128;
		for (let i = 0; i < BATCH && this._eventQueue.length > 0; i++) {
			const event = this._eventQueue.shift();
			this.emit(event.name, event.msg, event.code);
		}
		if (this._eventDropped > 0) {
			const dropped = this._eventDropped;
			this._eventDropped = 0;
			this.emit('warning', `event queue overflow; dropped ${dropped} events`);
		}
		if (this._eventQueue.length > 0) {
			this._eventDrainScheduled = true;
			queueMicrotask(() => this._drainEvents());
		}
	}
	_rejectAllPending(err) {
		for (const [, p] of this._pending) p.reject(err);
		this._pending.clear();
	}
	_mapState(msg) {
		const m = String(msg || '').toLowerCase();
		if (STATE_NAMES.includes(m)) return m;
		return this._state;
	}
	_rpc(method, params = {}, transfer = []) {
		const worker = this._ensureWorker();
		const id = ++this._seq;
		return new Promise((resolve, reject) => {
			this._pending.set(id, { resolve, reject, method });
			worker.postMessage({ type: 'rpc', id, method, params }, transfer);
		});
	}

	// --- Guest filesystem bridge over ttyS0 serial ---------------------------
	// Frame format (big-endian):
	//   [MAGIC:4 "FORG"] [VERSION:2] [SEQ:4] [LENGTH:4] [CRC32:4] [PAYLOAD:LENGTH]
	// Payload is JSON. Parser tolerates arbitrary garbage between frames.

	_crc32(data) {
		let crc = 0xffffffff;
		for (let i = 0; i < data.length; i++) {
			crc ^= data[i];
			for (let b = 0; b < 8; b++) {
				crc = (crc & 1) ? ((crc >>> 1) ^ 0xedb88320) : (crc >>> 1);
			}
		}
		return (crc ^ 0xffffffff) >>> 0;
	}

	_buildFrame(payloadBytes, seq) {
		const magic = [0x46, 0x4f, 0x52, 0x47]; // "FORG"
		const version = 1;
		const len = payloadBytes.length;
		const hdr = [
			...magic,
			(version >> 8) & 0xff, version & 0xff,
			(seq >>> 24) & 0xff, (seq >>> 16) & 0xff, (seq >>> 8) & 0xff, seq & 0xff,
			(len >>> 24) & 0xff, (len >>> 16) & 0xff, (len >>> 8) & 0xff, len & 0xff,
		];
		const crcData = [...hdr, ...payloadBytes];
		const crc = this._crc32(crcData);
		return [
			...hdr,
			(crc >>> 24) & 0xff, (crc >>> 16) & 0xff, (crc >>> 8) & 0xff, crc & 0xff,
			...payloadBytes,
		];
	}

	_sendFsFrame(type, seq, path) {
		const payload = JSON.stringify({ type, seq, path });
		const bytes = [];
		for (let i = 0; i < payload.length; i++) bytes.push(payload.charCodeAt(i) & 0xff);
		const frame = this._buildFrame(bytes, seq);
		// Send raw bytes: keyboard_send_text UTF-8-encodes strings, which would
		// expand any frame byte >= 0x80 (typically the CRC) and break framing.
		const frameBytes = Uint8Array.from(frame);
		// Fire-and-forget: response arrives through serial events and resolves the pending promise.
		this._rpc('serial.send', { text: frameBytes }).catch(() => {});
	}

	_validateFsPath(path, methodName) {
		if (typeof path !== 'string' || path.length === 0) {
			throw new ForgeConfigError(`vm.fs.${methodName}: invalid path`);
		}
		if (path.length > 4096) {
			throw new ForgeConfigError(`vm.fs.${methodName}: path too long`);
		}
		if (path.includes('\0') || path.includes('\n') || path.includes('..')) {
			throw new ForgeConfigError(`vm.fs.${methodName}: invalid path`);
		}
		// '/' is root; everything else is relative to the guest FS root.
		// Absolute paths like '/etc' are allowed and normalized by the agent.
		if (path !== '/' && path.startsWith('/')) {
			// Strip leading '/' so the agent receives 'etc', 'etc/os-release', etc.
			return path.slice(1);
		}
		return path;
	}

	async _fsRequest(type, path) {
		const methodName = type === 'list' ? 'readdir' : 'getFile';
		// Brak agenta: dokładny komunikat przed jakąkolwiek walidacją ścieżki,
		// nawet dla '' lub readdir() bez argumentu.
		if (!this._fsCapabilities.guestFilesystem) {
			throw new ForgeUnsupportedError(
				`vm.fs.${methodName}`,
				'Guest Driver not found. Install here: /driver/linux-x64.sh',
			);
		}
		// Okno jednego żądania: nie wysyłaj nowego, gdy poprzednie wciąż czeka.
		for (const pending of this._fsPending.values()) {
			if (pending.method === 'ping') continue;
			throw new ForgeConfigError(`vm.fs.${methodName}: previous request in progress`);
		}
		const normalized = this._validateFsPath(path, methodName);
		const seq = ++this._fsSeq;
		return new Promise((resolve, reject) => {
			const timer = setTimeout(() => {
				this._fsPending.delete(seq);
				reject(new Error(`vm.fs.${methodName}: guest driver timeout`, { cause: 'FORGE_FS_TIMEOUT' }));
			}, 10000);
			this._fsPending.set(seq, { resolve, reject, timer, method: methodName, path: normalized });
			this._sendFsFrame(type, seq, normalized);
		});
	}

	_feedFsSerial(data) {
		if (typeof data !== 'string' || data.length === 0) return;
		this._fsBuffer += data;
		// Ochrona przed nieograniczonym wzrostem bufora przy uszkodzonej długości ramki.
		if (this._fsBuffer.length > 1048576) {
			this._fsBuffer = this._fsBuffer.slice(-3);
			return;
		}
		while (true) {
			const magicIdx = this._fsBuffer.indexOf('FORG');
			if (magicIdx === -1) {
				if (this._fsBuffer.length > 3) this._fsBuffer = this._fsBuffer.slice(-3);
				return;
			}
			this._fsBuffer = this._fsBuffer.slice(magicIdx);
			if (this._fsBuffer.length < 18) return;
			const seq = ((this._fsBuffer.charCodeAt(6) << 24) |
				(this._fsBuffer.charCodeAt(7) << 16) |
				(this._fsBuffer.charCodeAt(8) << 8) |
				this._fsBuffer.charCodeAt(9)) >>> 0;
			const length = ((this._fsBuffer.charCodeAt(10) << 24) |
				(this._fsBuffer.charCodeAt(11) << 16) |
				(this._fsBuffer.charCodeAt(12) << 8) |
				this._fsBuffer.charCodeAt(13)) >>> 0;
			const frameCrc = ((this._fsBuffer.charCodeAt(14) << 24) |
				(this._fsBuffer.charCodeAt(15) << 16) |
				(this._fsBuffer.charCodeAt(16) << 8) |
				this._fsBuffer.charCodeAt(17)) >>> 0;
			// Wersja ramki musi być 1; odrzucaj nieznane wersje i reskanuj.
			const version = ((this._fsBuffer.charCodeAt(4) << 8) | this._fsBuffer.charCodeAt(5)) >>> 0;
			if (version !== 1) {
				this._fsBuffer = this._fsBuffer.slice(4);
				continue;
			}
			// Ograniczenie długości ramki (max 1 MiB payload).
			if (length > 1048576) {
				this._fsBuffer = this._fsBuffer.slice(4);
				continue;
			}
			if (this._fsBuffer.length < 18 + length) return;
			// CRC over header bytes 0-13 + payload bytes 18..18+length.
			const crcBytes = [];
			for (let i = 0; i < 14; i++) crcBytes.push(this._fsBuffer.charCodeAt(i));
			const payload = this._fsBuffer.slice(18, 18 + length);
			for (let i = 0; i < payload.length; i++) crcBytes.push(payload.charCodeAt(i));
			const calcCrc = this._crc32(crcBytes);
			this._fsBuffer = this._fsBuffer.slice(18 + length);
			if (calcCrc !== frameCrc) continue; // corrupt: drop and rescan
			this._handleFsFrame(seq, payload);
		}
	}

	_handleFsFrame(seq, payload) {
		let msg;
		try { msg = JSON.parse(payload); } catch (_e) { return; }
		// PONG tylko w odpowiedzi na oczekujący PING (match seq). Niesolicytowany PONG ignorowany.
		if (msg.type === 'pong' && msg.ok === true) {
			const pending = this._fsPending.get(seq);
			if (pending && pending.method === 'ping') {
				this._fsPending.delete(seq);
				clearTimeout(pending.timer);
				pending.resolve();
				this._setFsCapabilities(true);
			}
			return;
		}
		const pending = this._fsPending.get(seq);
		if (!pending) return;
		this._fsPending.delete(seq);
		clearTimeout(pending.timer);
		const method = pending.method;
		const pendingPath = pending.path;
		if (msg.type === 'list_response' && method === 'readdir') {
			if (msg.error) {
				pending.reject(new Error(`vm.fs.readdir: ${msg.error}`, { cause: 'FORGE_FS_ERROR' }));
			} else {
				pending.resolve({ entries: msg.entries || [], path: msg.path || pendingPath });
			}
		} else if (msg.type === 'read_response' && method === 'getFile') {
			if (msg.error) {
				pending.reject(new Error(`vm.fs.getFile: ${msg.error}`, { cause: 'FORGE_FS_ERROR' }));
			} else {
				let data;
				try {
					data = Uint8Array.from(atob(msg.data || ''), (c) => c.charCodeAt(0));
				} catch (_e) {
					data = new Uint8Array(0);
				}
				pending.resolve({ data, size: msg.size || data.length, truncated: !!msg.truncated, path: msg.path || pendingPath });
			}
		} else {
			pending.reject(new Error(`vm.fs.${method}: unexpected frame type "${msg.type}"`, { cause: 'FORGE_FS_PROTOCOL' }));
		}
	}

	_setFsCapabilities(enabled) {
		if (enabled === this._fsCapabilities.guestFilesystem) return;
		this._fsCapabilities = Object.freeze({
			guestFilesystem: enabled,
			readdir: enabled,
			getFile: enabled,
			stagedRuntimeAssets: true,
		});
		this.emit('fs.capabilities', { ...this._fsCapabilities });
	}

	_sendFsPing() {
		const seq = ++this._fsSeq;
		return new Promise((resolve, reject) => {
			const timer = setTimeout(() => {
				this._fsPending.delete(seq);
				reject(new Error('guest driver PING timeout', { cause: 'FORGE_FS_PING_TIMEOUT' }));
			}, 5000);
			this._fsPending.set(seq, { resolve, reject, timer, method: 'ping' });
			this._sendFsFrame('ping', seq, '');
		});
	}

	async start() {
		if (this._destroyed) throw new ForgeConfigError('VM is destroyed');
		if (this._started) return this;
		if (!this._displayMounted && this._manifest.display?.backend !== 'none') {
			// Q8: canvas optional, warn when no display is mounted and display was requested.
			this.emit('warning', 'no display found');
		}
		this._ensureWorker();
		const params = {
			manifest: this._manifest,
			manifestUrl: this._manifestUrl,
			backend: this._backend,
			hasDisplay: this._displayMounted,
			engineConfig: toEngineConfig(this._manifest, this._manifestUrl || this._baseUrl),
			sdkBase: SDK_BASE,
			keyboardEnabled: this._keyboardEnabled,
		};
		const transfer = [];
		if (this._offscreen) {
			params.canvas = this._offscreen;
			transfer.push(this._offscreen);
			this._offscreen = null; // transferred
		}
		this._state = 'ready';
		this.emit('state', 'ready');
		try {
			await this._rpc('start', params, transfer);
			this._started = true;
			this._state = 'running';
			this.emit('state', 'running');
			// Bootstrap guest filesystem capability via PING handshake over ttyS0.
			// The guest driver answers with PONG; on receipt capabilities switch to true.
			void this._sendFsPing().catch(() => {});
		} catch (e) {
			this._state = 'error';
			this.emit('error', e.message || String(e));
			throw e;
		}
		return this;
	}
	async pause() { this._ensureWorker(); this._releaseAllKeys(); await this._rpc('pause'); this._state = 'paused'; this.emit('state', 'paused'); return this; }
	async resume() { this._ensureWorker(); await this._rpc('resume'); this._state = 'running'; this.emit('state', 'running'); return this; }
	async stop() { this._pressedKeys.clear(); if (!this._worker) { this._state = 'stopped'; return this; } await this._rpc('stop'); this._state = 'stopped'; this.emit('state', 'stopped'); return this; }
	async reset() { throw new ForgeUnsupportedError('vm.reset', 'runtime reset is not implemented for vnext worker backend yet', 'FORGE_RESET_UNSUPPORTED'); }
	async destroy() {
		if (this._destroyed) return this;
		this._destroyed = true;
		this._pressedKeys.clear();
		this._detachKeyboard();
		try { if (this._worker) await this._rpc('destroy'); } catch (_e) { /* best effort */ }
		try { this._worker?.terminate(); } catch (_e) {}
		this._worker = null;
		this._state = 'stopped';
		this._events.clear();
		this._rejectAllPending(new ForgeError('VM destroyed', 'FORGE_DESTROYED'));
		return this;
	}
	async _serialSend(text) {
		if (this._destroyed) throw new ForgeConfigError('VM is destroyed');
		const value = String(text ?? '');
		// Q9: serial/PTY channel. Output comes back from the guest as a "serial"
		// event; do not echo local input into the guest output stream.
		if (this._worker) await this._rpc('serial.send', { text: value });
		return this;
	}
}

const backendRegistry = new Map();
function registerBackend(nameOrDefinition, maybeFactory) {
	let name, factory, capabilities;
	if (isPlainObject(nameOrDefinition) && typeof nameOrDefinition.type === 'string') {
		name = nameOrDefinition.type;
		factory = nameOrDefinition.create;
		capabilities = nameOrDefinition.capabilities;
	} else {
		name = nameOrDefinition;
		factory = maybeFactory;
	}
	if (typeof name !== 'string' || !name.trim()) throw new ForgeConfigError('Backend name must be a non-empty string');
	if (typeof factory !== 'function') throw new ForgeConfigError('Backend factory must be a function');
	backendRegistry.set(name, { factory, capabilities });
	return ForgeVNext;
}
function listBackends() { return Array.from(backendRegistry.keys()); }
function isForgeError(error) { return error instanceof ForgeError || (error && typeof error === 'object' && typeof error.code === 'string' && error.name?.startsWith('Forge')); }

const ForgeVNext = {
	version: VERSION,
	limit: Object.freeze({ manifestBytes: 256 * 1024 }),
	errors: Object.freeze({
		ForgeError, ForgeConfigError, ForgeManifestError, ForgeResourceError,
		ForgeUnsupportedError, ForgeWorkerError, ForgeBackendError,
	}),
	isForgeError,
	async create(options = {}) {
		if (!isPlainObject(options)) throw new ForgeConfigError('Forge.create options must be an object');
		if ('system' in options) throw new ForgeConfigError('options.system is removed (Q3). Use options.manifest (object or URL).');
		if ('qemuModule' in options || 'engineFactory' in options) {
			throw new ForgeConfigError('options.qemuModule and options.engineFactory are removed (Q10); use options.backend or Forge.registerBackend().');
		}
		const runtime = options.runtime ?? 'vnext'; // Q4
		if (runtime !== 'vnext') throw new ForgeConfigError(`Unsupported runtime "${runtime}". Only "vnext" is supported (Q4/Q5).`);
		const baseUrl = options.baseUrl || (typeof document !== 'undefined' ? document.baseURI : (globalThis.location?.href || 'http://localhost/'));
		const { manifest, manifestUrl } = await normalizeManifest(options.manifest, baseUrl);
		const hasBootSource = manifest.kernel !== undefined || manifest.media?.length > 0 || manifest.firmware === 'uefi';
		if (!hasBootSource && manifest.name.endsWith('-template')) {
			throw new ForgeManifestError(`Manifest "${manifest.name}" is an unbootable template and cannot be started; copy it, add a boot source, and remove the "-template" suffix from name`);
		}
		const backend = options.backend ?? { type: 'qemu-wasm' };
		if (!isPlainObject(backend) || typeof backend.type !== 'string') throw new ForgeConfigError('options.backend.type is required');
		if (backendRegistry.size > 0 && !backendRegistry.has(backend.type) && backend.type !== 'qemu-wasm') {
			throw new ForgeBackendError(`Backend "${backend.type}" is not registered`, { registered: listBackends() });
		}
		if (backend.module) safeUrl(backend.module, baseUrl, 'backend.module'); // /machine/ safety applies by policy
		// Q11: a backend may narrow or reject the manifest's display/input intent.
		const registered = backendRegistry.get(backend.type);
		const caps = registered?.capabilities;
		if (caps?.display && !caps.display.includes(manifest.display.backend)) {
			throw new ForgeBackendError(`Backend "${backend.type}" does not support display.backend "${manifest.display.backend}"`, {
				supported: caps.display,
			});
		}
		if (caps?.input && manifest.input.backend === 'sdl' && caps.input.keyboard === false) {
			throw new ForgeBackendError(`Backend "${backend.type}" does not support SDL input declared by the manifest`, {
				input: caps.input,
			});
		}
		const vm = new ForgeVM({ manifest, manifestUrl, baseUrl, backend, workerUrl: options.workerUrl });
		return vm;
	},
	validateManifest(input, context) {
		try { return { valid: true, errors: [], value: validateManifest(input, context?.base || context?.systemUrl) }; }
		catch (e) { return { valid: false, errors: [e.message], value: null }; }
	},
	registerBackend,
	backends: listBackends,
	diagnostics: Object.freeze({ registerModule() { throw new ForgeUnsupportedError('Forge.diagnostics.registerModule', 'vnext diagnostics bridge not wired in this build'); }, listModules() { return []; } }),
};

export default ForgeVNext;
export {
	ForgeVNext, ForgeVNext as Forge, ForgeVM,
	ForgeError, ForgeConfigError, ForgeManifestError, ForgeResourceError,
	ForgeUnsupportedError, ForgeWorkerError, ForgeBackendError,
	validateManifest, registerBackend, EVENT_NAMES, STATE_NAMES, VERSION,
};
