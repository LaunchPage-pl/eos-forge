// Forge Inspector P0 tests: Core contract, privacy/bounds, keyboard trace
// evidence rules, native probe gap handling and the DevTools bootstrap.
//
// These tests use a fake VM/emulator bridge so they run in plain Node. The
// real WASM artifact is covered separately by the browser evidence run.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath, pathToFileURL } from 'node:url';
// Legacy 1.x Inspector regression target; the public /forge.js is the vnext entrypoint.
import Forge from '../dist/forge.legacy.js';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const diagnostics = Forge.diagnostics;
const internal = diagnostics[Symbol.for('forge.diagnostics.internal')];

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitFor(predicate, timeoutMs = 4000, intervalMs = 12) {
	const started = Date.now();
	for (;;) {
		const value = await predicate();
		if (value) return value;
		if (Date.now() - started > timeoutMs) throw new Error('waitFor timed out');
		await delay(intervalMs);
	}
}

function createTarget(tagName, id) {
	const listeners = new Map();
	return {
		tagName,
		id,
		addEventListener(type, listener, capture) {
			const list = listeners.get(type) || [];
			list.push({ listener, capture: Boolean(capture) });
			listeners.set(type, list);
		},
		removeEventListener(type, listener, capture) {
			const list = listeners.get(type) || [];
			listeners.set(type, list.filter((entry) => entry.listener !== listener || entry.capture !== Boolean(capture)));
		},
		dispatch(type, event) {
			for (const entry of [...(listeners.get(type) || [])]) entry.listener(event);
		},
		listenerCount(type) {
			return (listeners.get(type) || []).length;
		},
	};
}

function createEmulator(options = {}) {
	const nativeAvailable = options.native !== false;
	const hook = options.hook !== false;
	const flags = options.flags === undefined ? 3 : options.flags;
	const queue = [];
	let dropped = 0;
	let enabled = false;
	const inspectorListeners = new Set();
	const emulatorListeners = new Map();

	const descriptor = nativeAvailable ? {
		available: true,
		reason: null,
		info: { magic: 'FINP', abiVersion: 1, flags, capacity: 1024, recordSize: 64 },
		enabled: false,
		setEnabled(value) {
			enabled = Boolean(value);
			descriptor.enabled = enabled;
		},
		read() {
			const records = queue.splice(0, queue.length);
			return { records, dropped };
		},
	} : {
		available: false,
		reason: options.nativeReason || 'EXPORT_MISSING',
		info: null,
	};

	const emulator = {
		ready: true,
		inspectorNative() { return descriptor; },
		inspectorEmscripten() {
			return hook
				? { hookPresent: true, wrapper: true, registrations: [{ eventType: 'keydown', target: 'canvas', useCapture: false }] }
				: { hookPresent: false, wrapper: false, registrations: [] };
		},
		add_inspector_event_listener(listener) {
			inspectorListeners.add(listener);
			return () => inspectorListeners.delete(listener);
		},
		add_listener(name, listener) {
			const set = emulatorListeners.get(name) || new Set();
			set.add(listener);
			emulatorListeners.set(name, set);
		},
		remove_listener(name, listener) {
			emulatorListeners.get(name)?.delete(listener);
		},
		pushRecord(record) { queue.push(record); },
		pushWrapper(payload) { for (const listener of [...inspectorListeners]) listener(payload); },
		setDropped(value) { dropped = value >>> 0; },
		emit(name) { for (const listener of [...(emulatorListeners.get(name) || [])]) listener(); },
		get enabled() { return enabled; },
		get descriptor() { return descriptor; },
	};
	return emulator;
}

const BASE_WINDOW = Object.getOwnPropertyDescriptor(globalThis, 'window');
const BASE_DOCUMENT = Object.getOwnPropertyDescriptor(globalThis, 'document');

function createEnv(options = {}) {
	const env = {
		installedDom: false,
	};
	if (options.dom !== false) {
		env.window = createTarget('WINDOW', '');
		env.canvas = createTarget('CANVAS', 'screen');
		env.canvas.width = 1;
		env.canvas.height = 1;
		env.other = createTarget('DIV', 'outside');
		env.document = { activeElement: env.canvas };
		Object.defineProperty(globalThis, 'window', { value: env.window, configurable: true, writable: true });
		Object.defineProperty(globalThis, 'document', { value: env.document, configurable: true, writable: true });
		env.installedDom = true;
	}
	env.emu = options.emulator === undefined ? createEmulator(options.emulatorOptions || {}) : options.emulator;
	const serialListeners = new Set();
	const emulatorSubscribers = new Set();
	const raw = {
		event(name, listener) {
			if (name === 'serial') {
				serialListeners.add(listener);
				return () => serialListeners.delete(listener);
			}
			return () => {};
		},
	};
	raw[Symbol.for('forge.inspector.bridge')] = {
		emulator: () => env.emu,
		canvas: () => env.canvas || null,
		ptyInput: () => ({ count: 0, lastAt: 0 }),
		onEmulator(listener) {
			emulatorSubscribers.add(listener);
			try { listener(env.emu); } catch (_) {}
			return () => emulatorSubscribers.delete(listener);
		},
	};
	env.raw = raw;
	env.setEmulator = (next) => {
		env.emu = next;
		for (const listener of [...emulatorSubscribers]) {
			try { listener(next); } catch (_) {}
		}
	};
	env.emitSerial = (message) => {
		for (const listener of [...serialListeners]) {
			listener({ name: 'serial', type: 'serial', code: 0, message: String(message) });
		}
	};
	env.vm = {
		_raw: raw,
		system: () => ({ name: 'fake-linux' }),
		state: () => 'running',
	};
	env.vm._vmId = internal.registerVm(env.vm);
	env.destroy = () => {
		internal.onVmDestroyed(env.vm);
		if (env.installedDom) {
			// Only the env that currently owns the globals may restore them; a
			// later env created before this cleanup registered restores its own.
			if (globalThis.window === env.window) {
				if (BASE_WINDOW) Object.defineProperty(globalThis, 'window', BASE_WINDOW);
				else delete globalThis.window;
			}
			if (globalThis.document === env.document) {
				if (BASE_DOCUMENT) Object.defineProperty(globalThis, 'document', BASE_DOCUMENT);
				else delete globalThis.document;
			}
		}
	};
	return env;
}

async function attach(env, options = {}) {
	return diagnostics.attach(env.vm, options);
}

function domKey(env, overrides = {}) {
	const type = overrides.type || 'keydown';
	const code = overrides.code || 'Enter';
	const key = overrides.key || 'Enter';
	const keyCode = overrides.keyCode === undefined ? 13 : overrides.keyCode;
	const onCanvas = overrides.onCanvas !== false;
	const target = onCanvas ? env.canvas : env.other;
	const trusted = overrides.isTrusted !== false;
	const event = {
		type,
		code,
		key,
		keyCode,
		which: keyCode,
		isTrusted: trusted,
		repeat: Boolean(overrides.repeat),
		ctrlKey: false, shiftKey: false, altKey: false, metaKey: false,
		defaultPrevented: false,
		timeStamp: performance.now(),
		target,
		composedPath: () => (onCanvas ? [env.window, env.canvas] : [env.window, env.other]),
	};
	env.window.dispatch(type, event);
	if (onCanvas) env.canvas.dispatch(type, event);
	return event;
}

function emscriptenCallback(env, event, overrides = {}) {
	if (!env.emu || typeof env.emu.pushWrapper !== 'function') return;
	env.emu.pushWrapper({
		kind: 'emscripten-key',
		domEvent: event,
		eventType: overrides.eventType || event.type,
		listenerTarget: 'canvas',
		targetIsMountedCanvas: true,
		isTrusted: overrides.isTrusted === undefined ? event.isTrusted : overrides.isTrusted,
		keyCode: event.keyCode,
		which: event.which,
		repeat: event.repeat,
		callbackResult: overrides.callbackResult || 'invoked',
	});
}

function fullNative(env, overrides = {}) {
	const records = [];
	if (overrides.input !== false) {
		records.push({
			type: 1,
			a: overrides.qcode === undefined ? 35 : overrides.qcode,
			b: overrides.mapped === false ? 0 : 1,
			c: 1,
			d: overrides.mapped === false ? 0 : 1,
			timeMs: 1000 + (overrides.offsetMs || 0),
		});
	}
	if (overrides.enqueue !== false) {
		records.push({ type: 2, a: 0x1c, b: 1, c: 0, d: 0, timeMs: 1001 + (overrides.offsetMs || 0) });
	}
	if (overrides.irq !== false) {
		records.push({ type: 3, a: 0x1c, b: 1, c: 0, d: 0, timeMs: 1002 + (overrides.offsetMs || 0) });
	}
	for (const record of records) env.emu.pushRecord(record);
	return records;
}

async function setupSession(t, envOptions = {}, attachOptions = {}) {
	const env = createEnv(envOptions);
	let session = null;
	t.after(async () => {
		try { await session?.detach(); } catch (_) {}
		env.destroy();
	});
	const options = {
		moduleOptions: { keyboard: { armWaitMs: 900, traceMs: 700, matchWindowMs: 500, ...(attachOptions.moduleOptions?.keyboard || {}) } },
		...attachOptions,
	};
	if (attachOptions.moduleOptions) {
		options.moduleOptions = { keyboard: { armWaitMs: 900, traceMs: 700, matchWindowMs: 500, ...(attachOptions.moduleOptions.keyboard || {}) } };
	}
	session = await attach(env, options);
	return { env, session, get session() { return session; } };
}

test('Forge.diagnostics public contract and bundled schemas', async () => {
	assert.equal(typeof diagnostics.attach, 'function');
	assert.equal(typeof diagnostics.listVMs, 'function');
	assert.equal(typeof diagnostics.sessions, 'function');
	assert.equal(typeof diagnostics.registerModule, 'function');
	assert.equal(typeof diagnostics.listModules, 'function');
	assert.deepEqual(diagnostics.schemas, {
		event: 'forge-inspector.event/v1',
		batch: 'forge-inspector.batch/v1',
		finding: 'forge-inspector.finding/v1',
		snapshot: 'forge-inspector.snapshot/v1',
		report: 'forge-inspector.report/v1',
	});
	const modules = diagnostics.listModules();
	assert.ok(modules.some((m) => m.id === 'keyboard' && m.version === '1.0.0'));
	const keyboard = modules.find((m) => m.id === 'keyboard');
	assert.deepEqual(keyboard.actions, ['arm', 'disarm', 'clear']);
	const Err = diagnostics.errors.ForgeDiagnosticsError;
	assert.equal(Forge.errors.ForgeDiagnosticsError, Err);
	assert.ok(new Err('x', 'FORGE_DIAG_TEST') instanceof Forge.errors.ForgeError);
	const error = new Err('bad', 'FORGE_DIAG_TEST', { operation: 'attach', module: 'keyboard', recoverable: false, cause: new Error('root') });
	assert.equal(error.name, 'ForgeDiagnosticsError');
	assert.equal(error.code, 'FORGE_DIAG_TEST');
	assert.equal(error.operation, 'attach');
	assert.equal(error.module, 'keyboard');
	assert.equal(error.recoverable, false);
	assert.ok(error.cause instanceof Error);
});

test('attach validates VM, options and module options with ForgeDiagnosticsError', async (t) => {
	const env = createEnv();
	t.after(() => env.destroy());
	const expectCode = async (promise, code) => {
		await assert.rejects(promise, (error) => {
			assert.ok(error instanceof Forge.errors.ForgeDiagnosticsError, `expected ForgeDiagnosticsError, got ${error}`);
			assert.ok(error instanceof Forge.errors.ForgeError);
			assert.equal(error.code, code, error.message);
			return true;
		});
	};
	await expectCode(diagnostics.attach('vm_missing'), 'FORGE_DIAG_VM_UNKNOWN');
	await expectCode(diagnostics.attach({}), 'FORGE_DIAG_VM_UNKNOWN');
	await expectCode(diagnostics.attach(env.vm, { surprise: true }), 'FORGE_DIAG_INVALID_OPTION');
	await expectCode(diagnostics.attach(env.vm, { modules: ['nope'] }), 'FORGE_DIAG_MODULE_UNKNOWN');
	await expectCode(diagnostics.attach(env.vm, { modules: 'keyboard' }), 'FORGE_DIAG_INVALID_OPTION');
	await expectCode(diagnostics.attach(env.vm, { buffer: { events: 3 } }), 'FORGE_DIAG_INVALID_OPTION');
	await expectCode(diagnostics.attach(env.vm, { buffer: { findings: 0 } }), 'FORGE_DIAG_INVALID_OPTION');
	await expectCode(diagnostics.attach(env.vm, { buffer: { recordBytes: 32 } }), 'FORGE_DIAG_INVALID_OPTION');
	await expectCode(diagnostics.attach(env.vm, { privacy: { text: 'raw' } }), 'FORGE_DIAG_INVALID_OPTION');
	await expectCode(diagnostics.attach(env.vm, { privacy: { extra: true } }), 'FORGE_DIAG_INVALID_OPTION');
	await expectCode(diagnostics.attach(env.vm, { moduleOptions: { keyboard: { profile: 'lite' } } }), 'FORGE_DIAG_INVALID_OPTION');
	await expectCode(diagnostics.attach(env.vm, { moduleOptions: { keyboard: { traceMs: 5 } } }), 'FORGE_DIAG_INVALID_OPTION');
	await expectCode(diagnostics.attach(env.vm, { moduleOptions: { keyboard: { armWaitMs: 0 } } }), 'FORGE_DIAG_INVALID_OPTION');
	await expectCode(diagnostics.attach(env.vm, { moduleOptions: { keyboard: { bogus: 1 } } }), 'FORGE_DIAG_INVALID_OPTION');
	await expectCode(diagnostics.attach(env.vm, { moduleOptions: { other: {} } }), 'FORGE_DIAG_INVALID_OPTION');

	const { env: e2, session } = await setupSession(t);
	await expectCode(session.invoke('missing', 'arm'), 'FORGE_DIAG_MODULE_UNKNOWN');
	await expectCode(session.invoke('keyboard', 'explode'), 'FORGE_DIAG_ACTION_UNSUPPORTED');
	await expectCode(session.invoke('keyboard', 'arm', { traceId: 'bad id!' }), 'FORGE_DIAG_INVALID_OPTION');
	await expectCode(session.invoke('keyboard', 'arm', { waitMs: 0 }), 'FORGE_DIAG_INVALID_OPTION');
	await expectCode(session.invoke('keyboard', 'arm', { traceMs: 99999 }), 'FORGE_DIAG_INVALID_OPTION');
	await expectCode(session.invoke('keyboard', 'arm', { unknown: true }), 'FORGE_DIAG_INVALID_OPTION');
	assert.ok(e2);
});

test('session lifecycle: arm, full trusted keyboard path passes, poll/export/detach', async (t) => {
	const { env, session } = await setupSession(t);
	const vmMeta = diagnostics.listVMs().find((entry) => entry.id === env.vm._vmId);
	assert.equal(vmMeta.name, 'fake-linux');
	assert.equal(vmMeta.state, 'running');
	assert.equal(vmMeta.attachedSessions, 1);
	assert.equal(diagnostics.sessions().some((entry) => entry.id === session.id && entry.vmId === env.vm._vmId), true);

	const status = session.status();
	assert.equal(status.state, 'active');
	assert.equal(status.status, 'ok');
	const module = session.module('keyboard');
	assert.equal(module.status, 'ok');
	assert.equal(module.reasonCode, null);
	assert.deepEqual(module.coverage.map((c) => [c.layer, c.state]), [
		['dom', 'observed'], ['emscripten', 'observed'], ['qemu', 'observed'], ['guest', 'observed'],
	]);
	assert.equal(module.probes.length, 5);

	const armed = await session.invoke('keyboard', 'arm', { traceId: 'pass-trace' });
	assert.equal(armed.ok, true);
	assert.equal(armed.result.armed, true);
	assert.equal(armed.result.traceId, 'pass-trace');

	const down = domKey(env);
	emscriptenCallback(env, down);
	fullNative(env);
	const finding = await waitFor(() => session.findings({ traceId: 'pass-trace' })[0]);
	assert.equal(finding.schema, 'forge-inspector.finding/v1');
	assert.equal(finding.code, 'KEY_PATH_OBSERVED');
	assert.equal(finding.verdict, 'pass');
	assert.deepEqual(finding.incompleteReasons, []);
	assert.equal(finding.downgradedFrom, undefined);
	assert.equal(finding.lastObserved.type, 'keyboard.qemu.ps2');
	assert.equal(finding.firstMissing, null);
	assert.equal(finding.confidence, 'correlated');
	assert.deepEqual(finding.evidence.map((item) => item.type), [
		'keyboard.dom.observed',
		'keyboard.emscripten.callback',
		'keyboard.qemu.input',
		'keyboard.qemu.ps2',
		'keyboard.qemu.ps2',
	]);
	assert.equal(finding.evidence[0].kind, 'observed');
	assert.equal(finding.evidence[1].kind, 'observed');
	assert.equal(finding.evidence[2].kind, 'correlated');
	assert.equal(finding.evidence[3].kind, 'correlated');
	assert.equal(finding.evidence[4].kind, 'correlated');

	const events = session.poll({ traceId: 'pass-trace', limit: 100 });
	assert.equal(events.schema, 'forge-inspector.batch/v1');
	assert.equal(events.sessionId, session.id);
	const byType = (type) => events.events.filter((event) => event.type === type);
	assert.equal(byType('keyboard.dom.observed').length, 2);
	for (const ev of events.events) {
		assert.equal(ev.schema, 'forge-inspector.event/v1');
		assert.equal(ev.sessionId, session.id);
		assert.ok(Number.isInteger(ev.seq));
	}
	const input = byType('keyboard.qemu.input')[0];
	assert.equal(input.data.route, 'sdl2-keyboard');
	assert.equal(input.data.qcode, 'ret');
	assert.equal(input.data.mapped, true);
	assert.equal(input.data.down, true);
	assert.equal(input.data.thread, 'qemu-pthread');
	assert.equal(input.sourceClock, 'qemu.clock');
	assert.equal(input.evidence.kind, 'correlated');
	assert.equal(input.evidence.proof, 'matched-key-time');
	assert.ok(input.evidence.matchedTo);
	const ps2 = byType('keyboard.qemu.ps2');
	assert.deepEqual(ps2.map((ev) => ev.data.stage), ['enqueue', 'irq-raise']);
	assert.equal(ps2[0].data.scancodeSet, 1);
	assert.equal(ps2[0].data.scancode, 0x1c);
	assert.equal(ps2[0].data.irq, 1);
	assert.equal(ps2[0].data.queueLength, 1);
	assert.equal(ps2[1].evidence.proof, 'matched-time');
	// Correlation must reference an event from the same trace and earlier layer.
	const enqueue = ps2[0];
	const irq = ps2[1];
	const prior = events.events.filter((ev) => ev.seq < enqueue.seq).map((ev) => ev.id);
	assert.ok(prior.includes(enqueue.evidence.matchedTo));
	assert.equal(irq.evidence.matchedTo, enqueue.id);

	const snapshot = session.snapshot();
	assert.equal(snapshot.schema, 'forge-inspector.snapshot/v1');
	assert.equal(snapshot.sessionId, session.id);
	assert.equal(snapshot.status.status, 'ok');
	assert.ok(snapshot.events.length >= 7);
	assert.equal(snapshot.findings.length, 1);
	const report = session.export();
	assert.equal(report.schema, 'forge-inspector.report/v1');
	assert.equal(report.session.state, 'active');
	assert.equal(report.privacy.text, 'redact');
	assert.equal(report.modules[0].id, 'keyboard');
	// Returned values are independent clones.
	report.events.length = 0;
	assert.ok(session.export().events.length > 0);

	await session.detach();
	await session.detach(); // idempotent
	assert.equal(diagnostics.sessions().some((entry) => entry.id === session.id), false);
	const vmAfter = diagnostics.listVMs().find((entry) => entry.id === env.vm._vmId);
	assert.equal(vmAfter.attachedSessions, 0);
	assert.throws(() => session.poll(), (error) => error instanceof Forge.errors.ForgeDiagnosticsError && error.code === 'FORGE_DIAG_SESSION_DISPOSED');
	assert.throws(() => session.status(), (error) => error.code === 'FORGE_DIAG_SESSION_DISPOSED');
	const frozenA = session.snapshot();
	const frozenB = session.export();
	assert.equal(frozenA.schema, 'forge-inspector.snapshot/v1');
	assert.equal(frozenB.schema, 'forge-inspector.report/v1');
	assert.equal(frozenB.session.state, 'disposed');
	assert.equal(frozenB.session.detachReason, 'detached');
	frozenB.events.length = 0;
	assert.ok(session.export().events.length > 0);
	// DOM listeners are removed and the native probe is disabled.
	assert.equal(env.window.listenerCount('keydown'), 0);
	assert.equal(env.canvas.listenerCount('keydown'), 0);
	assert.equal(env.emu.enabled, false);
});

test('onEvent delivers asynchronous batches and unsubscribe stops delivery', async (t) => {
	const { session } = await setupSession(t);
	const batches = [];
	const off = session.onEvent((batch) => batches.push(batch), { module: 'keyboard', minSeverity: 'info', limit: 10 });
	assert.equal(typeof off, 'function');
	await session.invoke('keyboard', 'arm', { traceId: 'batch-trace', waitMs: 500 });
	await waitFor(() => batches.length >= 1);
	assert.equal(batches[0].schema, 'forge-inspector.batch/v1');
	assert.equal(batches[0].onEvent, true);
	assert.ok(batches[0].events.every((ev) => ev.module === 'keyboard'));
	assert.ok(batches[0].events.some((ev) => ev.type === 'keyboard.state' && ev.data.phase === 'arm'));
	const countBefore = batches.length;
	off();
	await session.invoke('keyboard', 'disarm');
	await delay(30);
	assert.equal(batches.length, countBefore);
	assert.throws(() => session.onEvent('not-a-function'), (error) => error.code === 'FORGE_DIAG_BAD_REQUEST');
});

test('privacy defaults to redact; literal is explicit opt-in', async (t) => {
	const first = await setupSession(t);
	await first.session.invoke('keyboard', 'arm', { traceId: 'redact-trace', waitMs: 400 });
	domKey(first.env, { code: 'KeyV', key: 'v', keyCode: 86 });
	const redactedBatch = first.session.poll({ traceId: 'redact-trace' });
	const redactedDom = redactedBatch.events.find((ev) => ev.type === 'keyboard.dom.observed' && ev.data.stage === 'window-capture');
	assert.equal(redactedDom.data.key, '[redacted]');
	assert.equal(redactedDom.data.redacted, true);
	assert.equal(redactedDom.data.code, 'KeyV');
	assert.equal(first.session.export().privacy.text, 'redact');
	assert.ok(!JSON.stringify(redactedBatch).includes('"key":"v"'));
	await first.session.detach();

	const second = await setupSession(t, {}, { privacy: { text: 'literal' } });
	await second.session.invoke('keyboard', 'arm', { traceId: 'literal-trace', waitMs: 400 });
	domKey(second.env, { code: 'KeyV', key: 'v', keyCode: 86 });
	const literalBatch = second.session.poll({ traceId: 'literal-trace' });
	const literalDom = literalBatch.events.find((ev) => ev.type === 'keyboard.dom.observed' && ev.data.stage === 'window-capture');
	assert.equal(literalDom.data.key, 'v');
	assert.equal(literalDom.data.redacted, undefined);
	assert.equal(second.session.export().privacy.text, 'literal');
});

test('KEY_DOM_NO_EVENT is inconclusive when the arm window expires', async (t) => {
	const { env, session } = await setupSession(t, {}, { moduleOptions: { keyboard: { armWaitMs: 30, traceMs: 100 } } });
	await session.invoke('keyboard', 'arm', { traceId: 'no-dom' });
	const finding = await waitFor(() => session.findings({ traceId: 'no-dom' })[0]);
	assert.equal(finding.code, 'KEY_DOM_NO_EVENT');
	assert.equal(finding.verdict, 'inconclusive');
	assert.ok(finding.incompleteReasons.includes('NO_DOM_EVENT'));
	assert.equal(finding.firstMissing.layer, 'dom');
	assert.equal(session.module('keyboard').status, 'ok');
	assert.equal(env.emu.enabled, true);
});

test('KEY_DOM_TARGET_OUTSIDE_CANVAS is a trusted-prefix fail without downgrade', async (t) => {
	const { env, session } = await setupSession(t);
	await session.invoke('keyboard', 'arm', { traceId: 'outside' });
	domKey(env, { onCanvas: false });
	const finding = await waitFor(() => session.findings({ traceId: 'outside' })[0]);
	assert.equal(finding.code, 'KEY_DOM_TARGET_OUTSIDE_CANVAS');
	assert.equal(finding.verdict, 'fail');
	assert.equal(finding.downgradedFrom, undefined);
	assert.deepEqual(finding.incompleteReasons, []);
	assert.equal(finding.firstMissing.layer, 'dom');
	assert.equal(finding.lastObserved.type, 'keyboard.dom.observed');
	assert.equal(session.module('keyboard').status, 'ok');
	assert.equal(session.module('keyboard').reasonCode, null);
	const ev = session.poll({ traceId: 'outside' }).events.find((e) => e.type === 'keyboard.dom.observed');
	assert.equal(ev.data.inCanvasPath, false);
});

test('KEY_EMSCRIPTEN_NOT_CALLED is a fail only while the Emscripten probe is active', async (t) => {
	const { env, session } = await setupSession(t);
	await session.invoke('keyboard', 'arm', { traceId: 'no-em' });
	domKey(env); // trusted DOM keydown reaches the canvas, no Emscripten hook call
	const finding = await waitFor(() => session.findings({ traceId: 'no-em' })[0]);
	assert.equal(finding.code, 'KEY_EMSCRIPTEN_NOT_CALLED');
	assert.equal(finding.verdict, 'fail');
	assert.equal(finding.downgradedFrom, undefined);
	assert.equal(finding.firstMissing.layer, 'emscripten');
	assert.equal(session.module('keyboard').status, 'ok');
});

test('synthetic DOM input never starts a trusted trace', async (t) => {
	const { env, session } = await setupSession(t, {}, { moduleOptions: { keyboard: { armWaitMs: 40, traceMs: 100 } } });
	await session.invoke('keyboard', 'arm', { traceId: 'synthetic' });
	const fake = domKey(env, { isTrusted: false });
	emscriptenCallback(env, fake, { isTrusted: false });
	const finding = await waitFor(() => session.findings({ traceId: 'synthetic' })[0]);
	assert.equal(finding.code, 'KEY_DOM_NO_EVENT');
	assert.equal(finding.verdict, 'inconclusive');
	const dom = session.poll({ module: 'keyboard', limit: 100 }).events.filter((e) => e.type === 'keyboard.dom.observed');
	assert.ok(dom.length >= 1);
	assert.equal(dom[0].data.synthetic, true);
	assert.equal(dom[0].data.isTrusted, false);
	for (const entry of dom) assert.equal(entry.severity, 'warn');
});

test('KEY_QEMU_INPUT_NOT_OBSERVED is a fail when native probe is active but no input record arrives', async (t) => {
	const { env, session } = await setupSession(t, {}, { moduleOptions: { keyboard: { armWaitMs: 500, traceMs: 45 } } });
	await session.invoke('keyboard', 'arm', { traceId: 'no-input' });
	const event = domKey(env);
	emscriptenCallback(env, event);
	const finding = await waitFor(() => session.findings({ traceId: 'no-input' })[0]);
	assert.equal(finding.code, 'KEY_QEMU_INPUT_NOT_OBSERVED');
	assert.equal(finding.verdict, 'fail');
	assert.equal(finding.downgradedFrom, undefined);
	assert.equal(finding.firstMissing.layer, 'qemu');
	assert.equal(session.module('keyboard').status, 'ok');
});

test('KEY_QEMU_UNMAPPED is a fail at the QEMU stage', async (t) => {
	const { env, session } = await setupSession(t);
	await session.invoke('keyboard', 'arm', { traceId: 'unmapped' });
	const event = domKey(env);
	emscriptenCallback(env, event);
	fullNative(env, { qcode: 0, mapped: false });
	const finding = await waitFor(() => session.findings({ traceId: 'unmapped' })[0]);
	assert.equal(finding.code, 'KEY_QEMU_UNMAPPED');
	assert.equal(finding.verdict, 'fail');
	assert.equal(finding.downgradedFrom, undefined);
	assert.equal(finding.lastObserved.type, 'keyboard.qemu.input');
	const input = session.poll({ traceId: 'unmapped' }).events.find((e) => e.type === 'keyboard.qemu.input');
	assert.equal(input.data.mapped, false);
	assert.equal(input.data.qcode, null);
});

test('KEY_PS2_NOT_ENQUEUED and KEY_PS2_IRQ_NOT_RAISED fail at the PS/2 boundary', async (t) => {
	const absent = await setupSession(t, {}, { moduleOptions: { keyboard: { armWaitMs: 500, traceMs: 320 } } });
	await absent.session.invoke('keyboard', 'arm', { traceId: 'no-enqueue' });
	let event = domKey(absent.env);
	emscriptenCallback(absent.env, event);
	fullNative(absent.env, { enqueue: false, irq: false });
	const noEnqueue = await waitFor(() => absent.session.findings({ traceId: 'no-enqueue' })[0]);
	assert.equal(noEnqueue.code, 'KEY_PS2_NOT_ENQUEUED');
	assert.equal(noEnqueue.verdict, 'fail');
	assert.equal(noEnqueue.downgradedFrom, undefined);
	assert.equal(absent.session.module('keyboard').status, 'ok');

	const noIrq = await setupSession(t, {}, { moduleOptions: { keyboard: { armWaitMs: 500, traceMs: 320 } } });
	await noIrq.session.invoke('keyboard', 'arm', { traceId: 'no-irq' });
	event = domKey(noIrq.env);
	emscriptenCallback(noIrq.env, event);
	fullNative(noIrq.env, { irq: false });
	const missingIrq = await waitFor(() => noIrq.session.findings({ traceId: 'no-irq' })[0]);
	assert.equal(missingIrq.code, 'KEY_PS2_IRQ_NOT_RAISED');
	assert.equal(missingIrq.verdict, 'fail');
	assert.equal(missingIrq.downgradedFrom, undefined);
	assert.equal(missingIrq.lastObserved.type, 'keyboard.qemu.ps2');
	assert.equal(noIrq.session.module('keyboard').status, 'ok');
});

test('stock QEMU without the native probe is unsupported and never pass/fail', async (t) => {
	const { env, session } = await setupSession(t, { emulatorOptions: { native: false, nativeReason: 'EXPORT_MISSING' } },
		{ moduleOptions: { keyboard: { armWaitMs: 500, traceMs: 45 } } });
	const status = session.status();
	assert.equal(status.status, 'unsupported');
	const module = session.module('keyboard');
	assert.equal(module.status, 'unsupported');
	assert.equal(module.reasonCode, 'QEMU_PROBE_UNAVAILABLE');
	const coverage = Object.fromEntries(module.coverage.map((c) => [c.layer, c]));
	assert.equal(coverage.dom.state, 'observed');
	assert.equal(coverage.emscripten.state, 'observed');
	assert.equal(coverage.qemu.state, 'unavailable');
	assert.equal(coverage.qemu.detail, 'EXPORT_MISSING');

	await session.invoke('keyboard', 'arm', { traceId: 'stock-trace' });
	const event = domKey(env);
	emscriptenCallback(env, event);
	const finding = await waitFor(() => session.findings({ traceId: 'stock-trace' })[0]);
	assert.equal(finding.code, 'KEY_INSTRUMENTATION_INCOMPLETE');
	assert.equal(finding.verdict, 'inconclusive');
	assert.ok(finding.incompleteReasons.includes('QEMU_PROBE_UNAVAILABLE'));
	assert.equal(finding.downgradedFrom, undefined);
	assert.notEqual(finding.verdict, 'pass');
	assert.notEqual(finding.verdict, 'fail');
	// The stale trace timer must not turn a completed trace into anything else.
	await delay(70);
	assert.equal(session.findings({ traceId: 'stock-trace' }).length, 1);
});

test('missing DOM or Emscripten layer reports the precise unsupported reason', async (t) => {
	const noDom = createEnv({ dom: false });
	t.after(() => noDom.destroy());
	const noDomSession = await attach(noDom, { moduleOptions: { keyboard: { armWaitMs: 100, traceMs: 100 } } });
	t.after(async () => { try { await noDomSession.detach(); } catch (_) {} });
	assert.equal(noDomSession.status().status, 'unsupported');
	assert.equal(noDomSession.module('keyboard').reasonCode, 'DOM_PROBE_UNAVAILABLE');
	await noDomSession.detach();

	const noHook = await setupSession(t, { emulatorOptions: { hook: false } },
		{ moduleOptions: { keyboard: { armWaitMs: 500, traceMs: 45 } } });
	assert.equal(noHook.session.status().status, 'unsupported');
	assert.equal(noHook.session.module('keyboard').reasonCode, 'EMSCRIPTEN_PROBE_UNAVAILABLE');
	await noHook.session.invoke('keyboard', 'arm', { traceId: 'no-hook' });
	domKey(noHook.env);
	const finding = await waitFor(() => noHook.session.findings({ traceId: 'no-hook' })[0]);
	assert.equal(finding.code, 'KEY_INSTRUMENTATION_INCOMPLETE');
	assert.equal(finding.verdict, 'inconclusive');
	assert.ok(finding.incompleteReasons.includes('EMSCRIPTEN_PROBE_UNAVAILABLE'));
});

test('guest echo: missing echo is inconclusive; matched literal echo is correlated evidence', async (t) => {
	const missing = await setupSession(t, {}, {
		privacy: { text: 'literal' },
		moduleOptions: { keyboard: { armWaitMs: 500, traceMs: 180 } },
	});
	await missing.session.invoke('keyboard', 'arm', { traceId: 'echo-missing', expectedText: 'PM_OK', waitMs: 100 });
	let event = domKey(missing.env);
	emscriptenCallback(missing.env, event);
	fullNative(missing.env);
	const findings = await waitFor(() => {
		const list = missing.session.findings({ traceId: 'echo-missing' });
		return list.length >= 2 ? list : null;
	});
	const pass = findings.find((f) => f.code === 'KEY_PATH_OBSERVED');
	const missingEcho = findings.find((f) => f.code === 'KEY_GUEST_ECHO_MISSING');
	assert.equal(pass.verdict, 'pass');
	assert.equal(missingEcho.verdict, 'inconclusive');
	assert.ok(missingEcho.incompleteReasons.includes('GUEST_ECHO_NOT_OBSERVED'));
	assert.equal(missing.session.findings({ traceId: 'echo-missing', verdict: 'fail' }).length, 0);

	const matched = await setupSession(t, {}, {
		privacy: { text: 'literal' },
		moduleOptions: { keyboard: { armWaitMs: 500, traceMs: 400 } },
	});
	await matched.session.invoke('keyboard', 'arm', { traceId: 'echo-match', expectedText: 'PM_OK' });
	event = domKey(matched.env);
	emscriptenCallback(matched.env, event);
	matched.env.emitSerial('boot\r\nPM_OK\r\n');
	fullNative(matched.env);
	const matchedFinding = await waitFor(() => matched.session.findings({ traceId: 'echo-match', verdict: 'pass' })[0]);
	assert.equal(matchedFinding.code, 'KEY_PATH_OBSERVED');
	const batch = matched.session.poll({ traceId: 'echo-match' });
	const guest = batch.events.filter((ev) => ev.type === 'keyboard.guest.evidence');
	assert.equal(guest.length, 1);
	assert.equal(guest[0].evidence.kind, 'correlated');
	assert.equal(guest[0].evidence.proof, 'matched-time');
	assert.equal(guest[0].data.kind, 'serial-echo');
	assert.equal(guest[0].data.matchedExpected, true);
	assert.equal(guest[0].data.redacted, false);
});

test('expectedText under redacted privacy ends inconclusive with REDACTED_INPUT', async (t) => {
	const { env, session } = await setupSession(t, {}, {
		moduleOptions: { keyboard: { armWaitMs: 500, traceMs: 400 } },
	});
	await session.invoke('keyboard', 'arm', { traceId: 'redacted-input', expectedText: 'SECRET' });
	const event = domKey(env);
	emscriptenCallback(env, event);
	env.emitSerial('SECRET');
	fullNative(env);
	const finding = await waitFor(() => session.findings({ traceId: 'redacted-input' })[0]);
	assert.equal(finding.code, 'KEY_INSTRUMENTATION_INCOMPLETE');
	assert.equal(finding.verdict, 'inconclusive');
	assert.ok(finding.incompleteReasons.includes('REDACTED_INPUT'));
	assert.equal(finding.downgradedFrom, undefined);
	const guest = session.poll({ traceId: 'redacted-input' }).events.filter((ev) => ev.type === 'keyboard.guest.evidence');
	assert.equal(guest.length, 0);
});

test('sendText/PTY serial traffic is never keyboard evidence', async (t) => {
	const { env, session } = await setupSession(t);
	env.emitSerial('ver\r');
	env.emitSerial('ver\r\n');
	await delay(20);
	const batch = session.poll({ limit: 100 });
	const keyboardEvidenceTypes = new Set([
		'keyboard.dom.observed', 'keyboard.emscripten.callback',
		'keyboard.qemu.input', 'keyboard.qemu.ps2', 'keyboard.guest.evidence',
	]);
	assert.equal(batch.events.some((ev) => keyboardEvidenceTypes.has(ev.type)), false);
	assert.equal(session.findings().length, 0);
	// Arming without a trusted DOM event still only times out as inconclusive.
	await session.invoke('keyboard', 'arm', { traceId: 'pty-not-key', waitMs: 35 });
	env.emitSerial('x');
	const finding = await waitFor(() => session.findings({ traceId: 'pty-not-key' })[0]);
	assert.equal(finding.code, 'KEY_DOM_NO_EVENT');
	assert.equal(finding.verdict, 'inconclusive');
});

test('late native event supersedes the earlier finding without rewriting it', async (t) => {
	const { env, session } = await setupSession(t, {}, { moduleOptions: { keyboard: { armWaitMs: 900, traceMs: 45 } } });
	await session.invoke('keyboard', 'arm', { traceId: 'late-trace' });
	const event = domKey(env);
	emscriptenCallback(env, event);
	const first = await waitFor(() => session.findings({ traceId: 'late-trace' })[0]);
	assert.equal(first.code, 'KEY_QEMU_INPUT_NOT_OBSERVED');
	assert.equal(first.verdict, 'fail');
	assert.equal(first.supersedes, undefined);
	fullNative(env);
	const late = await waitFor(() => session.findings({ traceId: 'late-trace' })[1]);
	assert.equal(late.code, 'KEY_INSTRUMENTATION_INCOMPLETE');
	assert.equal(late.verdict, 'inconclusive');
	assert.equal(late.supersedes, first.id);
	assert.ok(late.incompleteReasons.includes('LATE_EVENT'));
	const all = session.findings({ traceId: 'late-trace' });
	assert.equal(all[0].id, first.id);
	assert.equal(all[0].verdict, 'fail');
	assert.equal(all[0].incompleteReasons.includes('LATE_EVENT'), false);
});

test('native dropped records invalidate the trace and downgrade pass to warn', async (t) => {
	const { env, session } = await setupSession(t);
	await session.invoke('keyboard', 'arm', { traceId: 'native-overflow' });
	const event = domKey(env);
	emscriptenCallback(env, event);
	env.emu.setDropped(3);
	fullNative(env);
	const finding = await waitFor(() => session.findings({ traceId: 'native-overflow' })[0]);
	assert.equal(finding.code, 'KEY_PATH_OBSERVED');
	assert.equal(finding.verdict, 'inconclusive');
	assert.equal(finding.downgradedFrom, 'pass');
	assert.ok(finding.incompleteReasons.includes('BUFFER_OVERFLOW'));
	assert.equal(session.status().status, 'warn');
	assert.equal(session.module('keyboard').status, 'warn');
	assert.equal(session.module('keyboard').reasonCode, 'EVENT_RING_OVERFLOW');
	assert.equal(session.export().dropped.native, 3);
});

test('JS event ring overflow reports gaps and invalidates affected traces', async (t) => {
	const { env, session } = await setupSession(t, {}, { buffer: { events: 4, findings: 8 } });
	await session.invoke('keyboard', 'arm', { traceId: 'js-overflow' });
	const event = domKey(env);
	emscriptenCallback(env, event);
	fullNative(env);
	const finding = await waitFor(() => session.findings({ traceId: 'js-overflow' })[0]);
	assert.equal(finding.verdict, 'inconclusive');
	assert.equal(finding.downgradedFrom, 'pass');
	assert.ok(finding.incompleteReasons.includes('BUFFER_OVERFLOW'));
	assert.equal(session.status().status, 'warn');
	assert.ok(session.status().dropped.events >= 1);
	const gapBatch = session.poll({ after: 0, limit: 100 });
	assert.equal(gapBatch.overflow, true);
	assert.ok(gapBatch.gap.from >= 1);
	assert.ok(gapBatch.gap.to >= gapBatch.gap.from);
	assert.equal(gapBatch.dropped.total >= 1, true);
	assert.equal(session.module('keyboard').reasonCode, 'EVENT_RING_OVERFLOW');
});

test('custom modules go through registerModule and Core evidence validation', async (t) => {
	const id = 'demo-test';
	diagnostics.registerModule({
		apiVersion: 1,
		id,
		version: '1.0.0',
		title: 'Demo diagnostics module',
		description: 'Test-only module',
		requires: [],
		optional: [],
		actions: ['ping'],
		validateOptions(raw) {
			return { ...raw };
		},
		setup(ctx) {
			ctx.registerProbe({ id: `${id}.probe`, version: '1.0.0', layer: 'dom', kind: 'test-probe' });
			return {
				start() {
					ctx.setCoverage('dom', 'observed', 'test probe active');
					ctx.setStatus({ status: 'ok', reasonCode: null, summary: 'demo ready' });
				},
				invoke(action, params) {
					if (action === 'ping') return { pong: params.value ?? null };
					throw new Error('unreachable');
				},
				dispose() {},
			};
		},
	});
	assert.ok(diagnostics.listModules().some((m) => m.id === id));
	assert.throws(() => diagnostics.registerModule({ apiVersion: 1, id, version: '1.0.0', title: 'Duplicate', setup() { return {}; } }),
		(error) => error.code === 'FORGE_DIAG_MODULE_DUPLICATE');
	assert.throws(() => diagnostics.registerModule({ apiVersion: 2, id: 'bad-api', version: '1.0.0', title: 'x', setup() { return {}; } }),
		(error) => error.code === 'FORGE_DIAG_BAD_MODULE');
	assert.throws(() => diagnostics.registerModule({ apiVersion: 1, id: 'core', version: '1.0.0', title: 'x', setup() { return {}; } }),
		(error) => error.code === 'FORGE_DIAG_BAD_MODULE');

	const env = createEnv();
	let session = null;
	t.after(async () => {
		try { await session?.detach(); } catch (_) {}
		env.destroy();
	});
	session = await attach(env, { modules: [id], moduleOptions: { [id]: { flag: true } } });
	const status = session.status();
	assert.equal(status.status, 'ok');
	assert.equal(status.modules[0].id, id);
	assert.equal(status.modules[0].probes[0].id, `${id}.probe`);
	const result = await session.invoke(id, 'ping', { value: 'hello' });
	assert.deepEqual(result, { ok: true, moduleId: id, action: 'ping', result: { pong: 'hello' } });
});

test('Core downgrades unverifiable module findings and degrades module health', async (t) => {
	const id = 'forge-enforcement-test';
	const probe = `${id}.probe@1.0.0`;
	diagnostics.registerModule({
		apiVersion: 1,
		id,
		version: '1.0.0',
		title: 'Enforcement test module',
		description: 'Attempts findings that Core must downgrade',
		requires: [],
		optional: [],
		actions: ['forge'],
		setup(ctx) {
			ctx.registerProbe({ id: `${id}.probe`, version: '1.0.0', layer: 'dom', kind: 'test-probe' });
			return {
				start() {
					ctx.setCoverage('dom', 'observed', 'test probe active');
					ctx.setStatus({ status: 'ok', reasonCode: null, summary: 'ready' });
				},
				invoke(action) {
					if (action !== 'forge') return null;
					const passEvent = ctx.emit({
						type: 'audit.sample', layer: 'dom', severity: 'info',
						traceId: 'audit-pass',
						evidence: { kind: 'observed', probe, proof: 'direct', matchedTo: null },
						data: { value: 1 },
					});
					const forgedPass = ctx.addFinding({
						code: 'AUDIT_FORGED_PASS', verdict: 'pass', summary: 'claims pass from inferred confidence',
						traceId: 'audit-pass', lastObserved: null, firstMissing: null,
						confidence: 'inferred',
						evidence: [{ eventId: passEvent.id, layer: 'dom', type: 'audit.sample', seq: passEvent.seq, traceStep: 1, kind: 'observed', probe }],
						incompleteReasons: [],
					});
					const forgedFail = ctx.addFinding({
						code: 'AUDIT_FORGED_FAIL', verdict: 'fail', summary: 'claims fail without evidence',
						traceId: 'audit-fail', lastObserved: null, firstMissing: null,
						confidence: 'observed', evidence: [], incompleteReasons: [],
					});
					return { forgedPass, forgedFail };
				},
				dispose() {},
			};
		},
	});
	const env = createEnv();
	let session = null;
	t.after(async () => {
		try { await session?.detach(); } catch (_) {}
		env.destroy();
	});
	session = await attach(env, { modules: [id] });
	const result = await session.invoke(id, 'forge');
	assert.equal(result.ok, true);
	assert.equal(result.result.forgedPass.verdict, 'inconclusive');
	assert.ok(result.result.forgedPass.incompleteReasons.includes('VERDICT_UNVERIFIED'));
	assert.equal(result.result.forgedFail.verdict, 'inconclusive');
	assert.ok(result.result.forgedFail.incompleteReasons.includes('MISSING_LAST_OBSERVED'));
	assert.ok(result.result.forgedFail.incompleteReasons.includes('MISSING_FIRST_MISSING'));
	assert.equal(session.status().status, 'warn');
	assert.equal(session.module(id).status, 'warn');
	assert.equal(session.module(id).reasonCode, 'FINDING_DOWNGRADED');
});

test('DevTools bootstrap init auto-detects window.demoVm or registry without loading WASM', async (t) => {
	const code = await fs.readFile(path.join(ROOT, 'devtools.js'), 'utf8');
	assert.equal(/_forgen_inspector_info|\.wasm|WebSocket|EventSource|XMLHttpRequest/.test(code), false, 'devtools.js must stay static and WASM-free');

	const env = createEnv();
	let demoSession = null;
	let registrySession = null;
	let fetchCalls = 0;
	const originalFetch = globalThis.fetch;
	const originalForge = globalThis.Forge;
	globalThis.fetch = () => {
		fetchCalls += 1;
		throw new Error('devtools.js must not fetch');
	};
	globalThis.Forge = Forge;
	delete globalThis.demoVm;
	t.after(async () => {
		try { await demoSession?.detach(); } catch (_) {}
		try { await registrySession?.detach(); } catch (_) {}
		env.destroy();
		globalThis.fetch = originalFetch;
		if (originalForge === undefined) delete globalThis.Forge;
		else globalThis.Forge = originalForge;
		delete globalThis.demoVm;
		delete globalThis.forgeTools;
	});

	const loadDevtools = () => {
		vm.runInThisContext(code, { filename: 'devtools.js' });
		return globalThis.forgeTools;
	};

	// 1) window.demoVm is preferred and the convenience helpers are available.
	globalThis.demoVm = env.vm;
	let tools = loadDevtools();
	assert.equal(tools.version, '1.1.0');
	assert.equal(tools.source, 'https://forge.launchpage.pl/devtools.js');
	const detected = tools.detect();
	assert.equal(detected.hasDemoVm, true);
	assert.equal(detected.demoVmRegistered, true);
	assert.ok(detected.modules.includes('keyboard'));
	assert.ok(detected.vms.some((v) => v.id === env.vm._vmId));
	demoSession = await tools.init();
	assert.equal(demoSession.vmId, env.vm._vmId);
	assert.equal(demoSession.toolsVersion, '1.1.0');
	assert.equal(demoSession.forge, Forge);
	assert.equal(fetchCalls, 0, 'init must not fetch anything');
	assert.equal(typeof demoSession.arm, 'function');
	assert.equal(typeof demoSession.disarm, 'function');
	assert.equal(typeof demoSession.clear, 'function');
	assert.equal(typeof demoSession.printStatus, 'function');
	assert.equal(tools.lastSession, demoSession);
	const armed = await demoSession.arm({ traceId: 'devtools-arm', waitMs: 400 });
	assert.equal(armed.ok, true);
	assert.equal(armed.result.traceId, 'devtools-arm');
	await demoSession.disarm();
	await demoSession.detach();
	demoSession = null;

	// 2) Without window.demoVm, the single registered VM is selected.
	delete globalThis.demoVm;
	registrySession = await tools.init({ privacy: { text: 'literal' } });
	assert.equal(registrySession.vmId, env.vm._vmId);
	assert.equal(registrySession.export().privacy.text, 'literal');
	await registrySession.detach();
	registrySession = null;

	// 3) No live VM -> helpful error, no attach.
	env.destroy();
	delete globalThis.demoVm;
	await assert.rejects(tools.init(), /no live Forge VM|not a live ForgeVM|unknown VM/);
	// 4) Missing window.Forge -> helpful error.
	delete globalThis.Forge;
	globalThis.demoVm = env.vm;
	tools = loadDevtools();
	await assert.rejects(tools.init(), /window\.Forge is not loaded/);
	globalThis.Forge = Forge;
	delete globalThis.demoVm;
});

test('build-sdk bundles Inspector into the legacy 1.x output', async () => {
	const name = 'forge.legacy.js';
	const text = await fs.readFile(path.join(ROOT, 'dist', name), 'utf8');
	assert.ok(text.includes('createForgeDiagnostics'), `${name} must bundle inspector-core.js`);
	assert.ok(text.includes('registerForgeKeyboardInspector'), `${name} must bundle inspector-keyboard.js`);
	assert.equal(typeof (await import(pathToFileURL(path.join(ROOT, 'dist', name)).href)).default.diagnostics.attach, 'function');
});

test('native probe ABI source and build script wiring are present', async () => {
	const header = await fs.readFile(path.join(ROOT, 'scripts/qemu-inspector/forge-inspector.h'), 'utf8');
	const source = await fs.readFile(path.join(ROOT, 'scripts/qemu-inspector/forge-inspector.c'), 'utf8');
	const script = await fs.readFile(path.join(ROOT, 'scripts/fetch-qemu-assets.sh'), 'utf8');
	assert.match(header, /FORGE_INSPECTOR_MAGIC\s+0x504E4946u/);
	assert.match(header, /FORGE_INSPECTOR_ABI_VERSION\s+1u/);
	assert.match(header, /recordSize.*64|RECORD_SIZE.*64/);
	assert.match(source, /forgen_inspector_info/);
	assert.match(source, /EMSCRIPTEN_KEEPALIVE/);
	assert.match(script, /QEMU_WASM_INSPECTOR=/);
	assert.match(script, /FORGE_INSPECTOR=1/);
	assert.match(script, /FORGE_INSPECTOR_EMSCRIPTEN_HOOK=1/);
	assert.match(script, /forgenInspectorOnKey/);
	assert.match(script, /forgenInspectorHookReady/);
	assert.match(script, /library_sdl\.js/);
	assert.match(script, /QEMU_WASM_INSPECTOR_SDL2_HOOK/);
	assert.match(script, /receiveEvent/);
	assert.match(script, /inspector-provenance\.json/);
});

