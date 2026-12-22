// EOS Forge vNext - Web Worker management library loaded by /forge.js.
// This module owns worker lifecycle, SAB/COOP+COEP expectations, OffscreenCanvas
// transfer, manifest validation, RPC event streaming and backend registration.
// The public SDK entrypoint is /forge.js, which imports this library.
// Decision-aligned (Q1-Q15): manifest object/URL, no system/engine, runtime vnext default,
// canvas optional (warning "no display found"), no sendKey, vm.serial.send(), vm.manifest(),
// reset() throws UNSUPPORTED, vm.on("", cb) catch-all, registerBackend().

const VERSION = '2.0.0-vnext';
const SCHEMA_ID = 'forge-manifest/v1';
// Runtime assets belong to the SDK origin, never to the untrusted manifest.
const SDK_BASE = (() => {
	try { return new URL('./', import.meta.url).href; }
	catch { return globalThis.location?.href || 'http://localhost/'; }
})();
const EVENT_NAMES = Object.freeze([
	'ready', 'warning', 'error', 'state', 'boot', 'display', 'input', 'backend', 'serial', '*'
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
	const allowed = new Set(['schema','name','description','notes','memory','template','bootOrder','firmware','uefi','kernel','initrd','cmdline','ovmfCode','ovmfVars','media','display','input']);
	for (const key of Object.keys(input)) if (!allowed.has(key)) throw new ForgeManifestError(`Manifest contains unknown key "${key}"`);
	if (typeof input.name !== 'string' || !input.name.trim() || input.name.length > 63) {
		throw new ForgeManifestError('Manifest "name" is required (1..63 characters)');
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
	for (const key of ['kernel', 'initrd', 'ovmfCode', 'ovmfVars']) {
		if (manifest[key] !== undefined) resource(manifest[key], `manifest.${key}`);
	}
	if (manifest.uefi !== undefined) {
		if (!isPlainObject(manifest.uefi)) throw new ForgeManifestError('Manifest "uefi" must be an object');
		for (const key of Object.keys(manifest.uefi)) {
			if (!['backend','rom','code','vars'].includes(key)) throw new ForgeManifestError(`Manifest uefi contains unknown key "${key}"`);
			if (['rom','code','vars'].includes(key)) resource(manifest.uefi[key], `manifest.uefi.${key}`);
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
	if (!hasBootSource) throw new ForgeManifestError('Manifest needs a boot source: "kernel", "media", or firmware "uefi"');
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
		if (manifest.uefi?.rom) {
			config.uefi_rom = resolve(manifest.uefi.rom);
			config.uefi_backend = manifest.uefi.backend || 'u-boot';
			config.vga_bios = new URL('pc-bios/vgabios-stdvga.bin', machine).href;
		} else {
			config.uefi_backend = manifest.uefi?.backend || 'ovmf';
			if (manifest.ovmfCode) config.ovmf_code = resolve(manifest.ovmfCode);
			if (manifest.ovmfVars) config.ovmf_vars = resolve(manifest.ovmfVars);
			config.vga_bios = new URL('pc-bios/vgabios-stdvga.bin', machine).href;
		}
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
		this._events = makeEmitter();
		this._pending = new Map();
		this._seq = 0;
		this._destroyed = false;
		// Q7: bounded main-thread event queue, drained in microtasks (never Atomics.wait).
		this._eventQueue = [];
		this._eventDrainScheduled = false;
		this._eventSeq = 0;
		this._eventDropped = 0;
		this.display = Object.freeze({
			capabilities: Object.freeze({ framebuffer: true, serialConsole: true, keyboard: true, mouse: true, gop: false }),
			mount: (element) => this._mountDisplay(element),
			unmount: () => this._unmountDisplay(),
		});
		this.fs = Object.freeze({
			capabilities: Object.freeze({ guestFilesystem: false, readdir: false, getFile: false, stagedRuntimeAssets: true }),
			readdir: async () => { throw new ForgeUnsupportedError('vm.fs.readdir', 'guest filesystem is not exposed'); },
			getFile: async () => { throw new ForgeUnsupportedError('vm.fs.getFile', 'guest filesystem is not exposed'); },
			readStagedAsset: async () => { throw new ForgeUnsupportedError('vm.fs.readStagedAsset', 'staged asset read requires an active backend runtime'); },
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
		this.emit('display', 'mounted-offscreen-canvas');
		return this;
	}
	_unmountDisplay() {
		this._canvas = null;
		this._offscreen = null;
		this._displayMounted = false;
		return this;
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
		} catch (e) {
			this._state = 'error';
			this.emit('error', e.message || String(e));
			throw e;
		}
		return this;
	}
	async pause() { this._ensureWorker(); await this._rpc('pause'); this._state = 'paused'; this.emit('state', 'paused'); return this; }
	async resume() { this._ensureWorker(); await this._rpc('resume'); this._state = 'running'; this.emit('state', 'running'); return this; }
	async stop() { if (!this._worker) { this._state = 'stopped'; return this; } await this._rpc('stop'); this._state = 'stopped'; this.emit('state', 'stopped'); return this; }
	async reset() { throw new ForgeUnsupportedError('vm.reset', 'runtime reset is not implemented for vnext worker backend yet', 'FORGE_RESET_UNSUPPORTED'); }
	async destroy() {
		if (this._destroyed) return this;
		this._destroyed = true;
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
