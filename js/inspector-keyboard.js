// Forge Inspector - Keyboard module (DOM -> Emscripten/SDL -> QEMU/PS2/IRQ -> guest).
//
// Concatenated into the public SDK after js/inspector-core.js. This module
// never touches VM state, never invokes WASM exports from requestAnimationFrame
// or QEMU's pthread, and never treats sendText()/PTY input as keyboard evidence.

const FORGE_KEYBOARD_QKEYCODES = Object.freeze([
	'unmapped', 'shift', 'shift_r', 'alt', 'alt_r', 'ctrl', 'ctrl_r', 'menu',
	'esc', '1', '2', '3', '4', '5', '6', '7', '8', '9', '0', 'minus', 'equal',
	'backspace', 'tab', 'q', 'w', 'e', 'r', 't', 'y', 'u', 'i', 'o', 'p',
	'bracket_left', 'bracket_right', 'ret', 'a', 's', 'd', 'f', 'g', 'h', 'j',
	'k', 'l', 'semicolon', 'apostrophe', 'grave_accent', 'backslash', 'z', 'x',
	'c', 'v', 'b', 'n', 'm', 'comma', 'dot', 'slash', 'asterisk', 'spc',
	'caps_lock', 'f1', 'f2', 'f3', 'f4', 'f5', 'f6', 'f7', 'f8', 'f9', 'f10',
	'num_lock', 'scroll_lock', 'kp_divide', 'kp_multiply', 'kp_subtract',
	'kp_add', 'kp_enter', 'kp_decimal', 'sysrq', 'kp_0', 'kp_1', 'kp_2', 'kp_3',
	'kp_4', 'kp_5', 'kp_6', 'kp_7', 'kp_8', 'kp_9', 'less', 'f11', 'f12',
	'print', 'home', 'pgup', 'pgdn', 'end', 'left', 'up', 'down', 'right',
	'insert', 'delete', 'stop', 'again', 'props', 'undo', 'front', 'copy',
	'open', 'paste', 'find', 'cut', 'lf', 'help', 'meta_l', 'meta_r', 'compose',
	'pause', 'ro', 'hiragana', 'henkan', 'yen', 'muhenkan', 'katakanahiragana',
	'kp_comma', 'kp_equals', 'power', 'sleep', 'wake', 'audionext', 'audioprev',
	'audiostop', 'audioplay', 'audiomute', 'volumeup', 'volumedown',
	'mediaselect', 'mail', 'calculator', 'computer', 'ac_home', 'ac_back',
	'ac_forward', 'ac_refresh', 'ac_bookmarks', 'lang1', 'lang2', 'f13', 'f14',
	'f15', 'f16', 'f17', 'f18', 'f19', 'f20', 'f21', 'f22', 'f23', 'f24',
]);

const FORGE_KEYBOARD_QCODE_FROM_CODE = Object.freeze({
	KeyA: 'a', KeyB: 'b', KeyC: 'c', KeyD: 'd', KeyE: 'e', KeyF: 'f', KeyG: 'g',
	KeyH: 'h', KeyI: 'i', KeyJ: 'j', KeyK: 'k', KeyL: 'l', KeyM: 'm', KeyN: 'n',
	KeyO: 'o', KeyP: 'p', KeyQ: 'q', KeyR: 'r', KeyS: 's', KeyT: 't', KeyU: 'u',
	KeyV: 'v', KeyW: 'w', KeyX: 'x', KeyY: 'y', KeyZ: 'z',
	Digit0: '0', Digit1: '1', Digit2: '2', Digit3: '3', Digit4: '4', Digit5: '5',
	Digit6: '6', Digit7: '7', Digit8: '8', Digit9: '9',
	Space: 'spc', Enter: 'ret', NumpadEnter: 'kp_enter', Backspace: 'backspace',
	Tab: 'tab', Escape: 'esc', CapsLock: 'caps_lock', Minus: 'minus', Equal: 'equal',
	BracketLeft: 'bracket_left', BracketRight: 'bracket_right', Backslash: 'backslash',
	Semicolon: 'semicolon', Quote: 'apostrophe', Backquote: 'grave_accent',
	Comma: 'comma', Period: 'dot', Slash: 'slash', ShiftLeft: 'shift', ShiftRight: 'shift_r',
	ControlLeft: 'ctrl', ControlRight: 'ctrl_r', AltLeft: 'alt', AltRight: 'alt_r',
	MetaLeft: 'meta_l', MetaRight: 'meta_r', ArrowLeft: 'left', ArrowUp: 'up',
	ArrowDown: 'down', ArrowRight: 'right', Insert: 'insert', Delete: 'delete',
	Home: 'home', End: 'end', PageUp: 'pgup', PageDown: 'pgdn',
	F1: 'f1', F2: 'f2', F3: 'f3', F4: 'f4', F5: 'f5', F6: 'f6', F7: 'f7', F8: 'f8',
	F9: 'f9', F10: 'f10', F11: 'f11', F12: 'f12', Pause: 'pause', PrintScreen: 'print',
});

const FORGE_KEYBOARD_DEFAULT_MATCH_MS = 1000;

function registerForgeKeyboardInspector(diagnostics) {
	'use strict';
	const domProbe = { id: 'keyboard.dom.window-capture', version: '1.0.0', layer: 'dom', kind: 'dom-listener' };
	const canvasProbe = { id: 'keyboard.dom.canvas-target', version: '1.0.0', layer: 'dom', kind: 'dom-listener' };
	const emscriptenProbe = { id: 'keyboard.emscripten.html5-key-callback', version: '1.0.0', layer: 'emscripten', kind: 'emscripten-hook' };
	const qemuProbe = { id: 'keyboard.qemu.native-probe', version: '1.0.0', layer: 'qemu', kind: 'wasm-shared-ring' };
	const guestProbe = { id: 'keyboard.guest.correlated', version: '1.0.0', layer: 'guest', kind: 'serial-framebuffer-diff' };
	const probeRef = (probe) => `${probe.id}@${probe.version}`;
	const DOM_PROBE = probeRef(domProbe);
	const CANVAS_PROBE = probeRef(canvasProbe);
	const EMSCRIPTEN_PROBE = probeRef(emscriptenProbe);
	const QEMU_PROBE = probeRef(qemuProbe);
	const GUEST_PROBE = probeRef(guestProbe);

	function monotonicNow() {
		if (typeof performance !== 'undefined' && typeof performance.now === 'function') return performance.now();
		return Date.now();
	}

	function randomTraceId() {
		let text = '';
		try {
			const bytes = new Uint8Array(8);
			if (typeof crypto !== 'undefined' && typeof crypto.getRandomValues === 'function') crypto.getRandomValues(bytes);
			else for (let i = 0; i < bytes.length; i++) bytes[i] = Math.floor(Math.random() * 256);
			for (const byte of bytes) text += byte.toString(16).padStart(2, '0');
		} catch (_) {
			text = Math.random().toString(16).slice(2).padEnd(16, '0').slice(0, 16);
		}
		return `kt_${text}`;
	}

	function targetDescriptor(target) {
		if (!target) return { tag: 'unknown', id: '', isCanvas: false };
		const tag = String(target.tagName || target.nodeName || target.constructor?.name || 'unknown').toLowerCase().slice(0, 32);
		const id = typeof target.id === 'string' ? target.id.slice(0, 64) : '';
		return { tag, id, isCanvas: tag === 'canvas' };
	}

	function headerOf(meta) {
		if (!meta) return null;
		return { layer: meta.layer, eventId: meta.eventId, type: meta.type, seq: meta.seq };
	}

	function validateKeyboardOptions(raw) {
		if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
			throw new Error('keyboard options must be an object');
		}
		const allowed = ['profile', 'armWaitMs', 'traceMs', 'matchWindowMs'];
		for (const key of Object.keys(raw)) {
			if (!allowed.includes(key)) throw new Error(`unknown keyboard option '${key}'`);
		}
		const profile = raw.profile === undefined ? 'full' : raw.profile;
		if (profile !== 'full') throw new Error("keyboard profile must be 'full'");
		const armWaitMs = raw.armWaitMs === undefined ? 15000 : raw.armWaitMs;
		const traceMs = raw.traceMs === undefined ? 1500 : raw.traceMs;
		const matchWindowMs = raw.matchWindowMs === undefined ? FORGE_KEYBOARD_DEFAULT_MATCH_MS : raw.matchWindowMs;
		for (const [name, value, min, max] of [
			['armWaitMs', armWaitMs, 1, 120000],
			['traceMs', traceMs, 20, 10000],
			['matchWindowMs', matchWindowMs, 10, 10000],
		]) {
			if (!Number.isInteger(value) || value < min || value > max) {
				throw new Error(`keyboard ${name} must be an integer in ${min}..${max}`);
			}
		}
		return { profile, armWaitMs, traceMs, matchWindowMs };
	}

	diagnostics.registerModule({
		apiVersion: 1,
		id: 'keyboard',
		version: '1.0.0',
		title: 'Keyboard Inspector',
		description: 'Keyboard trace DOM -> Emscripten/SDL -> QEMU/PS-2/IRQ1 -> guest (correlated only).',
		requires: ['dom', 'emscripten', 'qemu'],
		optional: ['guest'],
		actions: ['arm', 'disarm', 'clear'],
		validateOptions: validateKeyboardOptions,
		setup(ctx, moduleOptions) {
			let settings = validateKeyboardOptions(moduleOptions || {});
			let started = false;
			let disposed = false;
			let activeTrace = null;
			let armTimer = null;
			let traceTimer = null;
			const eventTraceIds = new WeakMap();
			const recentTraces = [];
			const domListeners = [];
			let canvas = null;
			let canvasListeners = [];
			let wrapperUnsubscribe = null;
			let nativeUnsubscribe = null;
			let displayUnsubscribe = null;
			let emulatorHandle = null;
			let nativeProbe = null;
			let ptyBaseline = { count: 0, lastAt: 0 };
			let capabilities = { dom: 'unavailable', emscripten: 'unavailable', qemu: 'unavailable', guest: 'unavailable' };
			let hookRegistrations = [];
			const stateUnsubscribers = [];

			function emitState(phase, layer, probe, extra = {}, traceId) {
				const data = {
					phase,
					armed: Boolean(activeTrace && !activeTrace.finalized),
					canvasFocused: isCanvasFocused(),
					profile: settings.profile,
				};
				if (extra.expectedId !== undefined) data.expectedId = extra.expectedId;
				const draft = {
					type: 'keyboard.state',
					layer,
					severity: 'info',
					evidence: { kind: 'observed', probe, proof: 'direct', matchedTo: null },
					data,
				};
				if (traceId) draft.traceId = traceId;
				if (extra.sourceTs !== undefined) { draft.sourceTs = extra.sourceTs; draft.sourceClock = 'performance.now'; }
				return ctx.emit(draft);
			}

			function isCanvasFocused() {
				try {
					return Boolean(canvas && typeof document !== 'undefined' && document.activeElement === canvas);
				} catch (_) { return false; }
			}

			function updateCapabilities(notify = true) {
				if (disposed) return;
				const domAvailable = typeof window !== 'undefined' && typeof window.addEventListener === 'function';
				capabilities.dom = domAvailable && domListeners.length > 0 ? 'observed' : 'unavailable';
				ctx.setCoverage('dom', capabilities.dom, capabilities.dom === 'observed'
					? 'window capture active; canvas target listener follows mounted canvas'
					: 'DOM_UNAVAILABLE');

				let emStatus = { hookPresent: false, registrations: [], wrapper: false };
				if (emulatorHandle) {
					try { emStatus = emulatorHandle.emscripten() || emStatus; } catch (_) { /* unavailable */ }
				}
				if (emStatus && Array.isArray(emStatus.registrations) && emStatus.registrations.length) hookRegistrations = emStatus.registrations.slice();
				const emPresent = Boolean(emStatus && emStatus.hookPresent && emStatus.wrapper);
				capabilities.emscripten = emPresent ? 'observed' : 'unavailable';
				ctx.setCoverage('emscripten', capabilities.emscripten, emPresent
					? `emptive callback hook active (${(hookRegistrations[0] && hookRegistrations[0].target) || 'canvas'})`
					: (!emulatorHandle ? 'EMULATOR_NOT_ATTACHED' : 'EMSCRIPTEN_HOOK_UNAVAILABLE'));

				let nativeInfo = null;
				let nativeAvailable = false;
				let nativeReason = 'EMULATOR_NOT_ATTACHED';
				if (nativeProbe) {
					try { nativeAvailable = Boolean(nativeProbe.available); } catch (_) { nativeAvailable = false; }
					try { nativeInfo = nativeProbe.info || null; } catch (_) { nativeInfo = null; }
					try { nativeReason = nativeProbe.reason || nativeReason; } catch (_) { /* keep */ }
				}
				const flags = nativeInfo && Number.isInteger(nativeInfo.flags) ? nativeInfo.flags : 0;
				const qemuPresent = Boolean(nativeAvailable && (flags & 1) === 1);
				capabilities.qemu = qemuPresent ? 'observed' : 'unavailable';
				ctx.setCoverage('qemu', capabilities.qemu, qemuPresent
					? `native shared ring ABI v${nativeInfo.abiVersion} capacity=${nativeInfo.capacity}`
					: (!nativeAvailable ? (nativeReason === 'MODULE_NOT_READY' ? 'EMULATOR_NOT_READY' : nativeReason || 'QEMU_PROBE_UNAVAILABLE') : 'QEMU_PROBE_FLAG_MISSING'));

				const web = typeof window !== 'undefined';
				capabilities.guest = web ? 'observed' : 'unavailable';
				ctx.setCoverage('guest', capabilities.guest, web
					? 'correlated-only: serial echo and framebuffer diff (never observed guest delivery)'
					: 'GUEST_PROBE_UNAVAILABLE');

				let status = 'ok';
				let reasonCode = null;
				let summary = 'keyboard instrumentation ready';
				if (settings.profile === 'full') {
					const missing = ['dom', 'emscripten', 'qemu'].filter((layer) => capabilities[layer] !== 'observed');
					if (missing.length) {
						status = 'unsupported';
						if (missing[0] === 'dom') reasonCode = 'DOM_PROBE_UNAVAILABLE';
						else if (missing[0] === 'emscripten') reasonCode = 'EMSCRIPTEN_PROBE_UNAVAILABLE';
						else reasonCode = 'QEMU_PROBE_UNAVAILABLE';
						summary = `keyboard profile 'full' requires ${missing.join(', ')} probe(s); missing ${missing[0]}`;
					}
				}
				if (status === 'ok' && capabilities.guest !== 'observed') {
					status = 'warn';
					reasonCode = 'GUEST_PROBE_UNAVAILABLE';
					summary = 'required probes active; optional correlated guest probe unavailable';
				}
				if (status === 'ok') {
					let dropped = { total: 0 };
					try { dropped = ctx.getDropped() || dropped; } catch (_) { /* keep */ }
					if ((dropped.total || 0) > 0) {
						status = 'warn';
						reasonCode = 'EVENT_RING_OVERFLOW';
						summary = 'events were dropped; affected traces are inconclusive';
					}
				}
				if (notify) ctx.setStatus({ status, reasonCode, summary });
				return capabilities;
			}

			function clearArmTimer() {
				if (armTimer !== null) { clearTimeout(armTimer); armTimer = null; }
			}

			function clearTraceTimer() {
				if (traceTimer !== null) { clearTimeout(traceTimer); traceTimer = null; }
			}

			function rememberTrace(trace) {
				if (!recentTraces.includes(trace)) recentTraces.push(trace);
				while (recentTraces.length > 8) recentTraces.shift();
			}

			function activeArmedTrace() {
				return activeTrace && !activeTrace.finalized ? activeTrace : null;
			}

			function newTrace(params = {}) {
				clearArmTimer();
				clearTraceTimer();
				if (activeTrace && !activeTrace.finalized) {
					// Re-arming replaces the previous window without creating a verdict.
					activeTrace.finalized = true;
					activeTrace.cancelled = true;
					rememberTrace(activeTrace);
				}
				const waitMs = params.waitMs === undefined ? settings.armWaitMs : params.waitMs;
				const traceMs = params.traceMs === undefined ? settings.traceMs : params.traceMs;
				const matchWindowMs = params.matchWindowMs === undefined ? settings.matchWindowMs : params.matchWindowMs;
				const trace = {
					id: params.traceId || randomTraceId(),
					waitMs, traceMs, matchWindowMs,
					armedAt: monotonicNow(),
					keyDownSeen: false,
					keyDownAt: 0,
					finalized: false,
					cancelled: false,
					verdict: null,
					findingId: null,
					finalizedAt: 0,
					expectedId: params.expectedId,
					expectedText: params.expectedText,
					domMeta: null,
					domCanvasMeta: null,
					emscriptenMeta: null,
					inputMeta: null,
					enqueueMeta: null,
					irqMeta: null,
					domData: null,
					emscriptenData: null,
					inputData: null,
					enqueueData: null,
					serialText: '',
					serialMatched: false,
					guestEmitted: false,
					startVisual: null,
					extraReasons: new Set(),
					lateStages: new Set(),
				};
				activeTrace = trace;
				rememberTrace(trace);
				armTimer = setTimeout(() => {
					armTimer = null;
					if (activeTrace === trace) onArmTimerExpired(trace);
				}, waitMs);
				return trace;
			}

			function addFindingForTrace(trace, draft) {
				const evidenceHeaders = (draft.evidenceMetas || []).filter(Boolean).map((meta) => ({
					eventId: meta.eventId, layer: meta.layer, type: meta.type, seq: meta.seq,
					traceStep: meta.traceStep, kind: meta.kind, probe: meta.probe,
				}));
				const finding = ctx.addFinding({
					code: draft.code,
					verdict: draft.verdict,
					summary: draft.summary,
					traceId: trace.id,
					lastObserved: headerOf(draft.lastMeta),
					firstMissing: draft.firstMissing || null,
					confidence: draft.confidence,
					evidence: evidenceHeaders,
					incompleteReasons: draft.incompleteReasons || [],
					matchWindowMs: trace.matchWindowMs,
					...(draft.supersedes ? { supersedes: draft.supersedes } : {}),
				});
				if (finding) {
					trace.findingId = finding.id;
					trace.verdict = finding.verdict;
				}
				return finding;
			}

			function firstMissingStage(layer, probeId) {
				return { layer, probeId, required: true };
			}

			function emitGuestVisualIfChanged(trace) {
				if (trace.guestEmitted || trace.startVisual === null || !canvas) return;
				const current = canvasSignature(canvas);
				if (current === null || current === trace.startVisual) return;
				const matchedToMeta = trace.irqMeta || trace.enqueueMeta || trace.inputMeta || trace.emscriptenMeta;
				if (!matchedToMeta) return;
				trace.guestEmitted = true;
				ctx.emit({
					type: 'keyboard.guest.evidence',
					layer: 'guest',
					severity: 'info',
					traceId: trace.id,
					traceStep: 6,
					evidence: { kind: 'correlated', probe: GUEST_PROBE, proof: 'matched-time', matchedTo: matchedToMeta.eventId },
					data: {
						kind: 'framebuffer-change',
						matchedExpected: true,
						...(trace.expectedId !== undefined ? { expectedId: trace.expectedId } : {}),
						redacted: false,
					},
				});
			}

			function canvasSignature(canvasEl) {
				try {
					if (!canvasEl || typeof canvasEl.getContext !== 'function') return null;
					const w = Number(canvasEl.width) || 0;
					const h = Number(canvasEl.height) || 0;
					if (!(w > 0 && h > 0 && w <= 4096 && h <= 4096)) return null;
					const context = canvasEl.getContext('2d');
					if (!context || typeof context.getImageData !== 'function') return null;
					const pixels = context.getImageData(0, 0, w, h).data;
					let hash = 2166136261 >>> 0;
					const step = Math.max(4, Math.floor(pixels.length / 8192) * 4);
					for (let i = 0; i < pixels.length; i += step) {
						hash ^= pixels[i]; hash = Math.imul(hash, 16777619) >>> 0;
						hash ^= pixels[i + 1]; hash = Math.imul(hash, 16777619) >>> 0;
						hash ^= pixels[i + 2]; hash = Math.imul(hash, 16777619) >>> 0;
					}
					return hash >>> 0;
				} catch (_) {
					return null;
				}
			}

			function emitGuestSerialIfMatched(trace, meta) {
				if (trace.guestEmitted || !meta) return;
				if (!trace.expectedText || ctx.privacy.text !== 'literal') return;
				if (!trace.serialMatched) return;
				trace.guestEmitted = true;
				ctx.emit({
					type: 'keyboard.guest.evidence',
					layer: 'guest',
					severity: 'info',
					traceId: trace.id,
					traceStep: 6,
					evidence: { kind: 'correlated', probe: GUEST_PROBE, proof: 'matched-time', matchedTo: meta.eventId },
					data: {
						kind: 'serial-echo',
						matchedExpected: true,
						...(trace.expectedId !== undefined ? { expectedId: trace.expectedId } : {}),
						redacted: false,
					},
				});
			}

			function onVmSerial(payload) {
				const trace = activeArmedTrace();
				if (!trace || trace.finalized || !trace.keyDownSeen) return;
				if (!trace.expectedText) return;
				if (ctx.privacy.text !== 'literal') {
					trace.extraReasons.add('REDACTED_INPUT');
					return;
				}
				if (typeof payload?.message !== 'string') return;
				trace.serialText = (trace.serialText + payload.message).slice(-512);
				if (trace.serialText.includes(trace.expectedText)) {
					trace.serialMatched = true;
					const meta = trace.irqMeta || trace.enqueueMeta || trace.inputMeta || trace.emscriptenMeta;
					// Update at finalize as well; emit once the guest correlation is seen.
					if (meta && !trace.guestEmitted) emitGuestSerialIfMatched(trace, meta);
					if (trace.irqMeta) maybeComplete(trace);
				}
			}

			function emitTimeoutState(trace, layer, probe) {
				emitState('timeout', layer, probe, { sourceTs: monotonicNow() }, trace.id);
			}

			function finalizeNoDom(trace) {
				if (trace.finalized) return;
				trace.finalized = true;
				trace.finalizedAt = monotonicNow();
				clearArmTimer();
				clearTraceTimer();
				if (activeTrace === trace) {
					activeTrace = null;
				}
				const finding = addFindingForTrace(trace, {
					code: 'KEY_DOM_NO_EVENT',
					verdict: 'inconclusive',
					summary: 'no trusted keydown reached the DOM capture listener inside the arm window',
					lastMeta: null,
					firstMissing: firstMissingStage('dom', DOM_PROBE),
					confidence: 'observed',
					evidenceMetas: [],
					incompleteReasons: ['NO_DOM_EVENT'],
				});
				if (finding) { trace.verdict = finding.verdict; }
				emitTimeoutState(trace, 'dom', DOM_PROBE);
			}

			function finalizeOutsideCanvas(trace) {
				if (trace.finalized) return;
				trace.finalized = true;
				trace.finalizedAt = monotonicNow();
				clearArmTimer();
				clearTraceTimer();
				if (activeTrace === trace) activeTrace = null;
				const domMeta = trace.domMeta || trace.domCanvasMeta;
				addFindingForTrace(trace, {
					code: 'KEY_DOM_TARGET_OUTSIDE_CANVAS',
					verdict: 'fail',
					summary: 'trusted keydown reached DOM capture, but its path did not include the mounted canvas',
					lastMeta: domMeta,
					firstMissing: firstMissingStage('dom', CANVAS_PROBE),
					confidence: 'observed',
					evidenceMetas: [domMeta].filter(Boolean),
					incompleteReasons: [],
				});
			}

			function finalizeIncomplete(trace, reasons) {
				if (trace.finalized) return;
				trace.finalized = true;
				trace.finalizedAt = monotonicNow();
				clearArmTimer();
				clearTraceTimer();
				if (activeTrace === trace) activeTrace = null;
				const evidenceMetas = [trace.domMeta, trace.emscriptenMeta, trace.inputMeta, trace.enqueueMeta, trace.irqMeta].filter(Boolean);
				const lastMeta = evidenceMetas[evidenceMetas.length - 1] || null;
				const hasDom = Boolean(trace.domMeta);
				const hasEm = Boolean(trace.emscriptenMeta);
				const hasInput = Boolean(trace.inputMeta);
				const hasEnqueue = Boolean(trace.enqueueMeta);
				let code = 'KEY_INSTRUMENTATION_INCOMPLETE';
				let conclusionReasons = [...reasons];
				let firstMissing = null;
				let summary = 'keyboard path cannot be judged because instrumentation is incomplete';
				if (!hasEm) firstMissing = firstMissingStage('emscripten', EMSCRIPTEN_PROBE);
				else if (!hasInput) firstMissing = firstMissingStage('qemu', QEMU_PROBE);
				else if (!hasEnqueue || !trace.irqMeta) firstMissing = firstMissingStage('qemu', QEMU_PROBE);
				else firstMissing = firstMissingStage('guest', GUEST_PROBE);
				addFindingForTrace(trace, {
					code, verdict: 'inconclusive', summary,
					lastMeta, firstMissing, confidence: hasInput ? 'correlated' : 'observed',
					evidenceMetas, incompleteReasons: conclusionReasons,
				});
			}

			function finalizeTrace(trace) {
				if (trace.finalized) return;
				const hasDom = Boolean(trace.domMeta);
				const hasEm = Boolean(trace.emscriptenMeta);
				const hasInput = Boolean(trace.inputMeta);
				const hasEnqueue = Boolean(trace.enqueueMeta);
				const hasIrq = Boolean(trace.irqMeta);
				const mapped = hasInput ? trace.inputData?.mapped !== false : false;

				if (!trace.keyDownSeen) { finalizeNoDom(trace); return; }

				// Complete chain: emit pass unless content correlation is explicitly
				// required and blocked by redaction.
				if (hasDom && hasEm && hasInput && mapped && hasEnqueue && hasIrq) {
					if (trace.expectedText && ctx.privacy.text !== 'literal') {
						finalizeIncomplete(trace, ['REDACTED_INPUT']);
						return;
					}
					if (trace.expectedText && !trace.serialMatched) {
						// The optional correlated guest echo is missing. First record
						// the complete path, then the inconclusive guest finding.
						const evidenceMetas = [trace.domMeta, trace.emscriptenMeta, trace.inputMeta, trace.enqueueMeta, trace.irqMeta];
						trace.finalized = true;
						trace.finalizedAt = monotonicNow();
						clearArmTimer(); clearTraceTimer();
						if (activeTrace === trace) activeTrace = null;
						addFindingForTrace(trace, {
							code: 'KEY_PATH_OBSERVED', verdict: 'pass',
							summary: 'complete trusted keyboard path observed: DOM -> Emscripten/SDL -> QEMU input -> PS/2 enqueue -> IRQ1',
							lastMeta: trace.irqMeta, firstMissing: null, confidence: 'correlated',
							evidenceMetas, incompleteReasons: [],
						});
						if (trace.verdict === 'pass') {
							addFindingForTrace(trace, {
								code: 'KEY_GUEST_ECHO_MISSING', verdict: 'inconclusive',
								summary: 'correlated guest echo was requested but not observed; guest may legally ignore input',
								lastMeta: trace.irqMeta, firstMissing: firstMissingStage('guest', GUEST_PROBE),
								confidence: 'correlated', evidenceMetas, incompleteReasons: ['GUEST_ECHO_NOT_OBSERVED'],
							});
						}
						return;
					}
					trace.finalized = true;
					trace.finalizedAt = monotonicNow();
					clearArmTimer(); clearTraceTimer();
					if (activeTrace === trace) activeTrace = null;
					emitGuestVisualIfChanged(trace);
					if (trace.expectedText && trace.serialMatched) emitGuestSerialIfMatched(trace, trace.irqMeta);
					const evidenceMetas = [trace.domMeta, trace.emscriptenMeta, trace.inputMeta, trace.enqueueMeta, trace.irqMeta];
					addFindingForTrace(trace, {
						code: 'KEY_PATH_OBSERVED', verdict: 'pass',
						summary: 'complete trusted keyboard path observed: DOM -> Emscripten/SDL -> QEMU input -> PS/2 enqueue -> IRQ1',
						lastMeta: trace.irqMeta, firstMissing: null, confidence: 'correlated',
						evidenceMetas, incompleteReasons: [...trace.extraReasons],
					});
					return;
				}

				// The chain is not complete. Decide whether the first missing stage
				// can be failed (probe active and trusted prefix observed) or must be
				// reported as inconclusive because instrumentation is incomplete.
				if (hasEm && hasInput && !mapped) {
					trace.finalized = true; trace.finalizedAt = monotonicNow();
					clearArmTimer(); clearTraceTimer();
					if (activeTrace === trace) activeTrace = null;
					addFindingForTrace(trace, {
						code: 'KEY_QEMU_UNMAPPED', verdict: 'fail',
						summary: 'QEMU SDL input received the key but could not map it to a QKeyCode',
						lastMeta: trace.inputMeta,
						firstMissing: firstMissingStage('qemu', QEMU_PROBE),
						confidence: 'correlated',
						evidenceMetas: [trace.domMeta, trace.emscriptenMeta, trace.inputMeta],
						incompleteReasons: [],
					});
					return;
				}

				if (!hasEm) {
					trace.finalized = true; trace.finalizedAt = monotonicNow();
					clearArmTimer(); clearTraceTimer();
					if (activeTrace === trace) activeTrace = null;
					const active = capabilities.emscripten === 'observed';
					addFindingForTrace(trace, active ? {
						code: 'KEY_EMSCRIPTEN_NOT_CALLED', verdict: 'fail',
						summary: 'trusted DOM keydown reached the window capture listener but the Emscripten key callback was not invoked',
						lastMeta: trace.domMeta,
						firstMissing: firstMissingStage('emscripten', EMSCRIPTEN_PROBE),
						confidence: 'observed',
						evidenceMetas: [trace.domMeta],
						incompleteReasons: [],
					} : {
						code: 'KEY_INSTRUMENTATION_INCOMPLETE', verdict: 'inconclusive',
						summary: 'Emscripten key callback probe is unavailable; no negative conclusion is possible',
						lastMeta: trace.domMeta,
						firstMissing: firstMissingStage('emscripten', EMSCRIPTEN_PROBE),
						confidence: 'observed',
						evidenceMetas: [trace.domMeta],
						incompleteReasons: ['EMSCRIPTEN_PROBE_UNAVAILABLE'],
					});
					return;
				}

				if (!hasInput) {
					trace.finalized = true; trace.finalizedAt = monotonicNow();
					clearArmTimer(); clearTraceTimer();
					if (activeTrace === trace) activeTrace = null;
					const active = capabilities.qemu === 'observed';
					addFindingForTrace(trace, active ? {
						code: 'KEY_QEMU_INPUT_NOT_OBSERVED', verdict: 'fail',
						summary: 'Emscripten/SDL key callback ran but the QEMU input probe observed no matching SDL key event',
						lastMeta: trace.emscriptenMeta,
						firstMissing: firstMissingStage('qemu', QEMU_PROBE),
						confidence: 'observed',
						evidenceMetas: [trace.domMeta, trace.emscriptenMeta],
						incompleteReasons: [],
					} : {
						code: 'KEY_INSTRUMENTATION_INCOMPLETE', verdict: 'inconclusive',
						summary: 'QEMU native probe is unavailable in this WASM build; no negative conclusion is possible',
						lastMeta: trace.emscriptenMeta,
						firstMissing: firstMissingStage('qemu', QEMU_PROBE),
						confidence: 'observed',
						evidenceMetas: [trace.domMeta, trace.emscriptenMeta],
						incompleteReasons: ['QEMU_PROBE_UNAVAILABLE'],
					});
					return;
				}

				if (!hasEnqueue || !hasIrq) {
					trace.finalized = true; trace.finalizedAt = monotonicNow();
					clearArmTimer(); clearTraceTimer();
					if (activeTrace === trace) activeTrace = null;
					const lastMeta = hasEnqueue ? trace.enqueueMeta : trace.inputMeta;
					const code = hasEnqueue ? 'KEY_PS2_IRQ_NOT_RAISED' : 'KEY_PS2_NOT_ENQUEUED';
					addFindingForTrace(trace, {
						code, verdict: 'fail',
						summary: hasEnqueue
							? 'PS/2 controller enqueued a scancode but IRQ1 was not raised inside the trace window'
							: 'QEMU mapped the SDL key event but the PS/2 controller did not enqueue a scancode',
						lastMeta,
						firstMissing: firstMissingStage('qemu', QEMU_PROBE),
						confidence: 'correlated',
						evidenceMetas: [trace.domMeta, trace.emscriptenMeta, trace.inputMeta, trace.enqueueMeta].filter(Boolean),
						incompleteReasons: [],
					});
					return;
				}
				finalizeIncomplete(trace, ['CHAIN_EVALUATION_FAILED']);
			}

			function maybeComplete(trace) {
				if (!trace || trace.finalized) return;
				if (trace.domMeta && trace.emscriptenMeta && trace.inputMeta && trace.inputData?.mapped !== false &&
					trace.enqueueMeta && trace.irqMeta) {
					if (trace.expectedText && ctx.privacy.text === 'literal' && !trace.serialMatched) return;
					finalizeTrace(trace);
				}
			}

			function onArmTimerExpired(trace) {
				if (trace.finalized) return;
				if (!trace.keyDownSeen) finalizeNoDom(trace);
			}

			function onTraceTimerExpired(trace) {
				if (trace.finalized) return;
				// Choose the layer where the observed chain stopped so the timeout
				// state event points at the same place as the resulting finding.
				let layer = 'qemu';
				let probe = QEMU_PROBE;
				if (!trace.domMeta) { layer = 'dom'; probe = DOM_PROBE; }
				else if (!trace.emscriptenMeta) { layer = 'emscripten'; probe = EMSCRIPTEN_PROBE; }
				finalizeTrace(trace);
				emitTimeoutState(trace, layer, probe);
			}

			function arm(params = {}) {
				if (disposed) throw new Error('keyboard module is disposed');
				const allowed = ['traceId', 'waitMs', 'traceMs', 'matchWindowMs', 'expectedId', 'expectedText'];
				for (const key of Object.keys(params)) {
					if (!allowed.includes(key)) throw new Error(`unknown arm option '${key}'`);
				}
				if (params.traceId !== undefined && (typeof params.traceId !== 'string' || !/^[A-Za-z][A-Za-z0-9_.:-]{0,95}$/.test(params.traceId))) {
					throw new Error('arm traceId must be a valid trace identifier');
				}
				for (const [name, value, min, max] of [
					['waitMs', params.waitMs, 1, 120000],
					['traceMs', params.traceMs, 20, 10000],
					['matchWindowMs', params.matchWindowMs, 10, 10000],
				]) {
					if (value !== undefined && (!Number.isInteger(value) || value < min || value > max)) {
						throw new Error(`arm ${name} must be an integer in ${min}..${max}`);
					}
				}
				if (params.expectedId !== undefined && (typeof params.expectedId !== 'string' || params.expectedId.length > 64)) {
					throw new Error('arm expectedId must be a string up to 64 characters');
				}
				if (params.expectedText !== undefined && (typeof params.expectedText !== 'string' || params.expectedText.length > 64)) {
					throw new Error('arm expectedText must be a string up to 64 characters');
				}
				updateCapabilities(false);
				const trace = newTrace(params);
				if (canvas) trace.startVisual = canvasSignature(canvas);
				updateCapabilities(true);
				emitState('arm', 'dom', DOM_PROBE, {
					sourceTs: monotonicNow(), expectedId: trace.expectedId,
				}, trace.id);
				return {
					armed: true,
					traceId: trace.id,
					waitMs: trace.waitMs,
					traceMs: trace.traceMs,
					matchWindowMs: trace.matchWindowMs,
				};
			}

			function disarm() {
				if (disposed) return { armed: false, traceId: null };
				const trace = activeTrace;
				clearArmTimer(); clearTraceTimer();
				if (trace && !trace.finalized) {
					trace.finalized = true;
					trace.cancelled = true;
					trace.finalizedAt = monotonicNow();
				}
				activeTrace = null;
				emitState('disarm', 'dom', DOM_PROBE, { sourceTs: monotonicNow() });
				return { armed: false, traceId: trace?.id || null };
			}

			function clear() {
				if (disposed) return { cleared: true };
				clearArmTimer(); clearTraceTimer();
				if (activeTrace && !activeTrace.finalized) {
					activeTrace.finalized = true;
					activeTrace.cancelled = true;
					activeTrace.finalizedAt = monotonicNow();
				}
				activeTrace = null;
				recentTraces.length = 0;
				return { cleared: true };
			}

			// __KEYBOARD_APPEND_SETUP__
			function removeCanvasListeners() {
				for (const { target, type, listener, capture } of canvasListeners) {
					try { target.removeEventListener(type, listener, capture); } catch (_) {}
				}
				canvasListeners = [];
			}

			function setCanvas(nextCanvas, options = {}) {
				const normalized = nextCanvas && typeof nextCanvas === 'object' ? nextCanvas : null;
				if (normalized === canvas) return;
				removeCanvasListeners();
				canvas = normalized;
				if (canvas && typeof canvas.addEventListener === 'function') {
					for (const type of ['keydown', 'keyup']) {
						const listener = (event) => emitDomEvent(type, event, 'canvas-target');
						canvas.addEventListener(type, listener, true);
						canvasListeners.push({ target: canvas, type, listener, capture: true });
					}
					const focusListener = () => emitState('focus', 'dom', DOM_PROBE, { sourceTs: monotonicNow() });
					const blurListener = () => emitState('blur', 'dom', DOM_PROBE, { sourceTs: monotonicNow() });
					canvas.addEventListener('focus', focusListener, false);
					canvas.addEventListener('blur', blurListener, false);
					canvasListeners.push({ target: canvas, type: 'focus', listener: focusListener, capture: false });
					canvasListeners.push({ target: canvas, type: 'blur', listener: blurListener, capture: false });
				}
				if (!options.initial || canvas) {
					emitState('mount', 'dom', DOM_PROBE, { sourceTs: monotonicNow() });
				}
			}

			function attachDom() {
				if (typeof window === 'undefined' || typeof window.addEventListener !== 'function') return;
				for (const type of ['keydown', 'keyup']) {
					const listener = (event) => emitDomEvent(type, event, 'window-capture');
					window.addEventListener(type, listener, true);
					domListeners.push({ target: window, type, listener, capture: true });
				}
				const focusListener = () => emitState('focus', 'dom', DOM_PROBE, { sourceTs: monotonicNow() });
				const blurListener = () => emitState('blur', 'dom', DOM_PROBE, { sourceTs: monotonicNow() });
				window.addEventListener('focus', focusListener, false);
				window.addEventListener('blur', blurListener, false);
				domListeners.push({ target: window, type: 'focus', listener: focusListener, capture: false });
				domListeners.push({ target: window, type: 'blur', listener: blurListener, capture: false });
			}

			function descriptorForEventTarget(target) {
				return targetDescriptor(target);
			}

			function emitDomEvent(eventType, event, stage) {
				if (disposed || !event || typeof event !== 'object') return;
				if (eventType !== 'keydown' && eventType !== 'keyup') return;
				const now = monotonicNow();
				const trusted = event.isTrusted === true;
				const target = event.target || null;
				const active = typeof document !== 'undefined' ? document.activeElement : null;
				let inCanvasPath = false;
				if (canvas) {
					try {
						if (target === canvas) inCanvasPath = true;
						else if (target && typeof canvas.contains === 'function' && canvas.contains(target)) inCanvasPath = true;
						else if (typeof event.composedPath === 'function') inCanvasPath = event.composedPath().includes(canvas);
					} catch (_) { inCanvasPath = false; }
				}
				let trace = activeArmedTrace();
				let traceId = eventTraceIds.get(event) || null;
				let startedKeyDown = false;
				if (stage === 'window-capture' && trace && eventType === 'keydown' && trusted && !trace.keyDownSeen) {
					traceId = trace.id;
					eventTraceIds.set(event, traceId);
					trace.keyDownSeen = true;
					trace.keyDownAt = now;
					trace.qcodeExpected = typeof event.code === 'string' ? (FORGE_KEYBOARD_QCODE_FROM_CODE[event.code] || null) : null;
					clearArmTimer();
					if (traceTimer !== null) clearTimeout(traceTimer);
					traceTimer = setTimeout(() => {
						traceTimer = null;
						if (activeTrace === trace) onTraceTimerExpired(trace);
					}, trace.traceMs);
					startedKeyDown = true;
				} else if (trace && trace.keyDownSeen && !trace.finalized && !traceId && trusted &&
					(eventType === 'keyup' || (eventType === 'keydown' && trace.keyDownSeen))) {
					// Correlate the matching release/repeat with the active trace.
					traceId = trace.id;
					eventTraceIds.set(event, traceId);
				} else if (!traceId && trace && stage === 'canvas-target' && eventType === 'keydown' && trusted && !trace.keyDownSeen) {
					// Defensive: if window capture was unavailable, a canvas event
					// can still start a trace, but the missing DOM window probe
					// remains visible in coverage.
					traceId = trace.id;
					eventTraceIds.set(event, traceId);
					trace.keyDownSeen = true;
					trace.keyDownAt = now;
					trace.qcodeExpected = typeof event.code === 'string' ? (FORGE_KEYBOARD_QCODE_FROM_CODE[event.code] || null) : null;
					clearArmTimer();
					traceTimer = setTimeout(() => {
						traceTimer = null;
						if (activeTrace === trace) onTraceTimerExpired(trace);
					}, trace.traceMs);
					startedKeyDown = true;
				}
				const traceForId = traceId ? (activeTrace && activeTrace.id === traceId ? activeTrace : recentTraces.find((item) => item.id === traceId)) : null;
				const probe = stage === 'canvas-target' && canvas ? CANVAS_PROBE : DOM_PROBE;
				const data = {
					stage,
					eventType,
					isTrusted: trusted,
					synthetic: !trusted,
					code: typeof event.code === 'string' ? event.code.slice(0, 40) : '',
					key: typeof event.key === 'string' ? event.key.slice(0, 64) : '',
					keyCode: Number.isFinite(Number(event.keyCode)) ? Number(event.keyCode) : 0,
					which: Number.isFinite(Number(event.which)) ? Number(event.which) : 0,
					repeat: Boolean(event.repeat),
					modifiers: {
						ctrl: Boolean(event.ctrlKey), shift: Boolean(event.shiftKey),
						alt: Boolean(event.altKey), meta: Boolean(event.metaKey),
					},
					defaultPrevented: Boolean(event.defaultPrevented),
					target: descriptorForEventTarget(target),
					activeElement: descriptorForEventTarget(active),
					canvasMounted: Boolean(canvas),
					canvasFocused: isCanvasFocused(),
					inCanvasPath,
				};
				const draft = {
					type: 'keyboard.dom.observed',
					layer: 'dom',
					severity: trusted ? 'info' : 'warn',
					evidence: { kind: 'observed', probe, proof: 'direct', matchedTo: null },
					data,
				};
				if (traceId) { draft.traceId = traceId; draft.traceStep = 1; }
				if (typeof event.timeStamp === 'number' && Number.isFinite(event.timeStamp) && event.timeStamp >= 0) {
					draft.sourceTs = event.timeStamp;
					draft.sourceClock = 'dom.timeStamp';
				}
				const result = ctx.emit(draft);
				if (!result) return;
				const meta = {
					eventId: result.id, seq: result.seq, layer: 'dom', type: 'keyboard.dom.observed',
					traceStep: traceId ? 1 : undefined, kind: 'observed', probe,
				};
				if (traceForId && !traceForId.finalized && traceId === traceForId.id && eventType === 'keydown' && trusted) {
					if (stage === 'window-capture') {
						if (!traceForId.domMeta) {
							traceForId.domMeta = meta;
							traceForId.domData = data;
							traceForId.domAt = now;
							if (traceForId.startVisual === null) traceForId.startVisual = canvasSignature(canvas);
						} else if (!traceForId.domCanvasMeta) {
							traceForId.domCanvasMeta = meta;
						}
					} else if (!traceForId.domMeta) {
						traceForId.domMeta = meta;
						traceForId.domCanvasMeta = meta;
						traceForId.domData = data;
						traceForId.domAt = now;
					} else if (!traceForId.domCanvasMeta) {
						traceForId.domCanvasMeta = meta;
					}
					if (startedKeyDown && !inCanvasPath) {
						finalizeOutsideCanvas(traceForId);
					} else if (!inCanvasPath && traceForId === activeArmedTrace() && !traceForId.finalized) {
						finalizeOutsideCanvas(traceForId);
					}
				}
			}

			function onWrapperEvent(payload) {
				if (disposed || !payload || typeof payload !== 'object') return;
				if (payload.kind === 'emscripten-hook-ready') {
					const registration = payload.registration && typeof payload.registration === 'object' ? payload.registration : null;
					if (registration) {
						hookRegistrations.push(registration);
						while (hookRegistrations.length > 8) hookRegistrations.shift();
					}
					updateCapabilities(true);
					return;
				}
				if (payload.kind !== 'emscripten-key') return;
				const domEvent = payload.domEvent && typeof payload.domEvent === 'object' ? payload.domEvent : null;
				const eventType = payload.eventType || domEvent?.type || 'keydown';
				if (eventType !== 'keydown' && eventType !== 'keyup' && eventType !== 'keypress') return;
				const isTrusted = payload.isTrusted !== undefined ? Boolean(payload.isTrusted) : Boolean(domEvent?.isTrusted);
				const synthetic = !isTrusted;
				const now = monotonicNow();
				let trace = activeArmedTrace();
				let traceId = domEvent ? (eventTraceIds.get(domEvent) || null) : null;
				if (!traceId && trace && trace.keyDownSeen && !trace.finalized && isTrusted && !synthetic &&
					(eventType === 'keydown' || eventType === 'keyup') && (now - trace.keyDownAt) <= trace.traceMs + 500) {
					traceId = trace.id;
				}
				const traceForId = traceId ? (activeTrace && activeTrace.id === traceId ? activeTrace : recentTraces.find((item) => item.id === traceId)) : null;
				const targetIsMountedCanvas = payload.targetIsMountedCanvas !== undefined
					? Boolean(payload.targetIsMountedCanvas)
					: Boolean(domEvent && canvas && (domEvent.target === canvas || domEvent.target?.isCanvas === true));
				const listenerTarget = ['canvas', 'window', 'document'].includes(payload.listenerTarget)
					? payload.listenerTarget
					: (targetIsMountedCanvas ? 'canvas' : (domEvent?.target ? 'other' : (payload.listenerTarget || 'other')));
				const callbackResult = payload.callbackResult === 'threw' ? 'threw' : 'invoked';
				const data = {
					eventType,
					listenerTarget,
					targetIsMountedCanvas,
					isTrusted,
					keyCode: Number.isFinite(Number(payload.keyCode ?? domEvent?.keyCode ?? domEvent?.which))
						? Number(payload.keyCode ?? domEvent?.keyCode ?? domEvent?.which) : 0,
					which: Number.isFinite(Number(payload.which ?? domEvent?.which ?? domEvent?.keyCode))
						? Number(payload.which ?? domEvent?.which ?? domEvent?.keyCode) : 0,
					repeat: Boolean(payload.repeat ?? domEvent?.repeat),
					synthetic,
					callbackResult,
					registeredBy: 'emscripten-sdl2',
				};
				const draft = {
					type: 'keyboard.emscripten.callback',
					layer: 'emscripten',
					severity: isTrusted ? 'info' : 'warn',
					evidence: { kind: 'observed', probe: EMSCRIPTEN_PROBE, proof: 'direct', matchedTo: null },
					data,
				};
				if (traceId) { draft.traceId = traceId; draft.traceStep = 2; }
				if (typeof payload.sourceTs === 'number' && Number.isFinite(payload.sourceTs) && payload.sourceTs >= 0) {
					draft.sourceTs = payload.sourceTs;
					draft.sourceClock = payload.sourceClock === 'performance.now' ? 'performance.now' : 'emscripten.now';
				}
				const result = ctx.emit(draft);
				if (!result) return;
				const meta = {
					eventId: result.id, seq: result.seq, layer: 'emscripten', type: 'keyboard.emscripten.callback',
					traceStep: traceId ? 2 : undefined, kind: 'observed', probe: EMSCRIPTEN_PROBE,
				};
				if (traceForId && !traceForId.finalized && traceId === traceForId.id && eventType === 'keydown' &&
					isTrusted && !synthetic && callbackResult !== 'threw' && !traceForId.emscriptenMeta) {
					traceForId.emscriptenMeta = meta;
					traceForId.emscriptenData = data;
					traceForId.emscriptenAt = now;
					if (traceForId.expectedText && traceForId.serialMatched) emitGuestSerialIfMatched(traceForId, meta);
				}
			}

			function qcodeNameFor(record) {
				const value = record.a >>> 0;
				if (record.b === 0) return null;
				if (value >= FORGE_KEYBOARD_QKEYCODES.length) return null;
				return FORGE_KEYBOARD_QKEYCODES[value];
			}

			function traceQcodeMatches(trace, qcode, mapped) {
				if (!trace) return false;
				if (trace.qcodeExpected && qcode && trace.qcodeExpected !== qcode) return false;
				if (trace.qcodeExpected && mapped && !qcode) return false;
				return true;
			}

			function consumedMeta(eventType, layer, subType, traceId, traceStep, kind, probe) {
				return { eventId: '', seq: 0, layer, type: eventType, traceStep: traceId ? traceStep : undefined, kind, probe, _subType: subType };
			}

			function findActiveInputTrace(record, qcode, mapped, now) {
				const trace = activeArmedTrace();
				if (!trace || !trace.keyDownSeen || !trace.emscriptenMeta || trace.inputMeta) return null;
				if (!traceQcodeMatches(trace, qcode, mapped)) return null;
				if (now - (trace.emscriptenAt || trace.keyDownAt) > trace.matchWindowMs + 250) return null;
				return trace;
			}

			function findActivePs2Trace(stage, now) {
				const trace = activeArmedTrace();
				if (!trace || !trace.keyDownSeen || !trace.emscriptenMeta || !trace.inputMeta) return null;
				if (trace.inputData?.mapped === false) return null;
				if (stage === 'enqueue') {
					if (trace.enqueueMeta) return null;
					if (now - (trace.inputAt || trace.keyDownAt) > trace.matchWindowMs + 250) return null;
					return trace;
				}
				if (!trace.enqueueMeta || trace.irqMeta) return null;
				if (now - (trace.enqueueAt || trace.keyDownAt) > trace.matchWindowMs + 250) return null;
				return trace;
			}

			function findLateTrace(stage, record, qcode, mapped, now) {
				for (let i = recentTraces.length - 1; i >= 0; i--) {
					const trace = recentTraces[i];
					if (!trace || !trace.finalized || trace.cancelled || trace.verdict === 'pass') continue;
					if (trace.lateStages.has(stage)) continue;
					if (now - (trace.finalizedAt || 0) > Math.max(5000, trace.matchWindowMs * 4)) continue;
					if (stage === 'input') {
						if (trace.inputMeta || !trace.emscriptenMeta) continue;
						if (!traceQcodeMatches(trace, qcode, mapped)) continue;
						return trace;
					}
					if (stage === 'enqueue') {
						if (!trace.inputMeta || trace.enqueueMeta || trace.inputData?.mapped === false) continue;
						return trace;
					}
					if (stage === 'irq') {
						if (!trace.enqueueMeta || trace.irqMeta) continue;
						return trace;
					}
				}
				return null;
			}

			function emitLateFinding(trace, stage, meta) {
				if (!trace || trace.finalized !== true) return;
				if (trace.lateStages.has(stage)) return;
				trace.lateStages.add(stage);
				const evidenceMetas = [trace.domMeta, trace.emscriptenMeta, trace.inputMeta, trace.enqueueMeta, trace.irqMeta].filter(Boolean);
				if (stage === 'input') evidenceMetas.push(meta);
				else if (stage === 'enqueue') evidenceMetas.push(meta);
				else evidenceMetas.push(meta);
				const previousFinding = trace.findingId;
				if (!previousFinding) return;
				addFindingForTrace(trace, {
					code: 'KEY_INSTRUMENTATION_INCOMPLETE',
					verdict: 'inconclusive',
					summary: `late ${stage} event arrived after the trace window closed; the earlier finding is preserved`,
					lastMeta: meta,
					firstMissing: firstMissingStage('qemu', QEMU_PROBE),
					confidence: 'correlated',
					evidenceMetas,
					incompleteReasons: ['LATE_EVENT'],
					supersedes: previousFinding,
				});
			}

			function onNativeRecord(record) {
				if (disposed || !record || typeof record !== 'object') return;
				const now = monotonicNow();
				const type = record.type >>> 0;
				updateCapabilities(false);
				if (type === 1) {
					const mapped = (record.b >>> 0) !== 0;
					const down = (record.c >>> 0) !== 0;
					const accepted = (record.d >>> 0) !== 0;
					const qcode = qcodeNameFor(record);
					const trace = down ? findActiveInputTrace(record, qcode, mapped, now) : null;
					const lateTrace = !trace && down ? findLateTrace('input', record, qcode, mapped, now) : null;
					const evidenceTrace = trace || lateTrace;
					const correlated = Boolean(evidenceTrace);
					const traceId = evidenceTrace ? evidenceTrace.id : null;
					const matchedTo = evidenceTrace ? evidenceTrace.emscriptenMeta.eventId : null;
					const draft = {
						type: 'keyboard.qemu.input',
						layer: 'qemu',
						severity: 'info',
						evidence: correlated
							? { kind: 'correlated', probe: QEMU_PROBE, proof: 'matched-key-time', matchedTo }
							: { kind: 'observed', probe: QEMU_PROBE, proof: 'direct', matchedTo: null },
						data: {
							route: 'sdl2-keyboard',
							qcode: qcode || null,
							mapped,
							down,
							accepted,
							thread: 'qemu-pthread',
							sourceTimeMs: Number(record.timeMs) || 0,
						},
					};
					if (traceId) { draft.traceId = traceId; draft.traceStep = 3; }
					if (Number.isFinite(record.timeMs) && record.timeMs >= 0) { draft.sourceTs = record.timeMs; draft.sourceClock = 'qemu.clock'; }
					const result = ctx.emit(draft);
					if (!result) return;
					const meta = {
						eventId: result.id, seq: result.seq, layer: 'qemu', type: 'keyboard.qemu.input',
						traceStep: traceId ? 3 : undefined, kind: draft.evidence.kind, probe: QEMU_PROBE,
					};
					if (trace) {
						trace.inputMeta = meta;
						trace.inputData = draft.data;
						trace.inputAt = now;
						if (!mapped) finalizeTrace(trace);
					} else if (lateTrace) {
						emitLateFinding(lateTrace, 'input', meta);
					}
					return;
				}
				if (type === 2) {
					const scancode = record.a & 0xff;
					const queueLength = record.b >>> 0;
					const coalesced = (record.c >>> 0) !== 0;
					const trace = findActivePs2Trace('enqueue', now);
					const lateTrace = trace ? null : findLateTrace('enqueue', record, null, true, now);
					const evidenceTrace = trace || (lateTrace && lateTrace.inputMeta ? lateTrace : null);
					const traceId = evidenceTrace ? evidenceTrace.id : null;
					const matchedTo = trace ? trace.inputMeta.eventId : (evidenceTrace ? lateTrace.inputMeta.eventId : null);
					const draft = {
						type: 'keyboard.qemu.ps2',
						layer: 'qemu',
						severity: 'info',
						evidence: evidenceTrace
							? { kind: 'correlated', probe: QEMU_PROBE, proof: 'matched-time', matchedTo }
							: { kind: 'observed', probe: QEMU_PROBE, proof: 'direct', matchedTo: null },
						data: { stage: 'enqueue', scancodeSet: 1, scancode, irq: 1, queueLength, coalesced },
					};
					if (traceId) { draft.traceId = traceId; draft.traceStep = 4; }
					if (Number.isFinite(record.timeMs) && record.timeMs >= 0) { draft.sourceTs = record.timeMs; draft.sourceClock = 'qemu.clock'; }
					const result = ctx.emit(draft);
					if (!result) return;
					const meta = {
						eventId: result.id, seq: result.seq, layer: 'qemu', type: 'keyboard.qemu.ps2',
						traceStep: traceId ? 4 : undefined, kind: draft.evidence.kind, probe: QEMU_PROBE,
					};
					if (trace) {
						trace.enqueueMeta = meta;
						trace.enqueueData = draft.data;
						trace.enqueueAt = now;
					} else if (evidenceTrace) {
						emitLateFinding(evidenceTrace, 'enqueue', meta);
					}
					return;
				}
				if (type === 3) {
					const scancode = record.a & 0xff;
					const queueLength = record.b >>> 0;
					const coalesced = (record.c >>> 0) !== 0;
					const trace = findActivePs2Trace('irq', now);
					const lateTrace = trace ? null : findLateTrace('irq', record, null, true, now);
					const evidenceTrace = trace || (lateTrace && lateTrace.enqueueMeta ? lateTrace : null);
					const traceId = evidenceTrace ? evidenceTrace.id : null;
					const matchedTo = trace ? trace.enqueueMeta.eventId : (evidenceTrace ? lateTrace.enqueueMeta.eventId : null);
					const draft = {
						type: 'keyboard.qemu.ps2',
						layer: 'qemu',
						severity: 'info',
						evidence: evidenceTrace
							? { kind: 'correlated', probe: QEMU_PROBE, proof: 'matched-time', matchedTo }
							: { kind: 'observed', probe: QEMU_PROBE, proof: 'direct', matchedTo: null },
						data: { stage: 'irq-raise', scancodeSet: 1, scancode, irq: 1, queueLength, coalesced },
					};
					if (traceId) { draft.traceId = traceId; draft.traceStep = 5; }
					if (Number.isFinite(record.timeMs) && record.timeMs >= 0) { draft.sourceTs = record.timeMs; draft.sourceClock = 'qemu.clock'; }
					const result = ctx.emit(draft);
					if (!result) return;
					const meta = {
						eventId: result.id, seq: result.seq, layer: 'qemu', type: 'keyboard.qemu.ps2',
						traceStep: traceId ? 5 : undefined, kind: draft.evidence.kind, probe: QEMU_PROBE,
					};
					if (trace) {
						trace.irqMeta = meta;
						trace.irqData = draft.data;
						trace.irqAt = now;
						maybeComplete(trace);
					} else if (evidenceTrace) {
						emitLateFinding(evidenceTrace, 'irq', meta);
					}
				}
			}

			function onEmulator(handle) {
				if (disposed) return;
				wrapperUnsubscribe?.();
				wrapperUnsubscribe = null;
				emulatorHandle = handle || null;
				if (!emulatorHandle) { updateCapabilities(true); return; }
				wrapperUnsubscribe = emulatorHandle.onWrapperEvent((payload) => onWrapperEvent(payload));
				emulatorHandle.onReady(() => {
					if (disposed || emulatorHandle !== handle) return;
					let status = null;
					try { status = handle.emscripten(); } catch (_) {}
					if (status && Array.isArray(status.registrations) && status.registrations.length) {
						hookRegistrations = status.registrations.slice();
					}
					updateCapabilities(true);
				});
				updateCapabilities(true);
			}
			return {
				start() {
					if (started || disposed) return;
					started = true;
					ctx.registerProbe(domProbe);
					ctx.registerProbe(canvasProbe);
					ctx.registerProbe(emscriptenProbe);
					ctx.registerProbe(qemuProbe);
					ctx.registerProbe(guestProbe);
					try {
						const off = ctx.onVmEvent('serial', onVmSerial);
						if (typeof off === 'function') stateUnsubscribers.push(off);
					} catch (_) { /* serial correlation is optional */ }
					try {
						displayUnsubscribe = ctx.onDisplayChange((nextCanvas) => setCanvas(nextCanvas || null));
					} catch (_) { displayUnsubscribe = null; }
					attachDom();
					nativeProbe = ctx.nativeProbe();
					try {
						if (nativeProbe && typeof nativeProbe.onRecord === 'function') {
							nativeUnsubscribe = nativeProbe.onRecord('keyboard', (record) => onNativeRecord(record));
						}
					} catch (_) { nativeUnsubscribe = null; }
					updateCapabilities(true);
					const initialCanvas = ctx.getCanvas();
					setCanvas(initialCanvas || null, { initial: true });
					if (initialCanvas) {
						// setCanvas emitted mount only for non-initial transitions;
						// initial mount is announced explicitly after DOM listeners exist.
						emitState('mount', 'dom', DOM_PROBE, { sourceTs: monotonicNow() });
					}
					try { ctx.onEmulator((handle) => onEmulator(handle)); }
					catch (_) { onEmulator(null); }
					updateCapabilities(true);
				},
				invoke(action, params) {
					if (disposed) throw new Error('keyboard module is disposed');
					if (action === 'arm') {
						try { return arm(params || {}); }
						catch (error) { throw new (diagnostics.errors.ForgeDiagnosticsError)(error.message, 'FORGE_DIAG_INVALID_OPTION', { operation: 'invoke', module: 'keyboard', recoverable: true }); }
					}
					if (action === 'disarm') return disarm();
					if (action === 'clear') return clear();
					throw new (diagnostics.errors.ForgeDiagnosticsError)(`keyboard action '${action}' is not supported`, 'FORGE_DIAG_ACTION_UNSUPPORTED', { operation: 'invoke', module: 'keyboard' });
				},
				dispose() {
					if (disposed) return;
					disposed = true;
					clearArmTimer(); clearTraceTimer();
					for (const off of stateUnsubscribers.splice(0)) { try { off?.(); } catch (_) {} }
					displayUnsubscribe?.(); displayUnsubscribe = null;
					wrapperUnsubscribe?.(); wrapperUnsubscribe = null;
					emulatorHandle = null;
					nativeUnsubscribe?.(); nativeUnsubscribe = null;
					removeCanvasListeners();
					for (const { target, type, listener, capture } of domListeners.splice(0)) {
						try { target.removeEventListener(type, listener, capture); } catch (_) {}
					}
					activeTrace = null;
					recentTraces.length = 0;
					canvas = null;
				},
			};
		},
	});
}
