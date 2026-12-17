// Adapter between the C3 backend vtable and the real v86_64 emulator.
// The emulator itself is the upstream project vendored in vendor/v86_64.
// This file contains no emulator logic.

const BACKEND_NAME = 'v86_64';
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
const BOOT_ORDERS = [0, 0x231, 0x213, 0x123]; // auto, floppy, cdrom, hdd

async function makeEmulatorOptions(state) {
	const config = state.config;
	const options = {
		wasm_path: state.v86Wasm,
		bios: { url: await state.resolve(config.bios) },
		vga_bios: { url: await state.resolve(config.vga_bios) },
		memory_size: config.memory,
		vga_memory_size: config.vga_memory || 8 * 1024 * 1024,
		boot_order: BOOT_ORDERS[config.boot_order || 0],
		disable_keyboard: config.keyboard === false,
		disable_mouse: config.mouse === false,
		autostart: false,
	};
	if (state.screen) options.screen = { container: state.screen };
	for (const media of config.media || []) {
		const image = { url: await state.resolve(media.url) };
		if (media.async) image.async = true;
		options[media.type] = image;
	}

	// v86_64 exposes its 9p filesystem as `options.filesystem`. The core
	// validator accepts either basefs+baseurl or a proxy_url (host-injected).
	if (config.filesystem) {
		const fs = {};
		if (config.filesystem.basefs) fs.basefs = await state.resolve(config.filesystem.basefs);
		if (config.filesystem.baseurl) fs.baseurl = await state.resolve(config.filesystem.baseurl);
		if (config.filesystem.proxy_url) fs.proxy_url = config.filesystem.proxy_url;
		options.filesystem = fs;
	}
	if (config.bzimage_initrd_from_filesystem) {
		options.bzimage_initrd_from_filesystem = true;
	}
	return options;
}

function makeCallbacks(state) {
	return {
		init(handle) {
			state.handle = handle;
			if (!state.emu) {
				state.optionsPromise = makeEmulatorOptions(state)
					.then((options) => {
						state.emu = new state.V86(options);
						state.attachListeners(state.emu);
					})
					.catch((error) => {
						state.readyReject?.(error);
						throw error;
					});
			}
			return 0;
		},
		start() {
			// V86 creates its CPU only after the WASM/BIOS images are loaded.
			state.startPromise = state.readyPromise.then(() => state.emu.run());
			return 0;
		},
		pause() {
			void Promise.resolve(state.emu.stop());
			return 0;
		},
		resume() {
			state.startPromise = state.readyPromise.then(() => state.emu.run());
			return 0;
		},
		stop() {
			void Promise.resolve(state.emu.stop());
			return 0;
		},
		destroy() {
			if (state.emu) void Promise.resolve(state.emu.destroy());
			state.emu = null;
			return 0;
		},
		tick() {
			// v86_64 drives its own event loop; there is nothing to step here.
			return 0;
		},
		set_display(handle, width, height, depth) {
			state.display = { width, height, depth };
			return 0;
		},
		key(handle, code, down) {
			if (down && code > 0 && state.emu) state.emu.keyboard_send_scancodes([code]);
			return 0;
		},
		mouse() {
			// v86_64 wires mouse events directly to the mounted DOM container.
			return 0;
		},
	};
}

export function installV86Backend(mod, state) {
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
	if (id < 1) throw new Error('failed to register v86_64 backend');
	return { id, vtable, pointers };
}
