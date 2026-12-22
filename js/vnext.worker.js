// vnext.worker.js - worker-side RPC stub for EOS Forge vNext.
// Keeps main thread non-blocking; real QEMU/WASM execution must be wired here.
// Protocol: {type:'rpc', id, method, params} -> {type:'rpc-result', id, ok, result|error}
// Events: {type:'event', name, message, code}

let running = false;
let booted = false;

function postEvent(name, message = '', code = 0) {
  self.postMessage({ type: 'event', name, message, code });
}

self.onmessage = async (ev) => {
  const data = ev.data || {};
  if (data.type !== 'rpc') return;
  const { id, method, params } = data;
  const ok = (result) => self.postMessage({ type: 'rpc-result', id, ok: true, result });
  const fail = (error) => self.postMessage({ type: 'rpc-result', id, ok: false, error: { message: error?.message || String(error), code: error?.code || 'FORGE_WORKER_ERROR' } });
  try {
    switch (method) {
      case 'start': {
        // Placeholder: real implementation should load QEMU wasm/module in worker and attach OffscreenCanvas.
        // Q8: no display is allowed; absence handled on main thread warning.
        booted = true; running = true;
        postEvent('boot', 'vnext worker started (stub)');
        postEvent('state', 'running');
        return ok({ started: true, stub: true, hasDisplay: !!params?.hasDisplay });
      }
      case 'pause': running = false; postEvent('state', 'paused'); return ok({ paused: true });
      case 'resume': running = true; postEvent('state', 'running'); return ok({ resumed: true });
      case 'stop': running = false; postEvent('state', 'stopped'); return ok({ stopped: true });
      case 'destroy': running = false; booted = false; postEvent('state', 'stopped'); return ok({ destroyed: true });
      case 'serial.send': {
        // Q9: serial/PTY delivery would go to QEMU here. Stub acknowledges.
        postEvent('serial', String(params?.text ?? ''));
        return ok({ accepted: true, bytes: String(params?.text ?? '').length });
      }
      default:
        return fail(new Error(`Unknown worker RPC method: ${method}`));
    }
  } catch (e) {
    return fail(e);
  }
};
