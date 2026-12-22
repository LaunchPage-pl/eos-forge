// EOS Forge JavaScript host API.
// The C3 engine in build/eos-forge.wasm owns configuration, machine lifecycle,
// backend registration and events. This module only adapts the host (DOM,
// filesystem, networking) and drives the backend.

export const EVENT = Object.freeze({
	READY: 1,
	WARNING: 2,
	ERROR: 3,
	STATE: 4,
	BOOT: 5,
	DISPLAY: 6,
	INPUT: 7,
	BACKEND: 8,
	SERIAL: 9,
});

const EVENT_NAMES = ['none', 'ready', 'warning', 'error', 'state', 'boot', 'display', 'input', 'backend', 'serial'];
const IS_NODE = typeof process !== 'undefined' && Boolean(process.versions?.node);
const encoder = new TextEncoder();

// Copy host input immediately so bytes queued during backend attach cannot be
// mutated by the caller before the QEMU PTY accepts them.
function inputBytes(text) {
	if (text === undefined || text === null) return null;
	if (text instanceof ArrayBuffer) return new Uint8Array(text.slice(0));
	if (ArrayBuffer.isView(text)) {
		return Uint8Array.from(new Uint8Array(text.buffer, text.byteOffset, text.byteLength));
	}
	return encoder.encode(String(text));
}

let nodePath;
let nodeUrl;
let nodeFs;

async function nodeModules() {
	if (!nodePath) {
		nodePath = (await import('node:path')).default;
		nodeUrl = await import('node:url');
		nodeFs = (await import('node:fs/promises')).default;
	}
	return { path: nodePath, url: nodeUrl, fs: nodeFs };
}

function isUrl(spec) {
	return /^[a-z][a-z0-9+.-]*:\/\//i.test(spec);
}

function utf8Bytes(text) {
	return encoder.encode(text).length;
}

async function normalizeSpec(spec) {
	if (IS_NODE) {
		if (isUrl(spec)) return spec;
		const { path } = await nodeModules();
		return path.resolve(spec);
	}
	return new URL(spec, globalThis.document?.baseURI || globalThis.location?.href).href;
}

async function loadText(spec) {
	const resolved = await normalizeSpec(spec);
	if (resolved.startsWith('http://') || resolved.startsWith('https://')) {
		const response = await fetch(resolved);
		if (!response.ok) throw new Error(`eos.load: cannot read ${resolved}: HTTP ${response.status}`);
		return response.text();
	}
	if (IS_NODE) {
		const { url, fs } = await nodeModules();
		const file = resolved.startsWith('file://') ? url.fileURLToPath(resolved) : resolved;
		return fs.readFile(file, 'utf8');
	}
	const response = await fetch(resolved);
	if (!response.ok) throw new Error(`eos.load: cannot read ${resolved}: HTTP ${response.status}`);
	return response.text();
}

async function toHostPath(spec) {
	const normalized = await normalizeSpec(spec);
	if (IS_NODE && normalized.startsWith('file://')) {
		const { url } = await nodeModules();
		return url.fileURLToPath(normalized);
	}
	return normalized;
}

async function resolveAsset(configSpec, asset) {
	if (isUrl(asset)) return asset;
	if (IS_NODE) {
		const { path, url } = await nodeModules();
		let base = configSpec;
		if (base.startsWith('file://')) base = url.fileURLToPath(base);
		else if (!path.isAbsolute(base)) base = path.resolve(base);
		return path.resolve(path.dirname(base), asset);
	}
	return new URL(asset, new URL(configSpec, globalThis.document?.baseURI || globalThis.location?.href)).href;
}

async function loadCoreFactory(glueSpec) {
	if (IS_NODE) {
		const { pathToFileURL } = await import('node:url');
		const spec = /^(file|data|node):/i.test(glueSpec) ? glueSpec : pathToFileURL(glueSpec).href;
		const factory = (await import(spec)).default;
		if (typeof factory !== 'function') throw new Error('eos.load: engine glue does not export a factory');
		return factory;
	}
	await new Promise((resolve, reject) => {
		const script = document.createElement('script');
		script.src = glueSpec;
		script.onload = resolve;
		script.onerror = () => reject(new Error(`eos.load: cannot load ${glueSpec}`));
		document.head.appendChild(script);
	});
	const factory = globalThis.createEosForge;
	if (typeof factory !== 'function') throw new Error('eos.load: createEosForge was not defined by the engine glue');
	return factory;
}

function createCore(mod) {
	const json = mod._malloc(16384);
	const error = mod._malloc(256);
	const event = mod._malloc(512);
	const message = mod._malloc(8192);
	if (!json || !error || !event || !message) throw new Error('eos.load: cannot allocate core buffers');

	function put(text, pointer, capacity) {
		const bytes = utf8Bytes(text);
		if (bytes + 1 > capacity) throw new Error('eos.load: text exceeds host/core buffer');
		mod.stringToUTF8(text, pointer, bytes + 1);
		return bytes;
	}

	return {
		mod,
		validate(text) {
			const n = put(text, json, 16384);
			return mod._eos_config_validate(json, n, error, 256) === 0;
		},
		lastError() {
			return mod.UTF8ToString(error);
		},
		create(text) {
			const n = put(text, json, 16384);
			return mod._eos_machine_create(json, n, error, 256);
		},
		emit(type, code, text) {
			const n = put(text, message, 8192);
			return mod._eos_event_emit(type, code, message, n);
		},
		poll() {
			const result = [];
			while (mod._eos_event_pop(event, 512)) {
				const parts = mod.UTF8ToString(event).split('|');
				result.push({
					type: Number(parts[0]),
					code: Number(parts[1]),
					msg: parts.slice(2).join('|'),
				});
			}
			return result;
		},
		free() {
			mod._free(json);
			mod._free(error);
			mod._free(event);
			mod._free(message);
		},
	};
}

export const eos = {
	async load(options = {}) {
		if (options.configText === undefined && !options.config) {
			throw new Error('eos.load: options.config or options.configText is required');
		}

		// Inline config text is used by the Forge SDK: system JSON is validated
		// there and runtime paths must come from the SDK origin, not from a
		// config document supplied by third parties.
		const configText = options.configText !== undefined
			? String(options.configText)
			: await loadText(options.config);
		let config;
		try {
			config = JSON.parse(configText);
		} catch (error) {
			throw new Error(`eos.load: config is not JSON: ${error.message}`);
		}

		const engineSource = options.engine || new URL('../build/eos-forge.wasm', import.meta.url).href;
		const engine = await normalizeSpec(engineSource);
		const glueSource = options.glue || engineSource.replace(/\.wasm$/i, IS_NODE ? '.cjs' : '.js');
		const glue = await normalizeSpec(glueSource);
		const factory = await loadCoreFactory(glue);
		const mod = await factory({
			locateFile: (name) => name.endsWith('.wasm') ? engine : name,
		});
		const core = createCore(mod);
		if (!core.validate(configText)) throw new Error(`eos.load: invalid config: ${core.lastError()}`);
		const handle = core.create(configText);
		if (handle < 1) throw new Error(`eos.load: cannot create machine: ${core.lastError()}`);

		const listeners = new Map();
		let readyResolve;
		let readyReject;
		const readyPromise = new Promise((resolve, reject) => {
			readyResolve = resolve;
			readyReject = reject;
		});
		// start()/resume() await this promise; avoid an unhandled rejection when
		// no caller is attached yet (for example on a download error).
		void readyPromise.catch(() => {});
		const state = {
			config,
			configSpec: options.config,
			resolve: (asset) => resolveAsset(options.config, asset),
			screen: null,
			qemuModuleUrl: null,
			qemuWasmPath: null,
			qemuJsPath: null,
			emu: null,
			// The core reports RUNNING before the QEMU module finishes attaching.
			// Input received in that window waits here and is flushed into the PTY.
			inputQueue: [],
			attaching: false,
			assetQuery: '',
			runPromise: null,
			destroyed: false,
			startPromise: null,
			readyResolve,
			readyReject,
			readyPromise,
			display: null,
			handle,
			started: false,
			attachListeners: null,
			// Forge Inspector internal listeners. Never exposed through the
			// public ForgeVM API; only reachable via Symbol.for bridge below.
			inspectorEmulatorListeners: new Set(),
			notifyInspectorEmulator() {
				for (const callback of [...this.inspectorEmulatorListeners]) {
					try { callback(this.emu || null); } catch (_) { /* isolated */ }
				}
			},
		};

		// QEMU WASM artifact paths.
		state.qemuWasmPath = options.qemu?.wasm
			? await resolveAsset(options.config, options.qemu.wasm)
			: new URL('./vendor/qemu_wasm/qemu-system-x86_64.wasm', import.meta.url).href;
		state.qemuJsPath = options.qemu?.js
			? await resolveAsset(options.config, options.qemu.js)
			: new URL('./vendor/qemu_wasm/qemu-system-x86_64.js', import.meta.url).href;
		state.qemuWorkerPath = options.qemu?.worker
			? await resolveAsset(options.config, options.qemu.worker)
			: state.qemuJsPath.replace(/[^/]+$/, 'qemu-system-x86_64.worker.js');

		// Events produced during eos.load() are kept until a callback is registered.
		// The core ring is bounded, and so is this replay buffer.
		const pending = [];
		function remember(payload) {
			pending.push(payload);
			if (pending.length > 256) pending.shift();
		}
		function deliver(payload) {
			for (const callback of listeners.get(payload.name) || []) callback(payload);
			for (const callback of listeners.get('*') || []) callback(payload);
		}
		function dispatch(evt) {
			const name = EVENT_NAMES[evt.type] || 'unknown';
			const payload = { name, type: evt.type, code: evt.code, msg: evt.msg, message: evt.msg };
			if (!listeners.has(name) && !listeners.has('*')) {
				remember(payload);
				return;
			}
			deliver(payload);
		}

		let pumpTimer = null;
		let destroyed = false;
		function pump() {
			if (destroyed) return;
			for (const evt of core.poll()) dispatch(evt);
		}

		state.attachListeners = (emulator) => {
			emulator.add_listener('emulator-ready', () => core.emit(EVENT.READY, 0, 'emulator ready'));
			emulator.add_listener('emulator-loaded', () => state.readyResolve?.());
			emulator.add_listener('emulator-started', () => core.emit(EVENT.BOOT, 0, 'guest execution started'));
			emulator.add_listener('emulator-stopped', () => core.emit(EVENT.STATE, 4, 'emulator stopped'));
			emulator.add_listener('download-error', (detail) => {
				const message = `download error: ${detail?.file_name || 'unknown file'}`;
				core.emit(EVENT.ERROR, 0, message);
				state.readyReject?.(new Error(message));
			});
			emulator.add_listener('error', (detail) => {
				const message = `emulator error: ${detail?.message || detail || 'unknown error'}`;
				core.emit(EVENT.ERROR, 0, message);
				state.readyReject?.(new Error(message));
			});
			emulator.add_listener('serial0-output-byte', (byte) => {
				// Deliver serial bytes synchronously. A boot burst can emit far
				// more than the core event ring's 128 slots before the next poll,
				// which would drop bytes and corrupt the transcript.
				const msg = String.fromCharCode(byte);
				const payload = { name: 'serial', type: EVENT.SERIAL, code: byte, msg, message: msg };
				if (listeners.has('serial') || listeners.has('*')) deliver(payload);
				else remember(payload);
			});
			// Let Inspector sessions observe emitter attachment (before init).
			state.notifyInspectorEmulator();
		};

		const vm = {
			handle,
			raw: mod,
			state() {
				return mod._eos_machine_state(handle);
			},
			event(name, callback) {
				if (!listeners.has(name)) listeners.set(name, new Set());
				listeners.get(name).add(callback);
				for (const payload of pending.slice()) {
					if (name === '*' || payload.name === name) callback(payload);
				}
				pump();
				return () => listeners.get(name)?.delete(callback);
			},
			on: null,
			async mount(kind, element) {
				if (kind !== 'display') throw new Error(`eos.mount: unsupported target '${kind}'`);
				if (!IS_NODE && element) {
					if (String(element.tagName).toLowerCase() === 'canvas') {
						const container = document.createElement('div');
						const text = document.createElement('div');
						text.style.whiteSpace = 'pre';
						text.style.font = '14px monospace';
						text.style.lineHeight = '14px';
						element.parentNode?.insertBefore(container, element);
						container.appendChild(text);
						container.appendChild(element);
						element.style.display = 'block';
						state.screen = container;
					} else {
						state.screen = element;
					}
				}
				mod._eos_display_attach(handle,
					config.display?.width || 1024,
					config.display?.height || 768,
					config.display?.depth || 32);
				pump();
				return vm;
			},
			async run() {
				if (state.started) return vm;
				if (state.runPromise) return state.runPromise;
				state.attaching = true;
				state.runPromise = (async () => {
					try {
						state.qemuModuleUrl = options.qemu?.module || new URL('./qemu-wasm-module.js', import.meta.url).href;
						try {
							state.assetQuery = new URL(state.qemuModuleUrl, globalThis.location?.href).search;
						} catch {
							state.assetQuery = '';
						}
						const { installQemuBackend } = await import(`./qemu-backend.js${state.assetQuery}`);
						const backend = installQemuBackend(mod, state, state.qemuModuleUrl);
						if (mod._eos_machine_set_backend(handle, backend.id) !== 0) {
							throw new Error('eos.run: cannot attach backend');
						}
						if (mod._eos_machine_start(handle) !== 0) {
							throw new Error('eos.run: machine failed to start');
						}
						if (state.startPromise) await state.startPromise;
						state.started = true;
						pump();
						return vm;
					} catch (error) {
						state.inputQueue.length = 0;
						throw error;
					} finally {
						state.attaching = false;
						state.runPromise = null;
					}
				})();
				return state.runPromise;
			},
			async pause() {
				if (mod._eos_machine_pause(handle) !== 0) throw new Error('eos.pause: invalid state');
				pump();
				return vm;
			},
			async resume() {
				if (mod._eos_machine_resume(handle) !== 0) throw new Error('eos.resume: invalid state');
				if (state.startPromise) await state.startPromise;
				pump();
				return vm;
			},
			async stop() {
				if (mod._eos_machine_stop(handle) !== 0) throw new Error('eos.stop: invalid state');
				pump();
				return vm;
			},
			async destroy() {
				destroyed = true;
				state.destroyed = true;
				state.inputQueue.length = 0;
				if (pumpTimer) clearInterval(pumpTimer);
				mod._eos_machine_destroy(handle);
				pump();
				state.inspectorEmulatorListeners.clear();
				core.free();
				return vm;
			},
			sendText(text) {
				if (state.emu) {
					state.emu.keyboard_send_text(text);
					return vm;
				}
				// While the machine is starting (or running with attach still
				// pending), keep input in order instead of failing at the caller.
				if (state.attaching || state.started || state.runPromise) {
					const bytes = inputBytes(text);
					if (bytes) state.inputQueue.push(bytes);
					return vm;
				}
				throw new Error('eos.sendText: emulator is not running');
			},
			// Diagnostic snapshot for probes; safe to call in any lifecycle state.
			_debugState() {
				return {
					emulator: Boolean(state.emu),
					attaching: state.attaching,
					started: state.started,
					runPending: Boolean(state.runPromise),
					destroyed: state.destroyed,
					queued: state.inputQueue.length,
					machine: mod._eos_machine_state(handle),
				};
			},
		};
		vm.on = vm.event;
		// Internal Forge Inspector bridge (non-enumerable symbol). Diagnostics
		// only reads metadata/counters and subscribes to emulator replacement;
		// it never drives the virtual machine through this object.
		// Internal worker wake hook (non-enumerable symbol, not public API).
		// The vNext worker uses it to signal QEMU's idle PTY poll without
		// queueing any byte on COM1. Inspector's bridge above stays read-only.
		try {
			Object.defineProperty(vm, Symbol.for('forge.vnext.guestWake'), {
				value: () => {
					try {
						const emu = state.emu;
						if (!emu || typeof emu._wakePtyWait !== 'function') return 0;
						return emu._wakePtyWait();
					} catch (_) { return 0; }
				},
				enumerable: false,
				configurable: false,
				writable: false,
			});
		} catch (_) { /* symbols unavailable: keyboard wake retries are no-ops */ }
		try {
			Object.defineProperty(vm, Symbol.for('forge.inspector.bridge'), {
				value: Object.freeze({
					emulator: () => state.emu || null,
					canvas: () => {
						try {
							const fromEmu = state.emu && typeof state.emu._canvasFromScreen === 'function'
								? state.emu._canvasFromScreen() : null;
							if (fromEmu) return fromEmu;
							if (state.screen && typeof state.screen.querySelector === 'function') {
								return state.screen.querySelector('canvas');
							}
							return null;
						} catch (_) { return null; }
					},
					ptyInput: () => {
						try {
							const stats = state.emu && typeof state.emu.getInspectorPtyInput === 'function'
								? state.emu.getInspectorPtyInput() : null;
							return stats || { count: 0, lastAt: 0 };
						} catch (_) { return { count: 0, lastAt: 0 }; }
					},
					onEmulator(callback) {
						if (typeof callback !== 'function') return () => {};
						state.inspectorEmulatorListeners.add(callback);
						try { callback(state.emu || null); } catch (_) { /* isolated */ }
						return () => state.inspectorEmulatorListeners.delete(callback);
					},
				}),
				enumerable: false,
				configurable: false,
				writable: false,
			});
		} catch (_) { /* symbols unavailable: Inspector reports unsupported */ }
		vm.fs = Object.freeze({
			async read(file) {
				if (!state.emu) throw new Error('eos.fs.read: emulator is not running');
				const data = await state.emu.read_file(file);
				if (!data) throw new Error(`eos.fs.read: filesystem is not available for '${file}'`);
				return data;
			},
			async readText(file) {
				return new TextDecoder().decode(await vm.fs.read(file));
			},
		});
		pumpTimer = setInterval(pump, 40);
		if (IS_NODE) pumpTimer.unref?.();
		pump();
		return vm;
	},
};

export default eos;
