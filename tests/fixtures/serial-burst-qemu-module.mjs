// Test double that emits one large serial burst synchronously during run().
// The burst is much larger than the core event ring's 128 slots, so it fails
// if serial bytes are queued in the core instead of delivered to JS listeners.
export const SERIAL_BURST = Array.from(
	{ length: 1024 },
	(_, index) => String.fromCharCode(65 + (index % 26)),
).join('');

export default class SerialBurstQemuMachine {
	constructor() {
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
		for (let i = 0; i < SERIAL_BURST.length; i++) {
			this._emit('serial0-output-byte', SERIAL_BURST.charCodeAt(i));
		}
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
