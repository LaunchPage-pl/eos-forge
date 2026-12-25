// vnext.worker.js - worker-side RPC for EOS Forge vNext.
// Boots the real QEMU/WASM guest inside this Web Worker and renders guest
// frames into a transferred OffscreenCanvas (Q5/Q8). The neutral stub stays on
// the canvas until a real guest framebuffer frame has been delivered and
// painted to the canvas (putImageData from the worker-side framebuffer loop).
// Protocol: {type:'rpc', id, method, params} -> {type:'rpc-result', id, ok, result|error}
// Events:   {type:'event', seq, name, message, code}

let running = false;
let booted = false;
let seq = 0;
let canvas = null;
let ctx = null;
let frameTimer = null;
let frame = 0;
let stubActive = true;
let vm = null;
let bootPromise = null;
let frameStats = {
	puts: 0,
	width: 0,
	height: 0,
	firstFrameAt: null,
	lastFrameAt: null,
	lastFrameBytes: 0,
};
const wrappedContexts = new WeakSet();

// --- Keyboard bridge (PS/2 path) -------------------------------------------
// SDL2/Emscripten registers keydown/keyup/keypress on `window`, which the DOM
// shim aliases to the worker global (`self`). A real worker never receives
// browser keyboard events, so those listeners are kept in a small registry and
// dispatched when the main thread forwards a trusted key over the async
// `input.key` RPC. The registered Emscripten handler copies the event into WASM
// memory and reaches QEMU through the existing async proxy; nothing here
// touches serial/COM1, blocks, or calls WASM exports directly.
const KEYBOARD_EVENT_TYPES = new Set(['keydown', 'keyup', 'keypress']);
// Same allowlist as js/vnext.js section 2.2: full PC/AT keyCode set (letters,
// digits, punctuation, navigation, F1-F12, numpad and modifiers). The worker
// rejects any other keyCode.
const KEYBOARD_ALLOWED_KEYCODES = new Set([
	...Array.from({ length: 26 }, (_, i) => 65 + i),
	...Array.from({ length: 10 }, (_, i) => 48 + i),
	...Array.from({ length: 12 }, (_, i) => 112 + i),
	...Array.from({ length: 10 }, (_, i) => 96 + i),
	8, 9, 13, 16, 17, 18, 19, 20, 27, 32, 33, 34, 35, 36, 37, 38, 39, 40, 45, 46,
	91, 92, 93, 106, 107, 109, 110, 111, 144, 145,
	186, 187, 188, 189, 190, 191, 192, 219, 220, 221, 222, 226,
]);
// QEMU's Emscripten PTY shim parks the main loop in poll() while stdin is idle.
// A PS/2 scancode delivered through SDL2 therefore waits until that poll wakes
// so the loop runs its timers/SDL refresh and the guest console drains i8042.
// The wake is a deferred, zero-byte PTY signal through the internal
// forge.vnext.guestWake symbol (never COM1/PTY input bytes, never serial.send).
// SDL2 -> i8042 scancodes travel through an async proxy to the QEMU pthread,
// so a wake can arrive before the scancode is enqueued. A continuous coalesced
// wake rhythm (~80-100 ms) keeps waking the idle PTY poll long enough for
// delayed scancodes to be drained by the guest console. The rhythm pulses while
// the VM runs, keyboard is enabled, and the last key event is inside the ~3 s
// tail; each keydown/keyup refreshes the timer.
const PS2_POLL_WAKE_INTERVAL_MS = 90;
const PS2_POLL_WAKE_TAIL_MS = 3000;
const keyboardListeners = [];
const keyboardAwareTargets = new WeakSet();
let keyboardBridgeInstalled = false;
let keyboardEnabled = false;
let ps2WakeTimer = null;
let ps2WakeRunning = false;
let ps2LastKeyTime = 0;
let nativeSelfAdd = null;
let nativeSelfRemove = null;

function keyboardCapture(options) {
	return typeof options === 'boolean' ? options : !!(options && options.capture);
}
function addKeyboardListener(target, type, listener, options) {
	if (!KEYBOARD_EVENT_TYPES.has(type) || listener == null) return;
	const capture = keyboardCapture(options);
	if (keyboardListeners.some((entry) => entry.target === target && entry.type === type && entry.listener === listener && entry.capture === capture)) return;
	keyboardListeners.push({ target, type, listener, capture });
}
function removeKeyboardListener(target, type, listener, options) {
	const capture = keyboardCapture(options);
	for (let i = keyboardListeners.length - 1; i >= 0; i--) {
		const entry = keyboardListeners[i];
		if (entry.target === target && entry.type === type && entry.listener === listener && entry.capture === capture) {
			keyboardListeners.splice(i, 1);
		}
	}
}
function attachKeyboardAwareShimTarget(target) {
	if (!target || keyboardAwareTargets.has(target)) return;
	keyboardAwareTargets.add(target);
	// Shim targets have no native event system: keep only keyboard listeners.
	target.addEventListener = (type, listener, options) => {
		if (KEYBOARD_EVENT_TYPES.has(type)) addKeyboardListener(target, type, listener, options);
	};
	target.removeEventListener = (type, listener, options) => {
		if (KEYBOARD_EVENT_TYPES.has(type)) removeKeyboardListener(target, type, listener, options);
	};
}
function installWorkerKeyboardBridge() {
	if (keyboardBridgeInstalled) return;
	keyboardBridgeInstalled = true;
	nativeSelfAdd = self.addEventListener.bind(self);
	nativeSelfRemove = self.removeEventListener.bind(self);
	const wrappedAdd = function addEventListener(type, listener, options) {
		if (KEYBOARD_EVENT_TYPES.has(type)) {
			addKeyboardListener(self, type, listener, options);
			return;
		}
		return nativeSelfAdd(type, listener, options);
	};
	const wrappedRemove = function removeEventListener(type, listener, options) {
		if (KEYBOARD_EVENT_TYPES.has(type)) {
			removeKeyboardListener(self, type, listener, options);
			return;
		}
		return nativeSelfRemove(type, listener, options);
	};
	try {
		self.addEventListener = wrappedAdd;
		self.removeEventListener = wrappedRemove;
	} catch (_e) {
		Object.defineProperty(self, 'addEventListener', { configurable: true, writable: true, value: wrappedAdd });
		Object.defineProperty(self, 'removeEventListener', { configurable: true, writable: true, value: wrappedRemove });
	}
}
function truncateKeyText(value, maxBytes = 31) {
	if (typeof value !== 'string') return '';
	if (value.length <= maxBytes && /^[\x00-\x7f]*$/.test(value)) return value;
	let out = '';
	let bytes = 0;
	for (const ch of value) {
		const point = ch.codePointAt(0);
		const size = point <= 0x7f ? 1 : point <= 0x7ff ? 2 : point <= 0xffff ? 3 : 4;
		if (bytes + size > maxBytes) break;
		out += ch;
		bytes += size;
	}
	return out;
}
function buildSyntheticEvent(payload) {
	const keyCode = Number(payload.keyCode);
	const now = (typeof performance !== 'undefined' && typeof performance.now === 'function') ? performance.now() : Date.now();
	return {
		type: payload.type,
		timeStamp: Number.isFinite(payload.timeStamp) ? payload.timeStamp : now,
		location: Number.isInteger(payload.location) && payload.location >= 0 && payload.location <= 3 ? payload.location : 0,
		ctrlKey: !!payload.ctrlKey,
		shiftKey: !!payload.shiftKey,
		altKey: !!payload.altKey,
		metaKey: !!payload.metaKey,
		repeat: !!payload.repeat,
		// keypress/SDL_TEXTINPUT is never forwarded; keydown/keyup carry no charCode.
		charCode: 0,
		keyCode,
		which: keyCode,
		key: truncateKeyText(payload.key),
		code: truncateKeyText(payload.code),
		char: '',
		locale: '',
		defaultPrevented: false,
		preventDefault() { this.defaultPrevented = true; },
	};
}
function dispatchKeyboardEvent(event) {
	const snapshot = keyboardListeners.filter((entry) => entry.type === event.type);
	let delivered = 0;
	for (const entry of snapshot) {
		if (!keyboardListeners.includes(entry)) continue; // removed by an earlier listener
		try {
			if (typeof entry.listener === 'function') entry.listener.call(entry.target, event);
			else if (entry.listener && typeof entry.listener.handleEvent === 'function') entry.listener.handleEvent(event);
			delivered++;
		} catch (_e) { /* one failing listener must not block the others */ }
	}
	return delivered;
}
function clearKeyboardListeners() { keyboardListeners.length = 0; }
// Continuous coalesced wake rhythm: wakes QEMU's idle PTY poll at ~80-100 ms
// while VM is running and keyboard is enabled, refreshed on every keydown AND
// keyup, with a ~3 s tail after the last keyboard event to drain stragglers.
// Never blocks, never synchronous, never sends COM1/PTY bytes.
function pulsePs2PollWake() {
	if (!vm || !keyboardEnabled || !running) {
		ps2WakeRunning = false;
		ps2WakeTimer = null;
		return;
	}
	try {
		const wake = vm[Symbol.for('forge.vnext.guestWake')];
		if (typeof wake === 'function') Number(wake()) || 0;
	} catch (_e) { /* keep the rhythm alive */ }
	const now = Date.now();
	const inTail = ps2LastKeyTime > 0 && (now - ps2LastKeyTime) < PS2_POLL_WAKE_TAIL_MS;
	if (keyboardEnabled && running && vm && inTail) {
		ps2WakeTimer = setTimeout(pulsePs2PollWake, PS2_POLL_WAKE_INTERVAL_MS);
	} else {
		ps2WakeRunning = false;
		ps2WakeTimer = null;
	}
}
function startPs2PollWake() {
	if (!vm || !keyboardEnabled || !running || ps2WakeRunning) return;
	ps2WakeRunning = true;
	ps2WakeTimer = setTimeout(pulsePs2PollWake, PS2_POLL_WAKE_INTERVAL_MS);
}
function refreshPs2PollWake() {
	ps2LastKeyTime = Date.now();
	if (!vm || !keyboardEnabled || !running) return;
	if (!ps2WakeRunning) startPs2PollWake();
}
function clearPs2PollWake() {
	clearTimeout(ps2WakeTimer);
	ps2WakeTimer = null;
	ps2WakeRunning = false;
	ps2LastKeyTime = 0;
}

function postEvent(name, message = '', code = 0) {
	self.postMessage({ type: 'event', seq: ++seq, name, message, code });
}

function stopStubTimer() {
	clearInterval(frameTimer);
	frameTimer = null;
}

function drawStubFrame() {
	if (!ctx || !canvas || !stubActive) return;
	frame++;
	const w = canvas.width || 1024;
	const h = canvas.height || 768;
	ctx.fillStyle = '#0e1117';
	ctx.fillRect(0, 0, w, h);
	ctx.fillStyle = '#64748b';
	ctx.font = '16px system-ui, monospace';
	ctx.fillText('EOS Forge vNext - awaiting guest display', 24, 40);
}

function markGuestDisplayReady(reason = 'guest-display-ready') {
	if (!stubActive) return { stubActive: false, changed: false };
	stubActive = false;
	stopStubTimer();
	postEvent('display', reason);
	return { stubActive: false, changed: true };
}

function attachCanvas(offscreen) {
	if (!offscreen || typeof offscreen.getContext !== 'function') return false;
	canvas = offscreen;
	ctx = offscreen.getContext('2d');
	if (!ctx) return false;
	drawStubFrame();
	stopStubTimer();
	if (stubActive) frameTimer = setInterval(drawStubFrame, 250); // worker-owned; never blocks main thread
	return true;
}

function releaseCanvas() {
	stopStubTimer();
	canvas = null;
	ctx = null;
}

// Emscripten's SDL2 port and the C3/EOS host glue were written for a page DOM.
// Give them the minimal browser surface they touch so they can run in a worker.
function ensureWorkerDomShim(sdkBase) {
	if (globalThis.document) return;
	const bounds = (c) => ({
		left: 0, top: 0,
		width: c.clientWidth || c.width || 1024,
		height: c.clientHeight || c.height || 768,
		right: c.clientWidth || c.width || 1024,
		bottom: c.clientHeight || c.height || 768,
	});
	const makeElement = (tagName) => {
		const tag = String(tagName).toUpperCase();
		const element = {
			tagName: tag, style: {}, parentNode: null, children: [],
			appendChild(child) {
				child.parentNode = element;
				element.children.push(child);
				return child;
			},
			insertBefore(child) { return element.appendChild(child); },
			querySelector(selector) {
				const wanted = String(selector || '').replace(/^#/, '').toUpperCase();
				return element.children.find((child) => child.tagName === wanted) || null;
			},
		};
		if (tag === 'CANVAS') {
			Object.assign(element, {
				width: 1024, height: 768,
				get clientWidth() { return this.width; },
				get clientHeight() { return this.height; },
				getBoundingClientRect() { return bounds(this); },
				getContext: () => ({
					createImageData: (w, h) => ({ width: w, height: h, data: new Uint8ClampedArray(w * h * 4) }),
					putImageData() {}, fillRect() {}, drawImage() {},
					getImageData: (x, y, w, h) => ({ data: new Uint8ClampedArray(w * h * 4) }),
				}),
				addEventListener() {}, removeEventListener() {}, toDataURL: () => '',
			});
		}
		return element;
	};
	globalThis.window = self;
	globalThis.screen = { width: 1024, height: 768, availWidth: 1024, availHeight: 768, colorDepth: 32 };
	if (typeof self.requestAnimationFrame !== 'function') {
		self.requestAnimationFrame = (cb) => setTimeout(() => cb(performance.now()), 16);
		self.cancelAnimationFrame = (id) => clearTimeout(id);
	}
	globalThis.document = {
		baseURI: sdkBase,
		currentScript: null,
		hidden: false,
		visibilityState: 'visible',
		createElement(tag) {
			if (String(tag).toLowerCase() === 'script') {
				const script = { src: '', onload: null, onerror: null };
				Object.defineProperty(script, 'src', {
					set(value) {
						fetch(value).then((response) => {
							if (!response.ok) throw new Error(`cannot load ${value}: HTTP ${response.status}`);
							return response.text();
						}).then((code) => {
							// eos.js is a UMD script that assigns a global factory.
							(0, eval)(code);
							script.onload?.();
						}).catch((error) => script.onerror?.(error));
					},
					get() { return ''; },
				});
				return script;
			}
			return makeElement(tag);
		},
		head: makeElement('head'), body: makeElement('body'),
		addEventListener() {}, removeEventListener() {},
		getElementById: () => null,
		querySelector: () => null, querySelectorAll: () => [],
	};
	attachKeyboardAwareShimTarget(globalThis.document);
}

function decorateGuestCanvas(offscreen, onFirstFrame) {
	offscreen.tagName = 'CANVAS';
	offscreen.style = offscreen.style || {};
	offscreen.parentNode = null;
	Object.defineProperty(offscreen, 'clientWidth', { configurable: true, get() { return this.width; } });
	Object.defineProperty(offscreen, 'clientHeight', { configurable: true, get() { return this.height; } });
	offscreen.getBoundingClientRect = () => ({
		left: 0, top: 0, width: offscreen.width, height: offscreen.height,
		right: offscreen.width, bottom: offscreen.height,
	});
	attachKeyboardAwareShimTarget(offscreen);
	offscreen.focus = () => {};
	offscreen.setAttribute = () => {};
	offscreen.querySelector = () => null;
	offscreen.toDataURL = () => '';

	// QemuWasmModule._startFramebufferLoop() blits guest pixels with putImageData.
	// Treat a real putImageData as "frame delivered and painted": this is the
	// actual handoff to canvas, independent of pixel brightness (a valid guest
	// frame may be fully black). The stub is only a UI overlay until this point.
	const originalGetContext = offscreen.getContext.bind(offscreen);
	offscreen.getContext = (kind, ...rest) => {
		const context = originalGetContext(kind, ...rest);
		if (context && String(kind) === '2d' && !wrappedContexts.has(context)) {
			wrappedContexts.add(context);
			const originalPut = context.putImageData.bind(context);
			context.putImageData = (img, ...args) => {
				originalPut(img, ...args);
				const width = Number(img?.width) || 0;
				const height = Number(img?.height) || 0;
				const bytes = Number(img?.data?.length) || 0;
				// Ignore invalid/empty frames; never remove the stub on VM boot alone.
				if (width <= 0 || height <= 0 || bytes <= 0) return;
				const now = Date.now();
				const firstFrameAt = frameStats.firstFrameAt ?? now;
				frameStats = {
					puts: frameStats.puts + 1,
					width,
					height,
					firstFrameAt,
					lastFrameAt: now,
					lastFrameBytes: bytes,
				};
				if (stubActive) {
					onFirstFrame({ reason: 'guest-frame-painted', width, height, bytes, at: firstFrameAt });
				}
			};
		}
		return context;
	};
	return offscreen;
}

async function bootGuest({ engineConfig, sdkBase }) {
	ensureWorkerDomShim(sdkBase);
	installWorkerKeyboardBridge();
	attachKeyboardAwareShimTarget(globalThis.document);
	clearKeyboardListeners();
	const machine = new URL('./machine/', sdkBase).href;
	const { eos } = await import(new URL('eos-host.js', machine).href);
	const guest = await eos.load({
		configText: JSON.stringify(engineConfig),
		engine: new URL('eos.wasm', machine).href,
		glue: new URL('eos.js', machine).href,
		qemu: {
			wasm: new URL('qemu.wasm', machine).href,
			js: new URL('qemu.js', machine).href,
			worker: new URL('qemu.worker.js', machine).href,
			module: new URL('qemu-wasm-module.js', machine).href,
		},
	});
	vm = guest;
	guest.on('serial', (event) => {
		postEvent('serial', String(event.message ?? ''), event.code);
	});
	for (const name of ['ready', 'warning', 'error', 'state', 'boot', 'display', 'input', 'backend']) {
		guest.on(name, (event) => {
			// The C3 config parser warns on SDK-owned keys that are not part of
			// its system schema; those are expected in vnext's engine config.
			if (name === 'warning' && String(event.message).includes('unknown configuration key')) return;
			postEvent(name, event.message ?? '', event.code);
		});
	}
	// Without a transferred canvas (Q8 headless), keep an internal OffscreenCanvas
	// so SDL/PTY still boot and serial events keep flowing.
	const surface = canvas || (typeof OffscreenCanvas === 'function'
		? new OffscreenCanvas(engineConfig.display?.width || 1024, engineConfig.display?.height || 768)
		: null);
	if (!surface) return;
	const target = decorateGuestCanvas(surface, canvas ? (meta) => {
		const detail = meta && typeof meta === 'object' ? ` ${JSON.stringify(meta)}` : '';
		markGuestDisplayReady(`guest-frame-painted${detail}`);
	} : () => {});
	await guest.mount('display', target);
	await guest.run();
	postEvent('boot', 'qemu-wasm guest execution started');
}

installWorkerKeyboardBridge();

self.onmessage = async (ev) => {
	const data = ev.data || {};
	if (data.type !== 'rpc') return;
	const { id, method, params } = data;
	const ok = (result) => self.postMessage({ type: 'rpc-result', id, ok: true, result });
	const fail = (error) => self.postMessage({
		type: 'rpc-result', id, ok: false,
		error: { message: error?.message || String(error), code: error?.code || 'FORGE_WORKER_ERROR' },
	});
	try {
		switch (method) {
			case 'start': {
				booted = true;
				running = true;
				// Main thread (isKeyboardInputEnabled) is the single source of truth.
				keyboardEnabled = params?.keyboardEnabled === true;
				clearKeyboardListeners();
				postEvent('boot', 'vnext worker started');
				const canvasAttached = attachCanvas(params?.canvas);
				postEvent('display', canvasAttached ? 'offscreen-canvas-rendered' : 'no display found');
				postEvent('state', 'running');
				// Boot asynchronously so start() stays non-blocking; the stub remains
				// visible until the guest publishes its first real frame.
				if (params?.engineConfig && canvasAttached) {
					const sdkBase = params.sdkBase || new URL('./', self.location.href).href;
					bootPromise = bootGuest({ engineConfig: params.engineConfig, sdkBase }).catch((error) => {
						postEvent('error', `guest boot failed: ${error?.message || error}`);
					});
				} else if (params?.engineConfig) {
					bootPromise = bootGuest({ engineConfig: params.engineConfig, sdkBase: params.sdkBase || new URL('./', self.location.href).href }).catch((error) => {
						postEvent('error', `guest boot failed: ${error?.message || error}`);
					});
				}
				return ok({ started: true, stub: stubActive, canvasAttached, hasDisplay: !!params?.hasDisplay });
			}
			case 'display.guest-ready': {
				// Backend hook and test hook: guest initialized the framebuffer.
				markGuestDisplayReady();
				return ok({ stubActive: false });
			}
			case 'display.stats': return ok({ stubActive, frame: frameStats, canvas: canvas ? { width: canvas.width, height: canvas.height } : null });
			case 'pause': running = false; clearPs2PollWake(); try { await vm?.pause(); } catch (_) {} postEvent('state', 'paused'); return ok({ paused: true });
			case 'resume': running = true; refreshPs2PollWake(); try { await vm?.resume(); } catch (_) {} postEvent('state', 'running'); return ok({ resumed: true });
			case 'stop': {
				running = false;
				keyboardEnabled = false;
				clearKeyboardListeners();
				clearPs2PollWake();
				try { await vm?.stop(); } catch (_) {}
				vm = null; bootPromise = null;
				releaseCanvas();
				postEvent('state', 'stopped');
				return ok({ stopped: true });
			}
			case 'destroy': {
				running = false; booted = false;
				keyboardEnabled = false;
				clearKeyboardListeners();
				clearPs2PollWake();
				try { await vm?.destroy(); } catch (_) {}
				vm = null; bootPromise = null;
				releaseCanvas();
				postEvent('state', 'stopped');
				return ok({ destroyed: true });
			}
			case 'input.key': {
				// Keyboard path: dispatch only to the intercepted Emscripten/SDL2
				// listener. Never route keys through COM1/PTY helpers.
				if (!keyboardEnabled) return ok({ accepted: false, delivered: 0, reason: 'keyboard-disabled' });
				const key = params && typeof params === 'object' ? params : {};
				if ((key.type !== 'keydown' && key.type !== 'keyup')
					|| typeof key.keyCode !== 'number' || !Number.isInteger(key.keyCode)
					|| !KEYBOARD_ALLOWED_KEYCODES.has(key.keyCode)) {
					return ok({ accepted: false, delivered: 0, reason: 'invalid-key' });
				}
				if (key.location !== undefined && !(Number.isInteger(key.location) && key.location >= 0 && key.location <= 3)) {
					return ok({ accepted: false, delivered: 0, reason: 'invalid-key' });
				}
				if (!running || !keyboardListeners.some((entry) => entry.type === key.type)) {
					return ok({ accepted: false, delivered: 0, reason: 'no-key-handlers' });
				}
				const delivered = dispatchKeyboardEvent(buildSyntheticEvent(key));
				if (delivered > 0) refreshPs2PollWake();
				return ok({ accepted: true, delivered, ...(delivered === 0 ? { reason: 'listener-error' } : {}) });
			}
			case 'serial.send': {
				const raw = params?.text ?? '';
				const binary = raw instanceof ArrayBuffer || ArrayBuffer.isView(raw);
				const text = binary ? raw : String(raw);
				if (vm) {
					try { vm.sendText(text); }
					catch (error) { postEvent('warning', `serial.send failed: ${error.message}`); }
				}
				return ok({ accepted: true, bytes: binary ? raw.byteLength : text.length, delivered: !!vm });
			}
			case 'event.burst': {
				// Q7 non-blocking test helper: flood the event channel without
				// waiting synchronously on the main thread.
				const count = Math.min(Math.max(Number(params?.count) || 0, 0), 10000);
				for (let i = 0; i < count; i++) postEvent('serial', `burst:${i}\n`);
				return ok({ sent: count });
			}
			default:
				return fail(new Error(`Unknown worker RPC method: ${method}`));
		}
	} catch (e) {
		return fail(e);
	}
};
