// Test double for a QEMU factory that resolves asynchronously.
// Counts factory calls so tests can prove init() is single-flight.
let calls = 0;
let config = null;

export function slowCalls() {
	return calls;
}

export function slowConfig() {
	return config;
}

export default async function createSlowQemuModule(moduleConfig) {
	calls++;
	config = moduleConfig;
	await new Promise((resolve) => setTimeout(resolve, 10));
	return { ok: true };
}
