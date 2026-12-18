// QEMU WASM module wrapper for EOS Forge.
// Thin adapter around the Emscripten build of https://github.com/ktock/qemu-wasm
// Artifacts (.wasm, .js, worker.js) are produced by scripts/fetch-qemu-assets.sh
// and placed in vendor/qemu_wasm/ (not committed).

export default class QemuMachine {
	constructor(options = {}) {
		this.options = options;
		this.module = null;
		this.ready = false;
		this._listeners = new Map();
		this._running = false;
		this._stdoutLine = '';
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

	_buildArgs() {
		const o = this.options;
		const args = [];
		// Basic machine config
		const memMb = Math.max(16, Math.floor((o.memory_size || (128 * 1024 * 1024)) / (1024 * 1024)));
		args.push('-m', String(memMb));
		if (o.bios && o.bios.url) args.push('-bios', o.bios.url);
		if (o.vga_bios && o.vga_bios.url) args.push('-L', '.'); // pc-bios dir hint (best-effort)
		if (o.boot_order !== undefined) {
			// QEMU expects boot order letters; 0x213 => cda etc. Fallback to c.
			const map = { 0: 'c', 0x213: 'cda', 0x231: 'cda', 0x123: 'adc' };
			args.push('-boot', `order=${map[o.boot_order] || 'c'}`);
		}
		if (o.hda && o.hda.url) args.push('-hda', o.hda.url);
		if (o.hdb && o.hdb.url) args.push('-hdb', o.hdb.url);
		if (o.cdrom && o.cdrom.url) args.push('-cdrom', o.cdrom.url);
		if (o.fda && o.fda.url) args.push('-fda', o.fda.url);
		if (o.fdb && o.fdb.url) args.push('-fdb', o.fdb.url);
		if (o.kernel && o.kernel.url) args.push('-kernel', o.kernel.url);
		if (o.initrd && o.initrd.url) args.push('-initrd', o.initrd.url);
		if (o.cmdline) args.push('-append', o.cmdline);
		if (o.net_none !== false) args.push('-net', 'none');
		// Serial to stdio so we can capture bytes.
		args.push('-serial', 'stdio');
		args.push('-nographic');
		return args;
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
			// Some builds export an already-created module object.
			this.module = modFactory;
			this.ready = true;
			this._emit('emulator-ready');
			this._emit('emulator-loaded');
			return;
		}

		const args = this._buildArgs();
		const moduleConfig = {
			arguments: args,
			locateFile: (name) => {
				if (name.endsWith('.wasm')) return wasmUrl;
				// Keep sibling worker/data files next to the JS glue.
				const base = jsUrl.replace(/[^/]+$/, '');
				return base + name;
			},
			print: (text) => {
				// Treat stdout as serial output (line-oriented); also emit per-byte.
				if (typeof text !== 'string') text = String(text);
				for (let i = 0; i < text.length; i++) {
					this._emit('serial0-output-byte', text.charCodeAt(i) & 0xff);
				}
				this._emit('serial0-output-byte', 10); // newline
			},
			printErr: (text) => {
				console.error('[qemu]', text);
			},
			onAbort: (reason) => {
				this._emit('error', { message: String(reason || 'qemu aborted') });
			},
			onRuntimeInitialized: () => {
				this._emit('emulator-loaded');
			},
		};

		// Provide canvas if a screen container was given.
		const screen = this.options.screen?.container;
		if (screen) {
			const canvas = screen.querySelector('canvas') || screen;
			moduleConfig.canvas = canvas;
		}

		this._emit('emulator-ready');
		this.module = await modFactory(moduleConfig);
		this.ready = true;
		// If onRuntimeInitialized didn't fire, still signal loaded.
		this._emit('emulator-loaded');
	}

	async run() {
		if (!this.ready) await this.init();
		if (this._running) return;
		this._running = true;
		// Emscripten program usually starts main() during init. Signal started.
		this._emit('emulator-started');
		return this.module;
	}

	stop() {
		// QEMU wasm build runs its own loop; there is no generic pause.
		// Best-effort: pause emscripten main loop if available.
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
		// Not wired: QEMU WASM input requires the build's SDL/console integration.
		return;
	}

	keyboard_send_text(_text) {
		return;
	}

	read_file(path) {
		if (this.module && this.module.FS) {
			try { return this.module.FS.readFile(path); } catch (_) { return null; }
		}
		return null;
	}
}
