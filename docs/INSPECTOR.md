# Forge Inspector (P0)

Forge Inspector is an additive diagnostics layer exposed as
`Forge.diagnostics` (also reachable as `import Forge from '/forge.js'` →
`Forge.diagnostics`). It observes the keyboard path without changing
`Forge.create`, `ForgeVM`, manifest JSON, or the guest runtime, and without
network or storage writes. All state lives in the browser session; `export()`
is an explicit, already redacted copy.

```
DOM capture -> Emscripten/SDL callback -> QEMU SDL input -> PS/2 enqueue -> IRQ1 -> (optional correlated guest evidence)
```

`vm.sendText(text)` feeds the serial/PTY COM1 input queue (`route:
serial-pty`). It is **not** keyboard evidence and never produces `keyboard.*`
events.

> **Status (P0):** the Node suites pass (63/63 reported, Inspector 25/25), but a
> full keyboard end-to-end chain (`DOM → Emscripten → QEMU input → PS/2 → IRQ`
> with a `KEY_PATH_OBSERVED` finding) is **not yet verified**. Do not report it
> as `PASS`; the stock QEMU WASM artifact has no native probe and the keyboard
> module is `unsupported` there.

## Quick start (console / DevTools)

```js
const session = await Forge.diagnostics.attach(window.demoVm, {
  modules: ['keyboard'],
  privacy: { text: 'redact' }, // default; use 'literal' only for safe test text
  moduleOptions: { keyboard: { profile: 'full', armWaitMs: 15000, traceMs: 1500 } },
});
session.onEvent((batch) => console.log(batch.events, batch.status));

// Arm a trace, click the machine canvas, then press a physical key.
const arm = await session.invoke('keyboard', 'arm', { expectedId: 'enter-test' });
console.log(arm.result.traceId);
const findings = await session.findings({ verdict: 'pass' });
const report = session.export(); // frozen after detach too
```

`Forge.diagnostics.listVMs()` returns metadata for live VMs created by this SDK
(`{ id, name, state, attachedSessions }`); it keeps `WeakRef`s and never pins a
VM. `attach(vmOrId, options)` accepts a `ForgeVM` object or an id. `sessions()`
lists sessions by id. An attached session survives VM state changes; destroying
or detaching the VM disposes its sessions.

### DevTools bootstrap

`https://forge.launchpage.pl/devtools.js` is a static, dependency-free helper.
It does not fetch another WASM/JS file and opens no sockets; it only wraps the
already loaded `window.Forge.diagnostics`.

```js
// Paste into the DevTools console on a page that already runs Forge.
const src = await (await fetch('https://forge.launchpage.pl/devtools.js')).text();
(0, eval)(src);
const session = await forgeTools.init(); // uses window.demoVm, else registry
// or: const session = await forgeTools.init(vm, { privacy: { text: 'literal' } });
```

`forgeTools.init(vm?, options?)` loads no WASM. Without `vm` it prefers
`window.demoVm` if that VM is registered, otherwise the single registered VM,
otherwise the newest running registered VM. `forgeTools.detect()` reports what
was found without attaching. Convenience shortcuts on the returned session:
`arm(params)`, `disarm()`, `clear()`, `printStatus()`, `toolsVersion`,
`forge`. Classic `<script src=".../devtools.js"></script>` usage is also
supported.

## Public API

`Forge.diagnostics` exposes:

| Member | Purpose |
| --- | --- |
| `attach(vmOrId, options?)` | Async; creates and starts an `InspectorSession`. Missing probes are not an exception: the session finishes with `status: 'unsupported'`. |
| `listVMs()` | Metadata for live registered VMs (WeakRef-backed). |
| `sessions()` | `{ id, vmId, state, modules }` for live sessions. |
| `registerModule(definition)` | Register a diagnostics module (versioned id, declared `requires`/`optional` layers and `actions`; `setup(ctx)` receives the versioned probes/events/coverage contract). Built-in `keyboard` is registered by the SDK. |
| `listModules()` | Registered module definitions. |
| `errors.ForgeDiagnosticsError` | Subclass of `ForgeError`; fields `code`, `operation`, `module`, `recoverable`, `details`, `cause`. |
| `schemas` | Version strings: `event`, `batch`, `finding`, `snapshot`, `report`. |

### Attach options

| Option | Default | Meaning |
| --- | --- | --- |
| `modules` | `['keyboard']` | Module ids to attach; unknown ids throw `FORGE_DIAG_MODULE_UNKNOWN`. |
| `moduleOptions.keyboard` | `{}` | `profile` (`'full'`), `armWaitMs` (1..120000, default 15000), `traceMs` (20..10000, default 1500), `matchWindowMs` (10..10000, default 1000). Unknown keys are rejected. |
| `buffer.events` | `4096` | Event ring capacity, 4..65536. Overflow is explicit (`overflow`, `gap`, `dropped`). |
| `buffer.findings` | `64` | Finding ring capacity, 1..1024. |
| `buffer.recordBytes` | `2048` | Per-event JSON payload budget, 64..65536. |
| `privacy.text` | `'redact'` | Default redacts `key`, `text`, `char`, `expectedText`; `'literal'` is an explicit opt-in for safe test strings. |

Unknown options and malformed values throw a `ForgeDiagnosticsError`
(`FORGE_DIAG_INVALID_OPTION` / `FORGE_DIAG_BAD_REQUEST`).

### Session methods

| Method | Behaviour |
| --- | --- |
| `status()` / `modules()` / `module(id)` | Cloned health view: session status is the worst module status (`error > unsupported > warn > ok`). |
| `poll({ after?, limit?, module?, traceId?, minSeverity? })` | Pull a bounded event batch; returns `{ schema: 'forge-inspector.batch/v1', sessionId, events, nextCursor, oldestCursor, dropped, overflow, status, gap? }`. An `after` cursor older than the ring yields `overflow: true` and `gap: { from, to }`. |
| `onEvent(listener, filter?)` | Push batches asynchronously (microtask, outside DOM/QEMU paths). Filter keys: `module`, `traceId`, `minSeverity`, `limit` (1..10000). Slow consumers observe `overflow`/`gap`; `seq` is never renumbered. Returns an unsubscribe function. |
| `invoke(moduleId, action, params?)` | Async action invocation; resolves `{ ok: true, moduleId, action, result }`. Unknown module/action throws `FORGE_DIAG_MODULE_UNKNOWN` / `FORGE_DIAG_ACTION_UNSUPPORTED`. |
| `findings({ after?, traceId?, verdict? })` | Findings in seq order. |
| `snapshot()` / `export()` | Cloned snapshot/report (`forge-inspector.snapshot/v1`, `forge-inspector.report/v1`). After `detach()` only these (and `detach()`) are allowed and return the frozen final copy; any other method throws `FORGE_DIAG_SESSION_DISPOSED`. |
| `detach()` | Async; disposes modules, removes DOM/native/VM listeners and timers, frees buffers, marks the session disposed. Idempotent. |

Events use the `forge-inspector.event/v1` envelope (`schema`, `id`, `seq`,
`sessionId`, `ts`, optional `traceId`/`traceStep`/`sourceTs`/`sourceClock`,
`module`, `type`, `layer`, `severity`, `evidence`, `data`). Evidence is
`{ kind: 'observed' | 'correlated' | 'inferred', probe, proof, matchedTo }`.

## Keyboard module

Actions: `arm`, `disarm`, `clear`.

```js
await session.invoke('keyboard', 'arm', {
  traceId: 'enter-test',     // optional valid identifier
  waitMs: 15000,             // arm window without DOM keydown -> KEY_DOM_NO_EVENT
  traceMs: 1500,             // chain completion window after trusted keydown
  matchWindowMs: 1000,       // QEMU/PS2 correlation window
  expectedId: 'optional-label',
  expectedText: 'ver',       // optional literal echo check; requires privacy.text='literal'
});
```

`arm` starts an active trace. The first trusted `keydown` captured on `window`
binds the trace id to that DOM event (via `WeakMap<Event, traceId>`); the
Emscripten hook receives the same event and adds `keyboard.emscripten.callback`.
Native records are polled on the main thread and matched by QKeyCode, direction
and time window. QEMU/PS2 events are `correlated` (`matched-key-time` or
`matched-time`) — never `observed/direct`.

### Coverage and status

Coverage layers: `dom`, `emscripten`, `qemu`, optional `guest`. Each entry is
`{ layer, state: 'observed' | 'unavailable' | 'degraded', detail? }`.

| Status | When |
| --- | --- |
| `ok` | `dom`, `emscripten`, `qemu` probes active, optional guest available, no drops. |
| `unsupported` | `profile: 'full'` is missing a required layer. Reason: `DOM_PROBE_UNAVAILABLE`, `EMSCRIPTEN_PROBE_UNAVAILABLE`, or `QEMU_PROBE_UNAVAILABLE`. This is the normal result on stock QEMU WASM without the native probe, and on Node without DOM. No `pass`/`fail` is possible. |
| `warn` | Optional guest layer unavailable (`GUEST_PROBE_UNAVAILABLE`) or ring overflow (`EVENT_RING_OVERFLOW`). Affected traces become `inconclusive`. |
| `error` | Required probe failed or module violated the contract (`MODULE_ERROR`/`PROBE_FAILED`); the VM keeps running. |

### Event types

| Type | Layer | When |
| --- | --- | --- |
| `keyboard.state` | `dom` | `arm`, `disarm`, `focus`, `blur`, `mount`, and `timeout` (the arm window expired without a trusted keydown, or the trace window closed). Data includes `phase`, `armed`, `canvasFocused`, `profile`. |
| `keyboard.dom.observed` | `dom` | Capture listeners on `window` (`stage: 'window-capture'`) and the mounted canvas (`stage: 'canvas-target'`) for `keydown`/`keyup`. `key` is redacted unless literal mode. Synthetic (`isTrusted: false`) events are `severity: 'warn'`, `synthetic: true`, and never start/complete a trusted trace. |
| `keyboard.emscripten.callback` | `emscripten` | Actual Emscripten/SDL2 key callback invocation (`eventType`, `listenerTarget` such as `document`, `targetIsMountedCanvas`, `isTrusted`, `synthetic`, `callbackResult`, `registeredBy: 'emscripten-sdl2'`). Requires the native build's JS hook. |
| `keyboard.qemu.input` | `qemu` | Native record type 1: `route: 'sdl2-keyboard'`, `qcode`, `mapped`, `down`, `accepted`, `thread: 'qemu-pthread'`. |
| `keyboard.qemu.ps2` | `qemu` | Native record type 2/3: `stage: 'enqueue' | 'irq-raise'`, `scancodeSet: 1`, `scancode`, `irq: 1`, `queueLength`, `coalesced`. |
| `keyboard.guest.evidence` | `guest` | Optional, always `kind: 'correlated'`: `serial-echo` (needs `expectedText` + literal privacy) or `framebuffer-change` (canvas pixel hash changed in the trace). `matchedExpected`, optional `expectedId`, `redacted`. |

### Findings and anti-false-positive rules

Findings use `forge-inspector.finding/v1`. The Core enforces every verdict
against the recorded evidence; a module cannot overrule it (a downgraded
finding gets `downgradedFrom` and degrades the module to `warn`):

- `pass` (`KEY_PATH_OBSERVED`) requires trusted DOM keydown → Emscripten
  keydown → QEMU input down with `mapped !== false` → PS/2 enqueue → PS/2 IRQ
  raise in the same trace, valid confidence, no invalid/overflowed trace, no
  incomplete reasons. Guest evidence is optional. A complete path with a
  requested literal `expectedText` that was not echoed yields
  `KEY_PATH_OBSERVED` (`pass`) plus `KEY_GUEST_ECHO_MISSING` (`inconclusive`).
- `fail` requires a trusted `lastObserved`, a `firstMissing` stage, all earlier
  required stages observed, and the next-stage probe active. Otherwise the
  finding is `inconclusive` with reasons such as `QEMU_PROBE_UNAVAILABLE`,
  `NEXT_STAGE_PROBE_INACTIVE`, `UNTRUSTED_OR_SYNTHETIC_INPUT`, or
  `BUFFER_OVERFLOW`.
- Codes: `KEY_PATH_OBSERVED`, `KEY_DOM_NO_EVENT` (inconclusive), `KEY_DOM_TARGET_OUTSIDE_CANVAS` (fail when a trusted keydown does not reach the canvas path), `KEY_EMSCRIPTEN_NOT_CALLED` (fail only when the Emscripten probe is active), `KEY_QEMU_INPUT_NOT_OBSERVED` (fail only when the QEMU probe is active), `KEY_QEMU_UNMAPPED`, `KEY_PS2_NOT_ENQUEUED`, `KEY_PS2_IRQ_NOT_RAISED`, `KEY_GUEST_ECHO_MISSING` (inconclusive), `KEY_INSTRUMENTATION_INCOMPLETE` (inconclusive).
- Late native events after a trace finalized produce a new finding with
  `incompleteReasons: ['LATE_EVENT']` and `supersedes: '<previous finding id>'`;
  earlier findings are never rewritten.
- Ring overflow (JS or native dropped count) marks all traces
  `BUFFER_OVERFLOW`; findings are downgraded to `inconclusive`, status becomes
  `warn` (`EVENT_RING_OVERFLOW`).
- `KEY_DOM_TARGET_OUTSIDE_CANVAS`: a trusted keydown observed by the window
  capture listener whose target/path does not include the mounted canvas fails
  at the DOM stage (the machine never received the key).

### Privacy

- Default `privacy.text: 'redact'` removes printable `key`, `text`, `char` and
  `expectedText` from events; `code`, `keyCode`, `qcode`, modifiers and target
  metadata remain. `key`/`code` strings are capped at 64 characters and records
  are truncated to `buffer.recordBytes`.
- `privacy.text: 'literal'` is explicit opt-in for safe test strings such as
  `echo PM_OK`; it is required for `expectedText` serial-echo correlation.
  With redacted input the trace ends `inconclusive` with `REDACTED_INPUT` and
  status is not degraded by privacy alone.
- No `localStorage`, IndexedDB, telemetry, console logging of payloads, or
  automatic upload. `export()`/`snapshot()` return JSON-safe clones; payloads
  never contain DOM nodes or typed arrays.

## Native probe and building

See [`native-probe-abi.md`](native-probe-abi.md) for the ABI v1 header/record
layout, atomic ring protocol and verification. Build a probe-enabled artifact
with:

```bash
QEMU_WASM_INSPECTOR=1 FORCE=1 bash scripts/fetch-qemu-assets.sh
```

Without that rebuild the stock `vendor/qemu_wasm` artifact has no
`_forgen_inspector_info` export. `Forge.diagnostics` still attaches and works,
but `keyboard` is `unsupported` (`QEMU_PROBE_UNAVAILABLE`) and cannot emit
`pass`/`fail`. The public SDK (`dist/forge.js`, `dist/forge.global.js`,
`dist/forge.esm.js`) bundles the Core and keyboard module in one file; no
separate Inspector script must be loaded. `dist/devtools.js` is the static
DevTools bootstrap.

### Known limits (P0)

- No guest-side probe: `keyboard.guest.evidence` is correlated echo/framebuffer
  evidence only and never proves the guest consumed a scancode.
- The native probe only observes SDL input and the i8042 PS/2 keyboard path
  (`sdl2-input.c`, `ps2.c`); other input routes (USB HID, virtio) are not
  covered.
- P0 has no UI panel, no WebSocket/upload transport, and no history across
  reloads. A DevTools panel can poll `session.poll({ after })` every ~250 ms.
- A real full pass requires a probe-enabled QEMU WASM build, a secure context
  with the Forge page focused, the canvas focused, and a trusted physical or
  automation-generated browser key event on the canvas.
