// QEMU WASM module wrapper for EOS Forge.
// This file is a thin wrapper around the QEMU WASM build output.
// The actual QEMU artifacts (.wasm, .js, .worker.js, .data) are produced
// by building https://github.com/ktock/qemu-wasm and copied into
// vendor/qemu_wasm/ (not committed; see scripts/fetch-qemu-assets.sh).
//
// Usage:
//   import QemuMachine from './qemu-wasm-module.js';
//   const vm = new QemuMachine({ ...qemuOptions... });
//   await vm.run();

// The QEMU WASM build (emscripten) produces a modularized JS file that
// exports an init function returning a Module object. QEMU's command-line
// interface is driven via Module.arguments and Module.mainScriptUrlOrBlob.
// This wrapper exposes a minimal class matching the backend's expectations.

export default class QemuMachine {
	constructor(options = {}) {
		this.options = options;
		this.module = null;
		this.ready = false;
	}

	async init() {
		// QEMU WASM is loaded as an Emscripten module. The URL points to
		// the generated .js glue file which exports createQemuModule().
		const { createQemuModule } = await import(this.options.qemuJsUrl || './qemu-wasm-module.js');
		this.module = await createQemuModule({
			locateFile: (name) => {
				if (name.endsWith('.wasm')) return this.options.qemuWasmUrl || './qemu-system-x86_64.wasm';
				if (name.endsWith('.worker.js')) return this.options.qemuWorkerUrl || './qemu-system-x86_64.worker.js';
				if (name.endsWith('.data')) return this.options.qemuDataUrl || './qemu-system-x86_64.data';
				return name;
			},
		});
		this.ready = true;
	}

	async run() {
		if (!this.ready) await this.init();
		// QEMU runs via emscripten's main loop; the module handles arguments.
		// The backend's start() callback triggers this.
		return this.module;
	}

	stop() {
		if (this.module) {
			// Emscripten: terminate main loop
			if (typeof this.module.noExitRuntime !== 'undefined') {
				this.module.noExitRuntime = true;
			}
		}
	}

	destroy() {
		this.stop();
		this.module = null;
		this.ready = false;
	}

	keyboard_send_scancodes(codes) {
		// QEMU WASM handles keyboard through its own VNC/USB input;
		// scancode injection is handled by the JS host via QEMU's chardev.
		// This is a stub — full scancode support requires QEMU chardev plumbing.
		return;
	}

	keyboard_send_text(text) {
		// Not directly supported by QEMU WASM without chardev plumbing.
		return;
	}

	read_file(path) {
		// QEMU virtfs/9p read via emscripten FS
		if (this.module && this.module.FS) {
			try {
				return this.module.FS.readFile(path);
			} catch (e) {
				return null;
			}
		}
		return null;
	}
}
