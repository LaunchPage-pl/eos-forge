#!/usr/bin/env node
// Patch the copied Emscripten JS glue so QEMU pthread mailboxes are drained
// even when the SDL/QEMU thread never yields to the JS event loop.
//
// Emscripten's _emscripten_thread_mailbox_send sets notification=PENDING(2)
// and skips further notifications while that value stays 2. The pthread
// waits for waitAsync.then(checkMailbox) or postMessage({cmd:'checkMailbox'}),
// neither of which runs while QEMU spins synchronously in WASM. _emscripten_get_now
// is imported from WASM on the hot loop, so draining there unblocks delivery.
// No memory writes are done from JS; the waitAsync protocol is untouched.

import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';

const file = path.resolve(process.argv[2]);
const source = await readFile(file, 'utf8');

const anchor = '_emscripten_get_now = () => performance.timeOrigin + performance.now();';
const patch = `var __forgeMboxPtr = 0, __forgeMboxDraining = false;
_emscripten_get_now = () => {
  var __t = performance.timeOrigin + performance.now();
  if (ENVIRONMENT_IS_PTHREAD && !__forgeMboxDraining) {
    if (!__forgeMboxPtr) { try { __forgeMboxPtr = _pthread_self() >>> 0; } catch (_) {} }
    if (__forgeMboxPtr) {
      var __q = HEAP32[(__forgeMboxPtr + 120) >>> 2] >>> 0;
      if (__q && HEAP32[__q >>> 2] === 2) {
        __forgeMboxDraining = true;
        try { checkMailbox(); } catch (_) {}
        __forgeMboxDraining = false;
      }
    }
  }
  return __t;
};`;

if (source.includes('__forgeMboxPtr')) {
	// Already patched (for example when re-running against a patched vendor copy).
	process.exit(0);
}
if (source.split(anchor).length !== 2) {
	throw new Error(`Expected exactly one _emscripten_get_now anchor in ${file}`);
}
await writeFile(file, source.replace(anchor, patch), 'utf8');
