// Test double with a delayed init to exercise the backend attach window:
// the core already reports RUNNING, but state.emu is not available yet.
let instances = 0;
const inputs = [];

export function attachStats() {
	return { instances, inputs: [...inputs] };
}

export function resetAttachStats() {
	instances = 0;
	inputs.length = 0;
}

export default class SlowAttachQemuMachine {
	constructor() {
		instances++;
		this.ready = false;
		this.running = false;
		this._listeners = new Map();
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
		await new Promise((resolve) => setTimeout(resolve, 50));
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

	keyboard_send_text(text) {
		inputs.push(text instanceof Uint8Array ? new TextDecoder().decode(text) : String(text));
	}

	keyboard_send_scancodes(_codes) {}
	read_file() { return new Uint8Array(0); }
}
