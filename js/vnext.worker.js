// vnext.worker.js - worker-side RPC for EOS Forge vNext.
// Boots the real QEMU/WASM guest inside this Web Worker and renders guest
// frames into a transferred OffscreenCanvas (Q5/Q8). The neutral stub stays on
// the canvas until the guest publishes its first visible framebuffer frame.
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
let frameStats = { puts: 0, lit: 0, width: 0, height: 0, sample: null };
const wrappedContexts = new WeakSet();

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
	ctx.fillText('EOS Forge vNext - awaiting guest display (stub)', 24, 40);
}

function markGuestDisplayReady() {
	if (!stubActive) return;
	stubActive = false;
	stopStubTimer();
	postEvent('display', 'guest-display-ready');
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
	offscreen.addEventListener = () => {};
	offscreen.removeEventListener = () => {};
	offscreen.focus = () => {};
	offscreen.setAttribute = () => {};
	offscreen.querySelector = () => null;
	offscreen.toDataURL = () => '';

	// QemuWasmModule._startFramebufferLoop() blits guest pixels with putImageData.
	// Watch that blit so the neutral stub can step aside on the first real frame.
	const originalGetContext = offscreen.getContext.bind(offscreen);
	offscreen.getContext = (kind, ...rest) => {
		const context = originalGetContext(kind, ...rest);
		if (context && String(kind) === '2d' && !wrappedContexts.has(context)) {
			wrappedContexts.add(context);
			const originalPut = context.putImageData.bind(context);
			context.putImageData = (img, ...args) => {
				originalPut(img, ...args);
				const data = img?.data;
				if (data) {
					let lit = 0;
					let sample = null;
					for (let i = 0; i < data.length; i += 4 * 32) {
						if (data[i] > 20 || data[i + 1] > 20 || data[i + 2] > 20) {
							lit++;
							if (!sample) sample = [data[i], data[i + 1], data[i + 2]];
						}
					}
					frameStats = { puts: frameStats.puts + 1, lit, width: img.width, height: img.height, sample };
					if (stubActive && lit > 0) onFirstFrame();
				}
			};
		}
		return context;
	};
	return offscreen;
}

async function bootGuest({ engineConfig, sdkBase }) {
	ensureWorkerDomShim(sdkBase);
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
	let serialTail = '';
	let kicked = false;
	guest.on('serial', (event) => {
		const text = String(event.message ?? '');
		postEvent('serial', text, event.code);
		// A canvas-backed EFI Shell can reach its prompt before presenting a Bochs
		// VBE surface. One empty command makes it write to GOP and publish a frame.
		serialTail = (serialTail + text).slice(-512);
		if (!kicked && serialTail.includes('Shell>')) {
			kicked = true;
			setTimeout(() => { try { guest.sendText('\r'); } catch (_) { /* guest gone */ } }, 0);
		}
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
	const target = decorateGuestCanvas(surface, canvas ? markGuestDisplayReady : () => {});
	await guest.mount('display', target);
	await guest.run();
	postEvent('boot', 'qemu-wasm guest execution started');
}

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
			case 'pause': running = false; try { await vm?.pause(); } catch (_) {} postEvent('state', 'paused'); return ok({ paused: true });
			case 'resume': running = true; try { await vm?.resume(); } catch (_) {} postEvent('state', 'running'); return ok({ resumed: true });
			case 'stop': {
				running = false;
				try { await vm?.stop(); } catch (_) {}
				vm = null; bootPromise = null;
				releaseCanvas();
				postEvent('state', 'stopped');
				return ok({ stopped: true });
			}
			case 'destroy': {
				running = false; booted = false;
				try { await vm?.destroy(); } catch (_) {}
				vm = null; bootPromise = null;
				releaseCanvas();
				postEvent('state', 'stopped');
				return ok({ destroyed: true });
			}
			case 'serial.send': {
				const text = String(params?.text ?? '');
				if (vm) {
					try { vm.sendText(text); }
					catch (error) { postEvent('warning', `serial.send failed: ${error.message}`); }
				}
				return ok({ accepted: true, bytes: text.length, delivered: !!vm });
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
