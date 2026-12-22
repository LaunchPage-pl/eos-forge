// vnext.worker.js - worker-side RPC for EOS Forge vNext.
// Keeps the main thread non-blocking: QEMU/WASM execution belongs here, and a
// transferred OffscreenCanvas is rendered directly from this worker (Q5/Q8).
// Protocol: {type:'rpc', id, method, params} -> {type:'rpc-result', id, ok, result|error}
// Events:   {type:'event', seq, name, message, code}

let running = false;
let booted = false;
let seq = 0;
let canvas = null;
let ctx = null;
let frameTimer = null;
let frame = 0;
// The worker keeps a neutral stub on the canvas until the guest initializes
// its own display; display.guest-ready stops the stub so it never overwrites
// guest frames once a real QEMU/SDL backend is attached.
let stubActive = true;

function postEvent(name, message = '', code = 0) {
	self.postMessage({ type: 'event', seq: ++seq, name, message, code });
}

function stopStubTimer() {
	clearInterval(frameTimer);
	frameTimer = null;
}

function drawStubFrame() {
	if (!ctx || !canvas || !stubActive) return;
	frame++;
	const w = canvas.width || 1024;
	const h = canvas.height || 768;
	ctx.fillStyle = '#0e1117';
	ctx.fillRect(0, 0, w, h);
	ctx.fillStyle = '#64748b';
	ctx.font = '16px system-ui, monospace';
	ctx.fillText('EOS Forge vNext - awaiting guest display (stub)', 24, 40);
}

function attachCanvas(offscreen) {
	if (!offscreen || typeof offscreen.getContext !== 'function') return false;
	canvas = offscreen;
	ctx = offscreen.getContext('2d');
	if (!ctx) return false;
	drawStubFrame();
	stopStubTimer();
	if (stubActive) frameTimer = setInterval(drawStubFrame, 250); // worker-owned; never blocks main thread
	return true;
}

function releaseCanvas() {
	stopStubTimer();
	canvas = null;
	ctx = null;
}

self.onmessage = async (ev) => {
	const data = ev.data || {};
	if (data.type !== 'rpc') return;
	const { id, method, params } = data;
	const ok = (result) => self.postMessage({ type: 'rpc-result', id, ok: true, result });
	const fail = (error) => self.postMessage({
		type: 'rpc-result', id, ok: false,
		error: { message: error?.message || String(error), code: error?.code || 'FORGE_WORKER_ERROR' },
	});
	try {
		switch (method) {
			case 'start': {
				// Real QEMU/WASM execution is wired here by the backend; the stub
				// proves worker lifecycle, event streaming and OffscreenCanvas rendering.
				booted = true;
				running = true;
				postEvent('boot', 'vnext worker started (stub; no QEMU backend attached)');
				const canvasAttached = attachCanvas(params?.canvas);
				postEvent('display', canvasAttached ? 'offscreen-canvas-rendered' : 'no display found');
				postEvent('state', 'running');
				return ok({ started: true, stub: stubActive, canvasAttached, hasDisplay: !!params?.hasDisplay });
			}
			case 'display.guest-ready': {
				// Backend hook: guest initialized the framebuffer; stop painting the stub.
				stubActive = false;
				stopStubTimer();
				postEvent('display', 'guest-display-ready');
				return ok({ stubActive: false });
			}
			case 'pause': running = false; postEvent('state', 'paused'); return ok({ paused: true });
			case 'resume': running = true; postEvent('state', 'running'); return ok({ resumed: true });
			case 'stop': running = false; releaseCanvas(); postEvent('state', 'stopped'); return ok({ stopped: true });
			case 'destroy': running = false; booted = false; releaseCanvas(); postEvent('state', 'stopped'); return ok({ destroyed: true });
			case 'serial.send': {
				// Q9: real delivery goes to the PTY/QEMU backend here.
				postEvent('serial', String(params?.text ?? ''));
				return ok({ accepted: true, bytes: String(params?.text ?? '').length });
			}
			case 'event.burst': {
				// Q7 non-blocking test helper: flood the event channel without
				// waiting synchronously on the main thread.
				const count = Math.min(Math.max(Number(params?.count) || 0, 0), 10000);
				for (let i = 0; i < count; i++) postEvent('serial', `burst:${i}\n`);
				return ok({ sent: count });
			}
			default:
				return fail(new Error(`Unknown worker RPC method: ${method}`));
		}
	} catch (e) {
		return fail(e);
	}
};
