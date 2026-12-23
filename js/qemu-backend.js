// Adapter between the C3 backend vtable and QEMU compiled to WebAssembly.
// QEMU itself is built from https://github.com/ktock/qemu-wasm
// (commit pinned in scripts/fetch-qemu-assets.sh).
// This file contains no emulator logic — it only adapts the host ABI to QEMU.

const BACKEND_NAME = 'qemu_wasm';
const VTABLE_BYTES = 76; // 4 bytes id + 32 bytes name + 10 function pointers
const SIGNATURES = {
	init: 'ii',
	start: 'ii',
	pause: 'ii',
	resume: 'ii',
	stop: 'ii',
	destroy: 'ii',
	tick: 'ii',
	set_display: 'iiiii',
	key: 'iiii',
	mouse: 'iiiii',
};
const FIELD_ORDER = Object.keys(SIGNATURES);
const BOOT_ORDERS = ['auto', 'floppy', 'cdrom', 'hdd'];

async function makeEmulatorOptions(state) {
	const config = state.config;
	const qemuWasm = state.qemuWasmPath || (config.qemu_wasm ? await state.resolve(config.qemu_wasm) : undefined);
	const qemuJs = state.qemuJsPath || (config.qemu_js ? await state.resolve(config.qemu_js) : undefined);
	const options = {
		// QEMU WASM artifact paths. Host-provided paths win so the public SDK
		// can serve them from /machine/ without leaking paths into system JSON.
		qemu_wasm: qemuWasm,
		qemu_js: qemuJs,
		memory_size: config.memory,
		vga_memory_size: config.vga_memory || 8 * 1024 * 1024,
		boot_order: BOOT_ORDERS[config.boot_order] || config.boot_order || 'auto',
		firmware: config.firmware || 'auto',
		disable_keyboard: config.keyboard === false,
		disable_mouse: config.mouse === false,
		display_backend: config.display?.backend || 'none',
		autostart: false,
	};
	if (state.screen) options.screen = { container: state.screen };

	// Attach media as QEMU drives. Keep both the list (used by the wrapper to
	// build -drive/-cdrom arguments) and per-type aliases for compatibility.
	if (config.media?.length) {
		options.media = [];
		for (const media of config.media) {
			const entry = { type: media.type, url: await state.resolve(media.url) };
			if (media.interface) entry.interface = media.interface;
			if (media.transport) entry.transport = media.transport;
			if (media.async) entry.async = true;
			options.media.push(entry);
			options[media.type] = entry;
		}
	}

	// Kernel/initrd boot (QEMU -kernel/-initrd)
	if (config.kernel) {
		options.kernel = { url: await state.resolve(config.kernel) };
	}
	if (config.initrd) {
		options.initrd = { url: await state.resolve(config.initrd) };
	}
	if (config.cmdline) {
		options.cmdline = config.cmdline;
	}

	// Firmware: QEMU can use SeaBIOS, OVMF (pflash), or a ROM-style UEFI firmware (e.g. U-Boot).
	if (config.bios) {
		options.bios = { url: await state.resolve(config.bios) };
	}
	if (config.vga_bios) {
		options.vga_bios = { url: await state.resolve(config.vga_bios) };
	}
	if (config.uefi_rom) {
		options.uefi_rom = { url: await state.resolve(config.uefi_rom) };
	}
	if (config.ovmf_code) {
		options.ovmf_code = { url: await state.resolve(config.ovmf_code) };
	}
	if (config.ovmf_vars) {
		options.ovmf_vars = { url: await state.resolve(config.ovmf_vars) };
	}

	return options;
}

function makeCallbacks(state) {
	return {
		init(handle) {
			state.handle = handle;
			if (!state.emu) {
				// Construct the emulator and load the QEMU module as soon as the
				// machine starts. Waiting for readyPromise here would deadlock:
				// that promise resolves on 'emulator-loaded', which is only
				// emitted once init() has actually run.
				state.optionsPromise = (async () => {
					try
					{
						const options = await makeEmulatorOptions(state);
						if (state.destroyed) return;
						const qemuModuleWrapper = await import(state.qemuModuleUrl);
						if (state.destroyed) return;
						const QemuMachine = qemuModuleWrapper.default || qemuModuleWrapper;
						state.emu = new QemuMachine({
							qemuWasmUrl: state.qemuWasmPath,
							qemuJsUrl: state.qemuJsPath,
							qemuWorkerUrl: state.qemuWorkerPath,
							...options,
						});
						// Host input typed while the module was attaching waits in
						// eos.js; hand it to the PTY before QEMU starts.
						for (const bytes of state.inputQueue.splice(0)) {
							state.emu.keyboard_send_text(bytes);
						}
						state.attachListeners(state.emu);
						await state.emu.init();
						// init() may fail asynchronously; the emulator remains
						// observable so Inspector can report EMULATOR_NOT_READY.
					}
					finally
					{
						state.optionsPromise = null;
					}
				})().catch((error) => {
					state.inputQueue.length = 0;
					state.readyReject?.(error);
				});
			}
			return 0;
		},
		start() {
			state.startPromise = state.readyPromise.then(() => (
				state.emu && !state.destroyed ? state.emu.run() : undefined
			));
			return 0;
		},
		pause() {
			void Promise.resolve(state.emu?.stop());
			return 0;
		},
		resume() {
			state.startPromise = state.readyPromise.then(() => (
				state.emu && !state.destroyed ? state.emu.run() : undefined
			));
			return 0;
		},
		stop() {
			void Promise.resolve(state.emu?.stop());
			return 0;
		},
		destroy() {
			state.destroyed = true;
			state.inputQueue.length = 0;
			if (state.emu) void Promise.resolve(state.emu.destroy());
			state.emu = null;
			state.notifyInspectorEmulator?.();
			return 0;
		},
		tick() {
			// QEMU drives its own event loop
			return 0;
		},
		set_display(handle, width, height, depth) {
			state.display = { width, height, depth };
			return 0;
		},
		key(handle, code, down) {
			if (down && code > 0 && state.emu) {
				state.emu.keyboard_send_scancodes([code]);
			}
			return 0;
		},
		mouse() {
			// QEMU wires mouse events directly to the mounted DOM container
			return 0;
		},
	};
}

export function installQemuBackend(mod, state, qemuModuleUrl) {
	const callbacks = makeCallbacks(state);
	const pointers = {};
	for (const field of FIELD_ORDER) {
		pointers[field] = mod.addFunction(callbacks[field], SIGNATURES[field]);
	}
	const vtable = mod._malloc(VTABLE_BYTES);
	const words = new Uint32Array(mod.HEAPU32.buffer, vtable, VTABLE_BYTES / 4);
	words[0] = 0; // id is assigned by the core
	mod.stringToUTF8(BACKEND_NAME, vtable + 4, 32);
	FIELD_ORDER.forEach((field, index) => {
		words[9 + index] = pointers[field];
	});
	const name = mod._malloc(16);
	mod.stringToUTF8(BACKEND_NAME, name, 16);
	const id = mod._eos_backend_register(name, BACKEND_NAME.length, vtable);
	if (id < 1) throw new Error('failed to register qemu_wasm backend');
	return { id, vtable, pointers };
}
