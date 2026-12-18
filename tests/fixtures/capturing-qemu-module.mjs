// Test double for the Emscripten QEMU factory: records the Module config that
// qemu-wasm-module.js passes in, without loading WebAssembly or starting workers.
let captured = null;

export function capturedConfig() {
	return captured;
}

export default async function createQemuModule(config) {
	captured = config;
	return { ok: true };
}
