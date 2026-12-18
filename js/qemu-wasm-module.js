// QEMU WASM module wrapper for EOS Forge.
// Thin adapter around the Emscripten build of https://github.com/ktock/qemu-wasm
// Artifacts (.wasm, .js, worker.js) are produced by scripts/fetch-qemu-assets.sh
// and placed in vendor/qemu_wasm/ (not committed).
//
// The upstream build is headless (-nographic). Guest assets are fetched by the
// host and written into the Emscripten filesystem before QEMU's main() runs,
// so no file_packager/data bundle is needed.
//
// -nographic routes the guest serial console through the Emscripten TTY, which
// the upstream build connects to the xterm-pty library via Module.pty. We supply
// a minimal PTY shim that forwards writes as serial events; no xterm needed.

const PACK_DIR = '/pack';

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

	async _fetch(url, path, files, optional = false) {
		let response;
		try {
			response = await fetch(url);
		} catch (error) {
			if (optional) return;
			this._emit('download-error', { file_name: url, error });
			throw error;
		}
		if (!response.ok) {
			if (optional) return;
			const error = new Error(`cannot fetch ${url}: HTTP ${response.status}`);
			this._emit('download-error', { file_name: url, error });
			throw error;
		}
		files.push({ path, bytes: new Uint8Array(await response.arrayBuffer()) });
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

	// Resolve every guest asset into the virtual /pack directory and build
	// the QEMU argv that references those virtual paths.
	async _prepareAssets() {
		const o = this.options;
		const files = [];
		const args = [];

		const memMb = Math.max(16, Math.floor((o.memory_size || (128 * 1024 * 1024)) / (1024 * 1024)));
		args.push('-m', `${memMb}M`);
		args.push('-accel', 'tcg,tb-size=500');
		args.push('-nic', 'none');
		// -nographic already redirects the serial console to stdio. Passing
		// -serial stdio as well makes QEMU abort with a duplicate chardev.
		args.push('-nographic');

		if (o.bios?.url) {
			await this._fetch(o.bios.url, joinPath(PACK_DIR, 'bios-256k.bin'), files);
			// SeaBIOS needs these optional ROMs from the same pc-bios directory.
			// In particular linuxboot_dma.bin is required for -kernel handoff;
			// without it SeaBIOS falls back to booting from the disk image.
			const biosDir = o.bios.url.replace(/[^/]+$/, '');
			for (const rom of ['kvmvapic.bin', 'linuxboot_dma.bin', 'efi-e1000.rom']) {
				await this._fetch(`${biosDir}${rom}`, joinPath(PACK_DIR, rom), files, true);
			}
		}
		if (o.vga_bios?.url) await this._fetch(o.vga_bios.url, joinPath(PACK_DIR, 'vgabios-stdvga.bin'), files);
		args.push('-L', `${PACK_DIR}/`);

		const bootLetters = { auto: null, floppy: 'a', cdrom: 'd', hdd: 'c' };
		const bootLetter = bootLetters[o.boot_order] || null;
		if (bootLetter) args.push('-boot', `order=${bootLetter}`);

		if (o.kernel?.url) {
			await this._fetch(o.kernel.url, joinPath(PACK_DIR, 'bzImage'), files);
			args.push('-kernel', joinPath(PACK_DIR, 'bzImage'));
		}
		if (o.initrd?.url) {
			await this._fetch(o.initrd.url, joinPath(PACK_DIR, 'initrd'), files);
			args.push('-initrd', joinPath(PACK_DIR, 'initrd'));
		}
		if (o.cmdline) args.push('-append', String(o.cmdline));

		for (const media of o.media || []) {
			if (media.type === 'bzimage' || media.type === 'initrd') continue;
			if (media.type === 'hda' || media.type === 'hdb') {
				const file = joinPath(PACK_DIR, `${media.type}.img`);
				await this._fetch(media.url, file, files);
				args.push('-drive', `if=virtio,format=raw,file=${file}`);
			} else if (media.type === 'cdrom') {
				const file = joinPath(PACK_DIR, 'cdrom.iso');
				await this._fetch(media.url, file, files);
				args.push('-cdrom', file);
			} else if (media.type === 'fda' || media.type === 'fdb') {
				const file = joinPath(PACK_DIR, `${media.type}.img`);
				await this._fetch(media.url, file, files);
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
		const emitBytes = (text) => {
			if (typeof text !== 'string') text = String(text);
			for (let i = 0; i < text.length; i++) {
				this._emit('serial0-output-byte', text.charCodeAt(i) & 0xff);
			}
		};
		const moduleConfig = {
			arguments: args,
			pty: this._makePty(),
			locateFile: (name) => {
				if (name.endsWith('.wasm')) return wasmUrl;
				if (name.endsWith('.worker.js')) return jsUrl.replace(/[^/]+$/, '') + name;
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

	async run() {
		if (!this.ready) await this.init();
		if (this._running) return this.module;
		this._running = true;
		this._emit('emulator-started');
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
