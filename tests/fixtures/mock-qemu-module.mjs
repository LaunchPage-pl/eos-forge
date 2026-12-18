// Test double for js/qemu-wasm-module.js.
// Emits the same lifecycle events as the real QEMU wrapper but never boots a
// guest, so the host ABI can be exercised inside Node without WebAssembly
// threads / SharedArrayBuffer.
export default class MockQemuMachine {
	constructor(options = {}) {
		this.options = options;
		this._listeners = new Map();
		this.ready = false;
		this.running = false;
	}

	add_listener(name, fn) {
		if (!this._listeners.has(name)) this._listeners.set(name, new Set());
		this._listeners.get(name).add(fn);
	}

	remove_listener(name, fn) {
		this._listeners.get(name)?.delete(fn);
	}

	_emit(name, detail) {
		for (const fn of this._listeners.get(name) || []) fn(detail);
	}

	async init() {
		this._emit('emulator-ready');
		this.ready = true;
		this._emit('emulator-loaded');
	}

	async run() {
		if (!this.ready) await this.init();
		this.running = true;
		this._emit('emulator-started');
		return this;
	}

	stop() {
		if (!this.running) return;
		this.running = false;
		this._emit('emulator-stopped');
	}

	destroy() {
		this.stop();
		this.ready = false;
	}

	keyboard_send_scancodes(_codes) {}
	keyboard_send_text(_text) {}
	read_file() { return new Uint8Array(0); }
}
