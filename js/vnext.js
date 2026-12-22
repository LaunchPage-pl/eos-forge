// EOS Forge vNext public API (worker-managed, OffscreenCanvas-capable).
// Decision-aligned (Q1-Q15): manifest object/URL, no system/engine, runtime vnext default,
// vnext manages Web Workers, SharedArrayBuffer/COOP+COEP expected, ABI v1 consumer bridge,
// canvas optional (warning "no display found"), no sendKey, vm.serial.send(), vm.manifest(),
// reset() throws UNSUPPORTED, vm.on("", cb) catch-all, registerBackend().

const VERSION = '2.0.0-vnext';
const SCHEMA_ID = 'forge-manifest/v1';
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
	const response = await fetch(url, { mode: 'cors', credentials: 'omit' });
	if (!response.ok) throw new ForgeConfigError(`${label} could not be fetched: HTTP ${response.status}`, { url, status: response.status });
	return await response.json();
}

function validateManifest(input) {
	if (!isPlainObject(input)) throw new ForgeConfigError('Manifest must be a JSON object');
	if (input.schema !== SCHEMA_ID) throw new ForgeConfigError(`Manifest schema must be "${SCHEMA_ID}"`);
	if (input.engine !== undefined) throw new ForgeConfigError('Manifest must not contain "engine" (Q2)');
	if (input.system !== undefined) throw new ForgeConfigError('Manifest must not contain "system"; use top-level manifest (Q3)');
	const allowed = new Set(['schema','name','description','notes','memory','bootOrder','firmware','uefi','kernel','initrd','cmdline','media','display','input','backend']);
	for (const key of Object.keys(input)) if (!allowed.has(key)) throw new ForgeConfigError(`Manifest contains unknown key "${key}"`);
	if (typeof input.name !== 'string' || !input.name.trim()) throw new ForgeConfigError('Manifest "name" is required');
	const memory = input.memory ?? 134217728;
	if (!Number.isInteger(memory) || memory < 16 * 1024 * 1024 || memory > 1024 * 1024 * 1024 || (memory & (memory - 1)) !== 0) {
		throw new ForgeConfigError('Manifest "memory" must be a power of two between 16 MiB and 1 GiB');
	}
	const manifest = structuredClone(input);
	manifest.memory = memory;
	manifest.display = manifest.display ?? { width: 1024, height: 768, depth: 32, backend: 'sdl' };
	if (!isPlainObject(manifest.display)) throw new ForgeConfigError('Manifest "display" must be an object');
	manifest.display.backend = manifest.display.backend ?? 'sdl';
	manifest.input = manifest.input ?? { backend: manifest.display.backend === 'none' ? 'none' : 'sdl' };
	if (!isPlainObject(manifest.input)) throw new ForgeConfigError('Manifest "input" must be an object');
	if (!['sdl','none'].includes(manifest.display.backend)) throw new ForgeConfigError('Manifest display.backend must be "sdl" or "none"');
	if (!['sdl','none'].includes(manifest.input.backend)) throw new ForgeConfigError('Manifest input.backend must be "sdl" or "none"');
	return Object.freeze(manifest);
}

async function normalizeManifest(manifestOption, baseUrl) {
	if (manifestOption === undefined || manifestOption === null) throw new ForgeConfigError('Forge.create requires options.manifest (object or URL string)');
	if (typeof manifestOption === 'string') {
		const url = safeUrl(manifestOption, baseUrl, 'manifest');
		const json = await fetchJson(url, 'manifest');
		return { manifest: validateManifest(json), manifestUrl: url };
	}
	if (isPlainObject(manifestOption)) return { manifest: validateManifest(manifestOption), manifestUrl: null };
	throw new ForgeConfigError('options.manifest must be an object or URL string');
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
	constructor({ manifest, manifestUrl, backend, workerUrl }) {
		this._manifest = manifest;
		this._manifestUrl = manifestUrl;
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
		this.display = Object.freeze({
			capabilities: Object.freeze({ framebuffer: true, serialConsole: true, keyboard: true, mouse: true }),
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
			send: async (text) => this._serialSend(text),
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
			this.emit(name, msg, code);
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
		if (!this._displayMounted) {
			// Q8: canvas optional, warn when no display.
			this.emit('warning', 'no display found');
		}
		this._ensureWorker();
		const params = {
			manifest: this._manifest,
			manifestUrl: this._manifestUrl,
			backend: this._backend,
			hasDisplay: this._displayMounted,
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
		this.emit('serial', value);
		// Q9: serial/PTY channel. Worker backend may implement actual delivery.
		if (this._worker) await this._rpc('serial.send', { text: value });
		return this;
	}
}

const backendRegistry = new Map();
function registerBackend(name, factory) {
	if (typeof name !== 'string' || !name.trim()) throw new ForgeConfigError('Backend name must be a non-empty string');
	if (typeof factory !== 'function') throw new ForgeConfigError('Backend factory must be a function');
	backendRegistry.set(name, factory);
	return Forge;
}
function listBackends() { return Array.from(backendRegistry.keys()); }

const Forge = {
	version: VERSION,
	engines: Object.freeze(['qemu-wasm']),
	errors: Object.freeze({ ForgeError, ForgeConfigError, ForgeUnsupportedError, ForgeWorkerError, ForgeBackendError }),
	async create(options = {}) {
		if (!isPlainObject(options)) throw new ForgeConfigError('Forge.create options must be an object');
		if ('system' in options) throw new ForgeConfigError('options.system is removed (Q3). Use options.manifest (object or URL).');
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
		const vm = new ForgeVM({ manifest, manifestUrl, backend, workerUrl: options.workerUrl });
		return vm;
	},
	validateManifest(input) {
		try { return { valid: true, errors: [], value: validateManifest(input) }; }
		catch (e) { return { valid: false, errors: [e.message], value: null }; }
	},
	registerBackend,
	backends: listBackends,
	diagnostics: Object.freeze({ registerModule() { throw new ForgeUnsupportedError('Forge.diagnostics.registerModule', 'vnext diagnostics bridge not wired in this build'); }, listModules() { return []; } }),
};

export default Forge;
export { Forge, ForgeVM, ForgeError, ForgeConfigError, ForgeUnsupportedError, ForgeWorkerError, ForgeBackendError, validateManifest, registerBackend, EVENT_NAMES, STATE_NAMES, VERSION };
