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

	// Minimal stand-in for xterm-pty. QEMU writes the guest console to fd 1,
	// which Emscripten's TTY forwards to PTY.write(); we turn those bytes into
	// EOS serial events. There is no interactive input in this example.
	_makePty() {
		const termios = {
			iflag: 0,
			oflag: 0,
			cflag: 0,
			lflag: 0,
			cc: new Array(32).fill(0),
		};
		const noHandler = () => ({ dispose() {} });
		return {
			readable: false,
			writable: true,
			read: () => new Uint8Array(0),
			write: (bytes) => {
				for (const byte of bytes) this._emit('serial0-output-byte', byte & 0xff);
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
			onReadable: noHandler,
			onSignal: noHandler,
		};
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

		if (o.ovmf_code?.url) {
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
			// SeaBIOS needs these optional ROMs from the same pc-bios directory.
			// In particular linuxboot_dma.bin is required for -kernel handoff;
			// without it SeaBIOS falls back to booting from the disk image.
			const biosDir = o.bios.url.replace(/[^/]+$/, '');
			for (const rom of ['kvmvapic.bin', 'linuxboot_dma.bin', 'efi-e1000.rom']) {
				await this._fetch(`${biosDir}${rom}`, joinPath(PACK_DIR, rom), files, {
					optional: true, maxBytes: ASSET_LIMITS.firmware,
				});
			}
		}
		if (o.vga_bios?.url) {
			await this._fetch(o.vga_bios.url, joinPath(PACK_DIR, 'vgabios-stdvga.bin'), files, {
				maxBytes: ASSET_LIMITS.firmware,
			});
		}
		if (o.bios?.url || o.vga_bios?.url) {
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
				args.push('-drive', `if=virtio,format=raw,file=${file}`);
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
		if (this.ready) return;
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
			return;
		}

		const { files, args } = await this._prepareAssets();
		const canvas = this._canvasFromScreen();
		const emitBytes = (text) => {
			if (typeof text !== 'string') text = String(text);
			for (let i = 0; i < text.length; i++) {
				this._emit('serial0-output-byte', text.charCodeAt(i) & 0xff);
			}
		};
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
			pty: this._makePty(),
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
			print: emitBytes,
			printErr: (text) => {
				console.error('[qemu]', text);
			},
			onAbort: (reason) => {
				this._emit('error', { message: String(reason || 'qemu aborted') });
			},
			onRuntimeInitialized: () => {
				this._emit('emulator-loaded');
			},
			preRun: [(Module) => this._installAssets(Module, files)],
		};

		this._emit('emulator-ready');
		this.module = await modFactory(moduleConfig);
		this.ready = true;
		this._emit('emulator-loaded');
	}

	// The SDL build writes guest pixels into an exported RGBA buffer in WASM
	// memory. Call into WASM only from the browser's animation frame (never
	// from QEMU's pthread), then paint that buffer into the mounted canvas.
	_startFramebufferLoop() {
		const canvas = this._canvasFromScreen();
		const Module = this.module;
		if (!canvas || typeof Module?._forgen_get_framebuffer !== 'function') return;
		if (typeof requestAnimationFrame !== 'function') return;
		const tick = () => {
			if (!this._running) return;
			try {
				// Capture from the browser's main thread; QEMU's own pthread
				// never calls into JS, which avoids Asyncify deadlocks.
				const addr = typeof Module._forgen_capture_framebuffer === 'function'
					? Module._forgen_capture_framebuffer()
					: Module._forgen_get_framebuffer();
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
		if (!this.ready) await this.init();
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
	}

	keyboard_send_scancodes(_codes) {
		// The upstream headless build has no SDL/console input bridge.
		return;
	}

	keyboard_send_text(_text) {
		return;
	}

	read_file(path) {
		if (this.module?.FS) {
			try { return this.module.FS.readFile(path); } catch (_) { return null; }
		}
		return null;
	}
}
