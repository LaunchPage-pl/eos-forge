// QEMU WASM module wrapper for EOS Forge.
// Thin adapter around the Emscripten build of https://github.com/ktock/qemu-wasm
// Artifacts (.wasm, .js, worker.js) are produced by scripts/fetch-qemu-assets.sh
// and placed in vendor/qemu_wasm/ (not committed).
//
// Guest assets are fetched by the host and written into the Emscripten
// filesystem before QEMU's main() runs, so no file_packager/data bundle is
// needed.
//
// Two display modes share the serial bridge:
//   - With a mounted <canvas> the SDL build uses `-display sdl -vga std` and
//     Emscripten renders real guest pixels into Module.canvas.
//   - Without one, `-nographic` routes the serial console through the
//     Emscripten TTY, which the upstream build connects to xterm-pty via
//     Module.pty. We supply a minimal PTY shim that forwards writes as serial
//     events; no xterm needed.

const PACK_DIR = '/pack';
const DEFAULT_ASSET_TIMEOUT_MS = 30_000;
// Bounded downloads: a hostile system JSON must not be able to make the
// browser cache an unbounded guest image.
const ASSET_LIMITS = Object.freeze({
	firmware: 16 * 1024 * 1024,
	kernel: 64 * 1024 * 1024,
	media: 512 * 1024 * 1024,
});

// US QWERTY characters for PC/XT set 1 make codes: [unshifted, shifted].
// Used only by keyboard_send_scancodes(); text input bypasses this table.
const XT_SET1_KEYS = Object.freeze({
	0x01: ['\x1b', '\x1b'], 0x02: ['1', '!'], 0x03: ['2', '@'], 0x04: ['3', '#'],
	0x05: ['4', '$'], 0x06: ['5', '%'], 0x07: ['6', '^'], 0x08: ['7', '&'],
	0x09: ['8', '*'], 0x0a: ['9', '('], 0x0b: ['0', ')'], 0x0c: ['-', '_'],
	0x0d: ['=', '+'], 0x0e: ['\b', '\b'], 0x0f: ['\t', '\t'], 0x10: ['q', 'Q'],
	0x11: ['w', 'W'], 0x12: ['e', 'E'], 0x13: ['r', 'R'], 0x14: ['t', 'T'],
	0x15: ['y', 'Y'], 0x16: ['u', 'U'], 0x17: ['i', 'I'], 0x18: ['o', 'O'],
	0x19: ['p', 'P'], 0x1a: ['[', '{'], 0x1b: [']', '}'], 0x1c: ['\r', '\r'],
	0x1e: ['a', 'A'], 0x1f: ['s', 'S'], 0x20: ['d', 'D'], 0x21: ['f', 'F'],
	0x22: ['g', 'G'], 0x23: ['h', 'H'], 0x24: ['j', 'J'], 0x25: ['k', 'K'],
	0x26: ['l', 'L'], 0x27: [';', ':'], 0x28: ["'", '"'], 0x29: ['`', '~'],
	0x2b: ['\\', '|'], 0x2c: ['z', 'Z'], 0x2d: ['x', 'X'], 0x2e: ['c', 'C'],
	0x2f: ['v', 'V'], 0x30: ['b', 'B'], 0x31: ['n', 'N'], 0x32: ['m', 'M'],
	0x33: [',', '<'], 0x34: ['.', '>'], 0x35: ['/', '?'], 0x39: [' ', ' '],
});

function joinPath(dir, name) {
	return `${dir.replace(/\/$/, '')}/${name.replace(/^\//, '')}`;
}

export default class QemuMachine {
	constructor(options = {}) {
		this.options = options;
		this.module = null;
		this.ready = false;
		this._listeners = new Map();
		this._running = false;
		this._pty = null;
		this._readableHandlers = null;
		this._signalHandlers = null;
		this._initPromise = null;
		// Forge Inspector additive state. None of this calls into WASM from the
		// render loop or QEMU's pthread; native memory is read only on demand
		// from the browser main thread.
		this._inspectorListeners = new Set();
		this._emscriptenHookRegistrations = [];
		this._nativeDescriptor = null;
		this._nativeHookFlag = false;
		this._ptyInput = { count: 0, lastAt: 0 };
		// The EFI Shell prints its first prompt before a Bochs VBE surface has
		// ever been presented. Without a guest draw there is no dpy_gfx_update
		// and FORG's frame descriptor stays empty, so the canvas is black.
		// One harmless Enter makes the shell repaint and publish a real frame.
		this._displayKick = { sent: false, tail: '' };
	}

	add_listener(name, fn) {
		if (!this._listeners.has(name)) this._listeners.set(name, new Set());
		this._listeners.get(name).add(fn);
	}

	remove_listener(name, fn) {
		this._listeners.get(name)?.delete(fn);
	}

	_emit(name, detail) {
		for (const fn of this._listeners.get(name) || []) {
			try { fn(detail); } catch (e) { console.error('[qemu-wasm-module] listener error', name, e); }
		}
	}

	add_inspector_event_listener(fn) {
		if (typeof fn !== 'function') return () => {};
		this._inspectorListeners.add(fn);
		return () => this._inspectorListeners.delete(fn);
	}

	_emitInspector(payload) {
		for (const fn of [...this._inspectorListeners]) {
			try { fn(payload); } catch (_) { /* Inspector listeners are isolated */ }
		}
	}

	_handleInspectorHookReady(registration) {
		try {
			const target = registration && registration.target;
			let targetKind = 'other';
			if (typeof window !== 'undefined' && target === window) targetKind = 'window';
			else if (typeof document !== 'undefined' && target === document) targetKind = 'document';
			else if (target && String(target.tagName || '').toLowerCase() === 'canvas') targetKind = 'canvas';
			const entry = {
				eventType: registration && typeof registration.eventType === 'string' ? registration.eventType : 'unknown',
				target: targetKind,
				useCapture: Boolean(registration && registration.useCapture),
			};
			const duplicate = this._emscriptenHookRegistrations.some((item) =>
				item.eventType === entry.eventType && item.target === entry.target && item.useCapture === entry.useCapture);
			if (!duplicate) {
				this._emscriptenHookRegistrations.push(entry);
				while (this._emscriptenHookRegistrations.length > 8) this._emscriptenHookRegistrations.shift();
			}
			this._emitInspector({ kind: 'emscripten-hook-ready', registration: entry });
		} catch (_) { /* never break Emscripten's SDL2 registration */ }
	}

	_handleInspectorKey(domEvent, eventType, target) {
		try {
			const canvas = this._canvasFromScreen();
			const type = typeof eventType === 'string' ? eventType : (domEvent && domEvent.type) || 'keydown';
			let listenerTarget = 'other';
			if (target === canvas) listenerTarget = 'canvas';
			else if (typeof window !== 'undefined' && target === window) listenerTarget = 'window';
			else if (typeof document !== 'undefined' && target === document) listenerTarget = 'document';
			const sourceTs = (typeof performance !== 'undefined' && typeof performance.now === 'function')
				? performance.now() : Date.now();
			this._emitInspector({
				kind: 'emscripten-key',
				domEvent,
				eventType: type,
				listenerTarget,
				targetIsMountedCanvas: Boolean(target && canvas && target === canvas),
				isTrusted: Boolean(domEvent && domEvent.isTrusted),
				keyCode: Number(domEvent && domEvent.keyCode) || 0,
				which: Number(domEvent && domEvent.which) || 0,
				repeat: Boolean(domEvent && domEvent.repeat),
				callbackResult: 'invoked',
				sourceTs,
				sourceClock: 'performance.now',
			});
		} catch (_) { /* observation must never affect key delivery */ }
	}

	inspectorEmscripten() {
		if (this.ready && !this._nativeDescriptor) {
			try { this.inspectorNative(); } catch (_) { /* optional */ }
		}
		return {
			// Hook presence is reported only from the callback registration we
			// actually observed on the main thread, never guessed from a build flag.
			hookPresent: this._emscriptenHookRegistrations.length > 0,
			registrations: this._emscriptenHookRegistrations.map((item) => ({ ...item })),
			wrapper: true,
		};
	}

	// Read-only bridge to the native QEMU_WASM_INSPECTOR SPSC ring. The exported
	// header pointer is resolved once on the main thread after the module loads;
	// records are copied into JS only when Core polls. If the artifact has no
	// valid ABI v1 header the descriptor is explicitly unavailable.
	inspectorNative() {
		if (!this.ready || !this.module) {
			return {
				available: false, reason: 'MODULE_NOT_READY', info: null,
				read: () => null, setEnabled: () => {},
			};
		}
		if (this._nativeDescriptor) return this._nativeDescriptor;
		const M = this.module;
		const unavailable = (reason, info = null) => {
			const descriptor = { available: false, reason, info, read: () => null, setEnabled: () => {} };
			this._nativeDescriptor = descriptor;
			return descriptor;
		};
		if (typeof M._forgen_inspector_info !== 'function') return unavailable('EXPORT_MISSING');
		let headerPtr = 0;
		try { headerPtr = Number(M._forgen_inspector_info()) >>> 0; }
		catch (error) { return unavailable('EXPORT_THREW', { error: String(error?.message || error).slice(0, 120) }); }
		const u32 = M.HEAPU32;
		const u8 = M.HEAPU8;
		if (!headerPtr || !u32 || !u8 || headerPtr + 64 > u8.length || (headerPtr & 3) !== 0) {
			return unavailable('BAD_HEADER_POINTER');
		}
		const h = headerPtr >>> 2;
		const magic = u32[h] >>> 0;
		const abiVersion = u32[h + 1] >>> 0;
		const headerSize = u32[h + 2] >>> 0;
		const flags = u32[h + 3] >>> 0;
		const capacity = u32[h + 4] >>> 0;
		const recordSize = u32[h + 5] >>> 0;
		const recordsPtr = u32[h + 6] >>> 0;
		const info = { magic, abiVersion, headerSize, flags, capacity, recordSize, recordsPtr, headerPtr };
		if (magic !== 0x504E4946) return unavailable('MAGIC_MISMATCH', info);
		if (abiVersion !== 1) return unavailable('ABI_VERSION_MISMATCH', info);
		if (headerSize < 64 || recordSize !== 64) return unavailable('HEADER_SHAPE_MISMATCH', info);
		if (!capacity || capacity > (1 << 20) || (capacity & (capacity - 1)) !== 0) return unavailable('BAD_CAPACITY', info);
		if (!recordsPtr || (recordsPtr & 3) !== 0) return unavailable('BAD_RECORDS_POINTER', info);
		// Static ring storage must fit the module's current linear memory.
		if (recordsPtr + capacity * recordSize > u8.length) return unavailable('RING_OUT_OF_BOUNDS', info);
		this._nativeHookFlag = Boolean(flags & 2);
		const useAtomics = (buffer) => typeof SharedArrayBuffer !== 'undefined' && buffer instanceof SharedArrayBuffer && typeof Atomics !== 'undefined';
		const loadWord = (arr, index) => {
			if (useAtomics(arr.buffer)) return Atomics.load(arr, index) >>> 0;
			return arr[index] >>> 0;
		};
		const storeWord = (arr, index, value) => {
			value = value >>> 0;
			if (useAtomics(arr.buffer)) Atomics.store(arr, index, value);
			else arr[index] = value;
		};
		const machine = this;
		const descriptor = {
			available: true,
			reason: null,
			info: {
				...info,
				enabled: Boolean(loadWord(u32, h + 10)),
			},
			setEnabled(enabled) {
				if (machine.module !== M) return;
				const live = M.HEAPU32;
				if (!live || headerPtr + 44 > M.HEAPU8.length) return;
				storeWord(live, h + 10, enabled ? 1 : 0);
			},
			read() {
				if (machine.module !== M) return { records: [], dropped: 0 };
				const live = M.HEAPU32;
				if (!live || headerPtr + 64 > M.HEAPU8.length) return { records: [], dropped: 0 };
				let head = loadWord(live, h + 7);
				let tail = loadWord(live, h + 8);
				let dropped = loadWord(live, h + 9);
				let available = (head - tail) >>> 0;
				if (available > capacity) {
					// Corrupt/rewound producer cursor: never parse garbage; expose the
					// skipped records as dropped and resynchronise to the newest cap.
					const extra = available - capacity;
					dropped = (dropped + extra) >>> 0;
					tail = (head - capacity) >>> 0;
					storeWord(live, h + 8, tail);
					available = capacity;
				}
				const records = [];
				const mask = capacity - 1;
				for (let i = 0; i < available; i++) {
					const slot = (tail + i) & mask;
					const word = (recordsPtr + slot * recordSize) >>> 2;
					if (word + 16 > live.length) break;
					const type = loadWord(live, word);
					const a = loadWord(live, word + 1);
					const b = loadWord(live, word + 2);
					const c = loadWord(live, word + 3);
					const d = loadWord(live, word + 4);
					const timeLo = loadWord(live, word + 8);
					const timeHi = loadWord(live, word + 9);
					records.push({ type, a, b, c, d, timeMs: timeLo + timeHi * 4294967296 });
				}
				if (available > 0) storeWord(live, h + 8, (tail + available) >>> 0);
				return { records, dropped };
			},
		};
		this._nativeDescriptor = descriptor;
		return descriptor;
	}



	// `options` may be a boolean for the legacy `optional` argument.
	async _fetch(url, path, files, options = {}) {
		const settings = typeof options === 'boolean' ? { optional: options } : options;
		const optional = Boolean(settings.optional);
		const maxBytes = settings.maxBytes || ASSET_LIMITS.media;
		const timeoutMs = settings.timeoutMs || DEFAULT_ASSET_TIMEOUT_MS;
		const controller = new AbortController();
		const timer = setTimeout(() => controller.abort(new Error('download timeout')), timeoutMs);
		let response;
		try {
			response = await fetch(url, { signal: controller.signal, mode: 'cors', credentials: 'omit' });
			if (!response.ok) throw new Error(`HTTP ${response.status}`);
			const declared = Number(response.headers?.get?.('content-length'));
			if (Number.isFinite(declared) && declared > maxBytes) {
				throw new Error(`asset is too large (${declared} > ${maxBytes} bytes)`);
			}
			let bytes;
			if (response.body && typeof response.body.getReader === 'function') {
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
						throw new Error(`asset exceeds the ${maxBytes} byte limit`);
					}
					chunks.push(chunk);
				}
				bytes = new Uint8Array(total);
				let offset = 0;
				for (const chunk of chunks) {
					bytes.set(chunk, offset);
					offset += chunk.length;
				}
			} else {
				bytes = new Uint8Array(await response.arrayBuffer());
				if (bytes.length > maxBytes) throw new Error(`asset exceeds the ${maxBytes} byte limit`);
			}
			files.push({ path, bytes });
		} catch (error) {
			if (optional) return;
			const detail = { file_name: url, error };
			this._emit('download-error', detail);
			throw new Error(`cannot fetch ${url}: ${error.message}`, { cause: error });
		} finally {
			clearTimeout(timer);
		}
	}

	// Minimal stand-in for xterm-pty's slave side. QEMU writes guest console
	// output to fd 1 -> PTY.write(); we turn those bytes into EOS serial events.
	// For input, QEMU's TTY reads fd 0 -> PTY.read(length) and waits for
	// PTY.onReadable() when the queue is empty. keyboard_send_text() and
	// keyboard_send_scancodes() fill that queue, so host input reaches the
	// guest through the same stdin path QEMU already uses for -serial stdio.
	// The readable getter stays false while the queue is empty, so poll() does
	// not spin. onSignal lets the worker wake an idle QEMU poll without
	// enqueueing any byte on COM1: the Emscripten PTY shim aborts poll with a
	// signal (vendor returns +/-27; this build has no ERRNO_CODES table, so the
	// numeric value is treated as a wake signal, not relied on as EINTR), so
	// QEMU's main loop runs timers/SDL refresh and the guest console drains the
	// already-delivered PS/2 scancodes. Complexity: O(1) per
	// enqueue, O(k) per read of k bytes, O(h) per signal.
	_makePty() {
		const termios = {
			iflag: 0,
			oflag: 0,
			cflag: 0,
			lflag: 0,
			cc: new Array(32).fill(0),
		};
		const input = [];
		const readableHandlers = new Set();
		const signalHandlers = new Set();
		const pty = {
			get readable() { return input.length > 0; },
			writable: true,
			read: (length) => {
				const limit = length === undefined ? input.length : Math.min(input.length, Math.floor(length));
				if (!(limit > 0)) return new Uint8Array(0);
				return Uint8Array.from(input.splice(0, limit));
			},
			write: (bytes) => {
				for (const byte of bytes) this._emit('serial0-output-byte', byte & 0xff);
				this._watchForIdlePrompt(bytes);
			},
			ioctl: (name, data) => {
				if (name === 'TCGETS') return { ...termios, cc: termios.cc.slice() };
				if (name === 'TCSETS') {
					if (data) Object.assign(termios, data);
					return 0;
				}
				if (name === 'TIOCGWINSZ') return [24, 80, 0, 0];
				return 0;
			},
			onReadable: (handler) => {
				readableHandlers.add(handler);
				return { dispose: () => readableHandlers.delete(handler) };
			},
			onSignal: (handler) => {
				// Vendor glue installs a permanent forwarder `signalName => _raise(...)`
				// (qemu-system-x86_64.js:288-291, arity 1). The PTY poll waiters are
				// transient argument-less closures `() => resolve(1)` (vendor:5577).
				// Only those waiters may be woken by _wakePtyWait(); invoking the
				// forwarder without a signal name would call raise(0). Keep the
				// permanent registration as a no-op so the vendor contract is intact.
				if (typeof handler !== 'function' || handler.length > 0) return { dispose() {} };
				signalHandlers.add(handler);
				return { dispose: () => signalHandlers.delete(handler) };
			},
		};
		this._pty = pty;
		this._input = input;
		this._readableHandlers = readableHandlers;
		this._signalHandlers = signalHandlers;
		return pty;
	}

	// Signal any pending PTY wait only to real waiters (onSignal handlers that
	// take no signal argument). This is an edge-triggered, byte-free wake: it
	// returns the number of waiters notified so the caller can retry if QEMU had
	// not registered its handler yet. Never touches the serial input queue.
	// Complexity: O(h) waiters.
	_wakePtyWait() {
		const handlers = this._signalHandlers;
		if (!handlers || handlers.size === 0) return 0;
		let woken = 0;
		for (const handler of [...handlers]) {
			try {
				handler();
				woken++;
			} catch (_e) { /* keep other waiters alive */ }
		}
		return woken;
	}

	// Queue raw serial bytes for the guest and wake QEMU's pending stdin read.
	// Complexity: O(n) for n queued bytes (array growth), plus O(h) handlers.
	_enqueueSerialInput(bytes) {
		if (!this._pty) this._makePty();
		if (!bytes.length) return 0;
		for (const byte of bytes) this._input.push(byte & 0xff);
		this._ptyInput.count += bytes.length;
		this._ptyInput.lastAt = Date.now();
		for (const handler of [...this._readableHandlers]) {
			try { handler(); } catch (e) { console.error('[qemu-wasm-module] readable handler error', e); }
		}
		return bytes.length;
	}

	// A canvas-backed EFI Shell can reach its prompt without ever presenting a
	// frame: QEMU's VGA surface is still the blank 640x480 default and the FORG
	// descriptor has no magic, so the render loop never paints. One empty
	// command makes the shell write to GOP and publish a real 1024x768 frame.
	// Deferred to a macrotask so we never re-enter the PTY from QEMU's write.
	_watchForIdlePrompt(bytes) {
		const kick = this._displayKick;
		if (kick.sent || this._ptyInput.count > 0 || !this._canvasFromScreen()) return;
		let tail = kick.tail;
		for (const byte of bytes) tail += String.fromCharCode(byte & 0xff);
		kick.tail = tail.length > 512 ? tail.slice(-512) : tail;
		if (!kick.tail.includes('Shell>')) return;
		kick.sent = true;
		setTimeout(() => {
			if (this.ready && this.module) this.keyboard_send_text('\r');
		}, 0);
	}

	// Serial/PTY input is explicitly NOT keyboard evidence. Inspector exposes
	// only an aggregate counter so it can label and exclude this route.
	getInspectorPtyInput() {
		return { count: this._ptyInput.count, lastAt: this._ptyInput.lastAt };
	}

	// Emscripten's SDL2 port renders into Module.canvas. The C3 host wraps a
	// mounted <canvas> in a container and passes it here as `screen.container`.
	_canvasFromScreen() {
		const container = this.options.screen?.container;
		if (!container || typeof container !== 'object') return null;
		if (String(container.tagName).toLowerCase() === 'canvas') return container;
		if (typeof container.querySelector === 'function') return container.querySelector('canvas');
		return null;
	}

	// Resolve every guest asset into the virtual /pack directory and build
	// the QEMU argv that references those virtual paths.
	async _prepareAssets() {
		const o = this.options;
		const files = [];
		const args = [];
		const canvas = this._canvasFromScreen();
		const useSdl = Boolean(canvas) && o.display_backend === 'sdl';

		const memMb = Math.max(16, Math.floor((o.memory_size || (128 * 1024 * 1024)) / (1024 * 1024)));
		args.push('-m', `${memMb}M`);
		args.push('-accel', 'tcg,tb-size=500');
		args.push('-nic', 'none');
		if (useSdl) {
			// Real VGA framebuffer: QEMU's SDL2 UI draws into Module.canvas and
			// forwards keyboard/mouse events from that canvas to the guest.
			args.push('-display', 'sdl');
			args.push('-vga', 'std');
			args.push('-serial', 'stdio');
			args.push('-monitor', 'none');
		} else {
			// Headless mode: -nographic already redirects the serial console to
			// stdio. Passing -serial stdio as well duplicates the chardev.
			args.push('-nographic');
		}

		if (o.uefi_rom?.url) {
			// ROM-style UEFI firmware (e.g. Das U-Boot qemu-x86_64 bare mode).
			// Loaded via -bios like SeaBIOS, but without SeaBIOS pc-bios ROMs.
			await this._fetch(o.uefi_rom.url, joinPath(PACK_DIR, 'uefi-rom.bin'), files, {
				maxBytes: ASSET_LIMITS.firmware,
			});
			args.push('-bios', joinPath(PACK_DIR, 'uefi-rom.bin'));
		} else if (o.ovmf_code?.url) {
			await this._fetch(o.ovmf_code.url, joinPath(PACK_DIR, 'OVMF_CODE.fd'), files, {
				maxBytes: ASSET_LIMITS.firmware,
			});
			if (o.ovmf_vars?.url) {
				await this._fetch(o.ovmf_vars.url, joinPath(PACK_DIR, 'OVMF_VARS.fd'), files, {
					maxBytes: ASSET_LIMITS.firmware,
				});
				// OVMF must be loaded as pflash drives. Using -bios with an OVMF
				// image fails on this QEMU build ("could not load PC BIOS").
				args.push('-drive', `if=pflash,format=raw,readonly=on,file=${joinPath(PACK_DIR, 'OVMF_CODE.fd')}`);
				args.push('-drive', `if=pflash,format=raw,file=${joinPath(PACK_DIR, 'OVMF_VARS.fd')}`);
			} else {
				// Fallback: load as readonly pflash without a writable vars store.
				// Some OVMF builds can boot this way into the EFI Shell.
				args.push('-drive', `if=pflash,format=raw,readonly=on,file=${joinPath(PACK_DIR, 'OVMF_CODE.fd')}`);
			}
		}
		if (o.bios?.url) {
			await this._fetch(o.bios.url, joinPath(PACK_DIR, 'bios-256k.bin'), files, {
				maxBytes: ASSET_LIMITS.firmware,
			});
		}
		if (o.vga_bios?.url) {
			await this._fetch(o.vga_bios.url, joinPath(PACK_DIR, 'vgabios-stdvga.bin'), files, {
				maxBytes: ASSET_LIMITS.firmware,
			});
		}
		const romBase = o.bios?.url || o.vga_bios?.url;
		if (romBase) {
			const biosDir = romBase.replace(/[^/]+$/, '');
			for (const rom of ['kvmvapic.bin', 'linuxboot_dma.bin', 'efi-e1000.rom']) {
				await this._fetch(`${biosDir}${rom}`, joinPath(PACK_DIR, rom), files, {
					optional: true, maxBytes: ASSET_LIMITS.firmware,
				});
			}
			args.push('-L', `${PACK_DIR}/`);
		}

		const bootLetters = { auto: null, floppy: 'a', cdrom: 'd', hdd: 'c' };
		const bootLetter = bootLetters[o.boot_order] || null;
		if (bootLetter) args.push('-boot', `order=${bootLetter}`);

		if (o.kernel?.url) {
			await this._fetch(o.kernel.url, joinPath(PACK_DIR, 'bzImage'), files, {
				maxBytes: ASSET_LIMITS.kernel,
			});
			args.push('-kernel', joinPath(PACK_DIR, 'bzImage'));
		}
		if (o.initrd?.url) {
			await this._fetch(o.initrd.url, joinPath(PACK_DIR, 'initrd'), files, {
				maxBytes: ASSET_LIMITS.initrd,
			});
			args.push('-initrd', joinPath(PACK_DIR, 'initrd'));
		}
		if (o.cmdline) args.push('-append', String(o.cmdline));

		for (const media of o.media || []) {
			if (media.type === 'bzimage' || media.type === 'initrd') continue;
			const limits = { maxBytes: ASSET_LIMITS.media };
			if (media.type === 'hda' || media.type === 'hdb') {
				const file = joinPath(PACK_DIR, `${media.type}.img`);
				await this._fetch(media.url, file, files, limits);
				const iface = media.interface === 'ide' ? 'ide' : 'virtio';
				const index = media.type === 'hda' ? 0 : 1;
				if (iface === 'ide') {
					args.push('-drive', `if=ide,index=${index},media=disk,format=raw,file=${file}`);
				} else if (media.transport === 'modern') {
					const id = `hd${index}`;
					args.push('-drive', `if=none,id=${id},media=disk,format=raw,file=${file}`);
					args.push('-device', `virtio-blk-pci,drive=${id},disable-legacy=on,disable-modern=off`);
				} else {
					args.push('-drive', `if=virtio,format=raw,file=${file}`);
				}
			} else if (media.type === 'cdrom') {
				const file = joinPath(PACK_DIR, 'cdrom.iso');
				await this._fetch(media.url, file, files, limits);
				args.push('-cdrom', file);
			} else if (media.type === 'fda' || media.type === 'fdb') {
				const file = joinPath(PACK_DIR, `${media.type}.img`);
				await this._fetch(media.url, file, files, limits);
				args.push(`-${media.type}`, file);
			}
		}

		return { files, args };
	}

	// Runs as an Emscripten preRun callback: FS exists but main() has not run.
	_installAssets(Module, files) {
		const FS = Module.FS;
		try { FS.mkdir(PACK_DIR); } catch (e) { /* already present */ }
		for (const { path, bytes } of files) {
			try { FS.unlink(path); } catch (e) { /* new file */ }
			FS.writeFile(path, bytes);
		}
	}

	async init() {
		if (this.ready) return this.module;
		// One QEMU instance per machine: concurrent callers share the same
		// initialization promise instead of loading a second guest.
		if (this._initPromise) return this._initPromise;
		this._initPromise = this._initModule().finally(() => { this._initPromise = null; });
		return this._initPromise;
	}

	async _initModule() {
		const jsUrl = this.options.qemuJsUrl || this.options.qemu_js_url || './qemu-system-x86_64.js';
		const wasmUrl = this.options.qemuWasmUrl || this.options.qemu_wasm_url || jsUrl.replace(/\.js$/i, '.wasm');
		let modFactory;
		try {
			const imported = await import(jsUrl);
			modFactory = imported.default || imported.createQemuModule || imported.Module;
		} catch (e) {
			this._emit('download-error', { file_name: jsUrl, error: e });
			throw e;
		}
		if (typeof modFactory !== 'function') {
			this.module = modFactory;
			this.ready = true;
			this._emit('emulator-ready');
			this._emit('emulator-loaded');
			return this.module;
		}

		const { files, args } = await this._prepareAssets();
		const canvas = this._canvasFromScreen();
		const moduleConfig = {
			arguments: args,
			// SDL2 creates/uses this canvas as the real guest display. Without
			// it Emscripten would attach a canvas to document.body, outside
			// the SDK's mounted container.
			...(canvas ? { canvas } : {}),
			// Emscripten's pthread workers re-import the main module. The
			// upstream worker falls back to `import('./qemu-system-x86_64')`
			// (extensionless) when this is unset, which 404s on static hosts.
			// Always give it the absolute, SDK-owned URL of the main module.
			mainScriptUrlOrBlob: jsUrl,
			pty: this._pty || this._makePty(),
			locateFile: (name) => {
				if (name.endsWith('.wasm')) return wasmUrl;
				// The Emscripten pthread worker is a separately distributed
				// static asset. Its URL is owned by the SDK, never by system JSON.
				if (name.endsWith('.worker.js')) {
					return this.options.qemuWorkerUrl || jsUrl.replace(/[^/]+$/, '') + name;
				}
				const base = jsUrl.replace(/[^/]+$/, '');
				return base + name;
			},
			print: () => {
				// Guest serial output already arrives via the PTY shim below.
				// Keeping Emscripten's print path silent avoids duplicating it.
			},
			printErr: (text) => {
				console.error('[qemu]', text);
			},
			onAbort: (reason) => {
				this._emit('error', { message: String(reason || 'qemu aborted') });
			},
			preRun: [(Module) => this._installAssets(Module, files)],
			// Optional Emscripten/SDL2 key hook provided by the QEMU_WASM_INSPECTOR
			// build. A stock artifact simply never calls these callbacks; Inspector
			// detects that from the hook-ready signal/native header flags instead
			// of assuming coverage.
			forgenInspectorOnKey: (domEvent, eventType, target) => {
				this._handleInspectorKey(domEvent, eventType, target);
			},
			forgenInspectorHookReady: (registration) => {
				this._handleInspectorHookReady(registration);
			},
		};

		this._emit('emulator-ready');
		this.module = await modFactory(moduleConfig);
		this.ready = true;
		this._emit('emulator-loaded');
		return this.module;
	}

	// The SDL build writes guest pixels into an exported RGBA buffer in WASM
	// memory. QEMU refreshes that buffer from dpy_gfx_update on its own thread;
	// the animation frame only reads the descriptor and pixels already in the
	// shared HEAP. It deliberately never calls forgen_capture_framebuffer()
	// (or any other WASM export) per frame: while QEMU's pthread is resizing
	// the display it can wait for the browser main thread, so re-entering WASM
	// from requestAnimationFrame deadlocks the page.
	_startFramebufferLoop() {
		const canvas = this._canvasFromScreen();
		const Module = this.module;
		if (!canvas || typeof Module?._forgen_get_framebuffer !== 'function') return;
		if (typeof requestAnimationFrame !== 'function') return;
		// Resolve the exported FORG frame descriptor once, then read it from
		// HEAPU32 on every frame. Only retry the export if it was not ready yet.
		let fbAddr = 0;
		try {
			fbAddr = Module._forgen_get_framebuffer() || 0;
		} catch (_) { /* retry below */ }
		const tick = () => {
			if (!this._running) return;
			try {
				if (!fbAddr) {
					try { fbAddr = Module._forgen_get_framebuffer() || 0; } catch (_) { fbAddr = 0; }
				}
				const addr = fbAddr;
				if (addr) {
					const u32 = Module.HEAPU32;
					const u8 = Module.HEAPU8;
					const base = addr >>> 2;
					const magic = u32[base];
					const width = u32[base + 1];
					const height = u32[base + 2];
					const ptr = u32[base + 3];
					if (magic === 0x464f5247 && width > 0 && height > 0 &&
					    width <= 4096 && height <= 4096 && ptr > 0) {
						if (canvas.width !== width) canvas.width = width;
						if (canvas.height !== height) canvas.height = height;
						const ctx = canvas.getContext('2d');
						if (ctx) {
							const img = ctx.createImageData(width, height);
							img.data.set(u8.subarray(ptr, ptr + width * height * 4));
							ctx.putImageData(img, 0, 0);
						}
					}
				}
			} catch (_) { /* keep the frame loop alive */ }
			requestAnimationFrame(tick);
		};
		requestAnimationFrame(tick);
	}

	async run() {
		await this.init();
		if (this._running) return this.module;
		this._running = true;
		this._emit('emulator-started');
		this._startFramebufferLoop();
		return this.module;
	}

	stop() {
		try {
			if (this.module && typeof this.module.pauseMainLoop === 'function') {
				this.module.pauseMainLoop();
			}
		} catch (_) { /* ignore */ }
		this._running = false;
		this._emit('emulator-stopped');
	}

	destroy() {
		this.stop();
		try {
			if (this.module && typeof this.module.exit === 'function') this.module.exit(0);
		} catch (_) { /* ignore */ }
		this.module = null;
		this.ready = false;
		this._pty = null;
		this._input = null;
		this._readableHandlers = null;
		this._signalHandlers = null;
		this._scancodeShift = false;
		this._nativeDescriptor = null;
		this._nativeHookFlag = false;
		this._emscriptenHookRegistrations = [];
		this._displayKick = { sent: false, tail: '' };
	}

	// Send text to the guest serial console (COM1). The text is UTF-8 encoded
	// and queued as-is; typed arrays/ArrayBuffers are queued as raw bytes for
	// callers that pace individual bytes. Callers drive Enter with '\r'.
	// Complexity: O(n).
	keyboard_send_text(text) {
		if (text === undefined || text === null) return 0;
		if (text instanceof Uint8Array) return this._enqueueSerialInput(Uint8Array.from(text));
		if (ArrayBuffer.isView(text)) {
			return this._enqueueSerialInput(new Uint8Array(text.buffer, text.byteOffset, text.byteLength));
		}
		if (text instanceof ArrayBuffer) return this._enqueueSerialInput(new Uint8Array(text));
		return this._enqueueSerialInput(new TextEncoder().encode(String(text)));
	}

	// Translate PC/XT set 1 make codes (plus the 0xe0 extended prefix) from the
	// legacy host keyboard API into serial characters. Key-up codes only
	// release Shift; arrows and function keys have no serial representation
	// and are ignored. Complexity: O(c) for c codes.
	keyboard_send_scancodes(codes) {
		if (!Array.isArray(codes) && !ArrayBuffer.isView(codes)) return 0;
		let shift = Boolean(this._scancodeShift);
		let extended = false;
		let text = '';
		for (const raw of codes) {
			const code = Number(raw) & 0xff;
			if (code === 0xe0 && !extended) { extended = true; continue; }
			if (extended) { extended = false; continue; }
			const base = code & 0x7f;
			if (base === 0x2a || base === 0x36) { shift = (code & 0x80) === 0; continue; }
			if (code & 0x80) continue;
			const pair = XT_SET1_KEYS[code];
			if (pair) text += shift ? pair[1] : pair[0];
		}
		this._scancodeShift = shift;
		return this._enqueueSerialInput(new TextEncoder().encode(text));
	}

	read_file(path) {
		if (this.module?.FS) {
			try { return this.module.FS.readFile(path); } catch (_) { return null; }
		}
		return null;
	}
}
