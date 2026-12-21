// Forge Inspector - diagnostics core.
//
// This file deliberately contains no static import/export statements: it is
// concatenated with js/forge-runtime.js by scripts/build-sdk.mjs so the public
// SDK stays a single generated file. The core owns the module registry,
// session lifecycle, bounded event/finding rings with explicit gaps, envelope
// validation, privacy redaction, finding enforcement and the read-only bridge
// to the native QEMU probe ring. It does not know keyboard semantics.

function createForgeDiagnostics(deps) {
	'use strict';

	const ForgeError = deps.ForgeError;
	const isPlainObject = deps.isPlainObject;
	const SDK_VERSION = deps.version || '1.0.0';
	const IS_NODE = Boolean(deps.isNode);

	const EVENT_SCHEMA = 'forge-inspector.event/v1';
	const BATCH_SCHEMA = 'forge-inspector.batch/v1';
	const FINDING_SCHEMA = 'forge-inspector.finding/v1';
	const SNAPSHOT_SCHEMA = 'forge-inspector.snapshot/v1';
	const REPORT_SCHEMA = 'forge-inspector.report/v1';
	const CORE_MODULE_ID = 'core';
	const CORE_PROBE = 'inspector.core@1.0.0';
	const LAYERS = Object.freeze(['dom', 'emscripten', 'qemu', 'guest']);
	const SEVERITIES = Object.freeze(['debug', 'info', 'warn', 'error']);
	const SEVERITY_RANK = Object.freeze({ debug: 0, info: 1, warn: 2, error: 3 });
	const STATUSES = Object.freeze(['ok', 'warn', 'error', 'unsupported']);
	const COVERAGE_STATES = Object.freeze(['observed', 'unavailable', 'degraded']);
	const EVIDENCE_KINDS = Object.freeze(['observed', 'correlated', 'inferred']);
	const PROOFS = Object.freeze(['direct', 'matched-key', 'matched-time', 'matched-key-time', 'none']);
	const VERDICTS = Object.freeze(['pass', 'fail', 'inconclusive']);
	const CONFIDENCES = Object.freeze(['observed', 'correlated', 'inferred']);
	const SENSITIVE_TEXT_KEYS = new Set(['key', 'text', 'char', 'expectedText']);
	const MAX_TEXT_CHARS = 64;
	const MIN_EVENTS = 4;
	const MAX_EVENTS = 65536;
	const MAX_FINDINGS = 1024;
	const MAX_RECORD_BYTES = 65536;
	const MAX_FINDING_EVIDENCE = 24;
	const NATIVE_POLL_INTERVAL_MS = 100;
	const LAYER_REASON = Object.freeze({
		dom: 'DOM_PROBE_UNAVAILABLE',
		emscripten: 'EMSCRIPTEN_PROBE_UNAVAILABLE',
		qemu: 'QEMU_PROBE_UNAVAILABLE',
		guest: 'GUEST_PROBE_UNAVAILABLE',
	});
	const statusOrder = { ok: 0, warn: 1, unsupported: 2, error: 3 };
	const nativeHubByVm = new Map();
	let sessionSequence = 0;

	class ForgeDiagnosticsError extends ForgeError {
		constructor(message, code, details = {}) {
			const safe = {};
			let cause = null;
			for (const key of Object.keys(details || {})) {
				const value = details[key];
				if (key === 'cause') { cause = value instanceof Error ? value : null; continue; }
				if (key === 'operation' || key === 'module' || key === 'recoverable') continue;
				safe[key] = jsonSafe(value);
			}
			super(message, code || 'FORGE_DIAG_UNKNOWN', { ...safe, cause });
			this.name = 'ForgeDiagnosticsError';
			this.code = code || 'FORGE_DIAG_UNKNOWN';
			this.operation = details?.operation || null;
			this.module = details?.module ?? null;
			this.recoverable = details?.recoverable === undefined ? true : Boolean(details.recoverable);
			this.details = safe;
			this.cause = cause;
		}
	}

	function diagError(code, message, details) {
		return new ForgeDiagnosticsError(message, code, details);
	}

	function randomId(prefix) {
		let bytes = new Uint8Array(8);
		try {
			if (typeof crypto !== 'undefined' && typeof crypto.getRandomValues === 'function') {
				crypto.getRandomValues(bytes);
			} else {
				for (let i = 0; i < bytes.length; i++) bytes[i] = Math.floor(Math.random() * 256);
			}
		} catch (_) {
			for (let i = 0; i < bytes.length; i++) bytes[i] = Math.floor(Math.random() * 256);
		}
		let hex = '';
		for (const byte of bytes) hex += byte.toString(16).padStart(2, '0');
		return `${prefix}_${hex}`;
	}

	function perfNow() {
		if (typeof performance !== 'undefined' && typeof performance.now === 'function') return performance.now();
		return Date.now();
	}

	function epochNow() {
		return Date.now();
	}

	// JSON-safe clone. Drops functions, DOM nodes, typed arrays and cycles
	// instead of leaking handles into events, findings, snapshots or exports.
	function jsonSafe(value, depth = 0, seen = new WeakSet()) {
		if (value === null || value === undefined) return null;
		const type = typeof value;
		if (type === 'string' || type === 'boolean') return value;
		if (type === 'number') return Number.isFinite(value) ? value : null;
		if (type === 'bigint') return value.toString();
		if (type === 'function' || type === 'symbol') return null;
		if (depth > 8) return null;
		if (typeof value !== 'object') return null;
		if (seen.has(value)) return '[circular]';
		seen.add(value);
		try {
			if (Array.isArray(value)) {
				const out = [];
				for (let i = 0; i < value.length && i < 256; i++) out.push(jsonSafe(value[i], depth + 1, seen));
				return out;
			}
			if (ArrayBuffer.isView(value) || value instanceof ArrayBuffer) return null;
			if (!isPlainObject(value)) return null;
			const out = {};
			for (const key of Object.keys(value)) {
				if (value[key] === undefined) continue;
				out[key] = jsonSafe(value[key], depth + 1, seen);
			}
			return out;
		} finally {
			seen.delete(value);
		}
	}

	function clone(value) {
		return value === undefined ? undefined : JSON.parse(JSON.stringify(value));
	}

	function isNonEmptyString(value, max = 256) {
		return typeof value === 'string' && value.length > 0 && value.length <= max;
	}

	function isIntegerIn(value, min, max) {
		return Number.isInteger(value) && value >= min && value <= max;
	}

	function byteLength(text) {
		if (typeof TextEncoder !== 'undefined') return new TextEncoder().encode(text).length;
		return text.length * 2;
	}

	function truncateText(value, max = MAX_TEXT_CHARS) {
		if (typeof value !== 'string') return { value, truncated: false };
		if (value.length <= max) return { value, truncated: false };
		return { value: value.slice(0, max), truncated: true };
	}

	function isPrintableKey(value) {
		return typeof value === 'string' && value.length === 1 && value >= ' ' && value !== '\u007f';
	}

	function redactDataForPrivacy(value, mode, depth = 0) {
		if (value === null || value === undefined || depth > 8) return value;
		if (Array.isArray(value)) return value.map((item) => redactDataForPrivacy(item, mode, depth + 1));
		if (!isPlainObject(value)) return value;
		const out = {};
		for (const key of Object.keys(value)) {
			const item = value[key];
			if (item === undefined) continue;
			if (SENSITIVE_TEXT_KEYS.has(key) && typeof item === 'string') {
				if (mode === 'redact') {
					if (key === 'key' && !isPrintableKey(item)) {
						out[key] = item;
					} else {
						out[key] = '[redacted]';
						out.redacted = true;
					}
				} else {
					const truncated = truncateText(item);
					out[key] = truncated.value;
					if (truncated.truncated) out.textTruncated = true;
				}
				continue;
			}
			out[key] = redactDataForPrivacy(item, mode, depth + 1);
		}
		return out;
	}

	// Keep data JSON-safe and within the configured record budget. Instead of
	// ever throwing on a large payload, drop or shorten fields and mark the
	// payload with data.truncated=true.
	function fitDataToBudget(data, maxBytes) {
		let out = jsonSafe(data);
		if (!isPlainObject(out)) out = { value: out };
		const measure = () => byteLength(JSON.stringify(out));
		if (measure() <= maxBytes) return out;
		let truncated = false;
		// First shorten long strings.
		for (const key of Object.keys(out)) {
			if (typeof out[key] === 'string' && out[key].length > 24) {
				out[key] = out[key].slice(0, 24);
				truncated = true;
				if (measure() + 24 <= maxBytes) break;
			}
		}
		if (measure() > maxBytes) {
			for (const key of Object.keys(out)) {
				if (['truncated', 'stage', 'isTrusted', 'synthetic'].includes(key)) continue;
				delete out[key];
				truncated = true;
				if (measure() + 20 <= maxBytes) break;
			}
		}
		if (truncated) out.truncated = true;
		if (measure() > maxBytes) out = { truncated: true };
		return out;
	}

	const registry = new Map();
	const vmRecords = new Map();
	const destroyedVmIds = new Set();
	const sessionsById = new Map();

	function registerModule(definition) {
		const operation = 'registerModule';
		if (!isPlainObject(definition)) {
			throw diagError('FORGE_DIAG_BAD_MODULE', 'module definition must be an object', { operation });
		}
		const allowed = ['apiVersion', 'id', 'version', 'title', 'description', 'requires', 'optional', 'actions', 'setup', 'validateOptions'];
		const extras = Object.keys(definition).filter((key) => !allowed.includes(key));
		if (extras.length) {
			throw diagError('FORGE_DIAG_BAD_MODULE', `module definition has unknown keys: ${extras.join(', ')}`, { operation });
		}
		if (definition.apiVersion !== 1) {
			throw diagError('FORGE_DIAG_BAD_MODULE', 'module apiVersion must be 1', { operation });
		}
		if (typeof definition.id !== 'string' || !/^[a-z][a-z0-9-]{0,31}$/.test(definition.id) || definition.id === CORE_MODULE_ID) {
			throw diagError('FORGE_DIAG_BAD_MODULE', 'module id must be a lowercase identifier of 1..32 characters', { operation });
		}
		if (registry.has(definition.id)) {
			throw diagError('FORGE_DIAG_MODULE_DUPLICATE', `module '${definition.id}' is already registered`, {
				operation, module: definition.id, recoverable: true,
			});
		}
		if (!isNonEmptyString(definition.version, 32) || !/^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/.test(definition.version)) {
			throw diagError('FORGE_DIAG_BAD_MODULE', 'module version must be a semantic version string', { operation, module: definition.id });
		}
		if (!isNonEmptyString(definition.title, 128)) {
			throw diagError('FORGE_DIAG_BAD_MODULE', 'module title must be a non-empty string', { operation, module: definition.id });
		}
		if (definition.description !== undefined && typeof definition.description !== 'string') {
			throw diagError('FORGE_DIAG_BAD_MODULE', 'module description must be a string', { operation, module: definition.id });
		}
		for (const field of ['requires', 'optional', 'actions']) {
			const value = definition[field];
			if (!Array.isArray(value) || value.some((item) => typeof item !== 'string')) {
				throw diagError('FORGE_DIAG_BAD_MODULE', `module ${field} must be an array of strings`, { operation, module: definition.id });
			}
		}
		if (definition.requires.some((layer) => !LAYERS.includes(layer))) {
			throw diagError('FORGE_DIAG_BAD_MODULE', 'module requires contains an unknown layer', { operation, module: definition.id });
		}
		if (definition.optional.some((layer) => !LAYERS.includes(layer))) {
			throw diagError('FORGE_DIAG_BAD_MODULE', 'module optional contains an unknown layer', { operation, module: definition.id });
		}
		if (new Set(definition.actions).size !== definition.actions.length || definition.actions.some((a) => !/^[a-z][a-zA-Z0-9-]{0,31}$/.test(a))) {
			throw diagError('FORGE_DIAG_BAD_MODULE', 'module actions must be unique lowercase identifiers', { operation, module: definition.id });
		}
		if (typeof definition.setup !== 'function') {
			throw diagError('FORGE_DIAG_BAD_MODULE', 'module setup must be a function', { operation, module: definition.id });
		}
		if (definition.validateOptions !== undefined && typeof definition.validateOptions !== 'function') {
			throw diagError('FORGE_DIAG_BAD_MODULE', 'module validateOptions must be a function', { operation, module: definition.id });
		}
		const descriptor = Object.freeze({
			apiVersion: definition.apiVersion,
			id: definition.id,
			version: definition.version,
			title: definition.title,
			description: definition.description || '',
			requires: Object.freeze(definition.requires.slice()),
			optional: Object.freeze(definition.optional.slice()),
			actions: Object.freeze(definition.actions.slice()),
			setup: definition.setup,
			validateOptions: definition.validateOptions || null,
		});
		registry.set(descriptor.id, descriptor);
		let removed = false;
		return () => {
			if (removed) return;
			removed = true;
			if (registry.get(descriptor.id) === descriptor) registry.delete(descriptor.id);
		};
	}

	function listModules() {
		return [...registry.values()].map((def) => ({
			id: def.id, version: def.version, apiVersion: def.apiVersion, title: def.title,
			description: def.description, requires: def.requires.slice(), optional: def.optional.slice(),
			actions: def.actions.slice(),
		}));
	}

	function resolveVm(vmOrId, operation) {
		if (typeof vmOrId === 'string') {
			const record = vmRecords.get(vmOrId);
			if (!record) {
				if (destroyedVmIds.has(vmOrId)) {
					throw diagError('FORGE_DIAG_VM_DESTROYED', `VM '${vmOrId}' has been destroyed`, { operation, recoverable: false });
				}
				throw diagError('FORGE_DIAG_VM_UNKNOWN', `unknown VM '${vmOrId}'`, { operation, recoverable: true });
			}
			if (record.destroyed) {
				throw diagError('FORGE_DIAG_VM_DESTROYED', `VM '${vmOrId}' has been destroyed`, { operation, recoverable: false });
			}
			return record;
		}
		if (vmOrId === null || typeof vmOrId !== 'object') {
			throw diagError('FORGE_DIAG_VM_UNKNOWN', 'attach expects a live ForgeVM object or VM id', { operation, recoverable: true });
		}
		for (const record of vmRecords.values()) {
			if (record.vmRef?.deref() === vmOrId) {
				if (record.destroyed) {
					throw diagError('FORGE_DIAG_VM_DESTROYED', `VM '${record.id}' has been destroyed`, { operation, recoverable: false });
				}
				return record;
			}
		}
		throw diagError('FORGE_DIAG_VM_UNKNOWN', 'the object is not a live ForgeVM managed by this SDK', { operation, recoverable: true });
	}

	function vmNameOf(vm) {
		try {
			const sys = typeof vm?.system === 'function' ? vm.system() : vm?._system;
			return typeof sys?.name === 'string' ? sys.name : 'unknown';
		} catch (_) {
			return 'unknown';
		}
	}

	function vmStateOf(vm) {
		try {
			const state = typeof vm?.state === 'function' ? vm.state() : 'unknown';
			return typeof state === 'string' ? state : 'unknown';
		} catch (_) {
			return 'unknown';
		}
	}

	function registerVm(vm) {
		const id = randomId('vm');
		const record = {
			id,
			vmRef: typeof WeakRef === 'function' ? new WeakRef(vm) : { deref: () => vm },
			name: vmNameOf(vm),
			destroyed: false,
			sessions: new Set(),
			displayListeners: new Set(),
			bridge: null,
			nativeHub: null,
		};
		vmRecords.set(id, record);
		return id;
	}

	function displayListenersFor(record) {
		return record ? record.displayListeners : null;
	}

	function notifyDisplayChange(vm) {
		for (const record of vmRecords.values()) {
			if (record.vmRef?.deref() !== vm) continue;
			const canvas = vm?._displayCanvas || null;
			for (const listener of [...record.displayListeners]) {
				try { listener(canvas); } catch (_) { /* isolated */ }
			}
			if (record.nativeHub) record.nativeHub.sourceChanged();
			break;
		}
	}

	function onVmDestroying(vm) {
		for (const record of vmRecords.values()) {
			if (record.vmRef?.deref() !== vm) continue;
			for (const session of [...record.sessions]) session._detachInternal('vm-destroy');
			if (record.nativeHub) record.nativeHub.detachEmulator();
			break;
		}
	}

	function onVmDestroyed(vm) {
		for (const record of vmRecords.values()) {
			if (record.vmRef?.deref() !== vm) continue;
			record.destroyed = true;
			destroyedVmIds.add(record.id);
			if (record.nativeHub) {
				record.nativeHub.teardown();
				record.nativeHub = null;
			}
			nativeHubByVm.delete(record.id);
			break;
		}
	}

	function getBridge(vmRecord) {
		if (vmRecord.bridge) return vmRecord.bridge;
		const raw = vmRecord.vmRef?.deref()?._raw;
		const symbol = typeof Symbol === 'function' ? Symbol.for('forge.inspector.bridge') : null;
		const bridge = raw && symbol ? raw[symbol] : null;
		vmRecord.bridge = bridge || null;
		return vmRecord.bridge;
	}

	function defaultSessionStatus(session) {
		const modules = session ? [...session._modules.values()].map((mod) => moduleStatusView(mod)) : [];
		let status = 'ok';
		for (const mod of modules) {
			if (statusOrder[mod.status] > statusOrder[status]) status = mod.status;
		}
		return {
			state: session?._state || 'disposed',
			status,
			modules,
			dropped: session ? session._droppedSummary() : { total: 0, events: 0, native: 0, findings: 0 },
			since: session?._since || 0,
		};
	}

	function moduleStatusView(mod) {
		const coverage = [...mod.coverage.values()].map((item) => clone(item));
		const probes = [...mod.probes.values()].map((probe) => clone(probe));
		const view = {
			id: mod.definition.id,
			version: mod.definition.version,
			status: mod.status,
			reasonCode: mod.reasonCode,
			summary: mod.summary,
			coverage,
			probes,
		};
		if (mod.lastError) view.lastError = clone(mod.lastError);
		return view;
	}

	function normalizeAttachOptions(options, operation) {
		if (options === undefined) options = {};
		if (!isPlainObject(options)) {
			throw diagError('FORGE_DIAG_BAD_REQUEST', 'attach options must be an object', { operation });
		}
		const allowed = ['modules', 'moduleOptions', 'buffer', 'privacy'];
		const extras = Object.keys(options).filter((key) => !allowed.includes(key));
		if (extras.length) {
			throw diagError('FORGE_DIAG_INVALID_OPTION', `unknown attach option(s): ${extras.join(', ')}`, { operation, details: { keys: extras } });
		}
		let modules = options.modules === undefined ? ['keyboard'] : options.modules;
		if (!Array.isArray(modules) || modules.some((id) => typeof id !== 'string')) {
			throw diagError('FORGE_DIAG_INVALID_OPTION', 'modules must be an array of module ids', { operation });
		}
		modules = [...new Set(modules)];
		for (const id of modules) {
			if (!registry.has(id)) {
				throw diagError('FORGE_DIAG_MODULE_UNKNOWN', `unknown diagnostics module '${id}'`, {
					operation, module: id, recoverable: true,
				});
			}
		}
		let bufferIn = options.buffer === undefined ? {} : options.buffer;
		if (!isPlainObject(bufferIn)) {
			throw diagError('FORGE_DIAG_INVALID_OPTION', 'buffer must be an object', { operation });
		}
		const bufferExtras = Object.keys(bufferIn).filter((key) => !['events', 'findings', 'recordBytes'].includes(key));
		if (bufferExtras.length) {
			throw diagError('FORGE_DIAG_INVALID_OPTION', `unknown buffer option(s): ${bufferExtras.join(', ')}`, { operation });
		}
		const buffer = {
			events: bufferIn.events === undefined ? 4096 : bufferIn.events,
			findings: bufferIn.findings === undefined ? 64 : bufferIn.findings,
			recordBytes: bufferIn.recordBytes === undefined ? 2048 : bufferIn.recordBytes,
		};
		if (!isIntegerIn(buffer.events, MIN_EVENTS, MAX_EVENTS)) {
			throw diagError('FORGE_DIAG_INVALID_OPTION', `buffer.events must be an integer in ${MIN_EVENTS}..${MAX_EVENTS}`, { operation });
		}
		if (!isIntegerIn(buffer.findings, 1, MAX_FINDINGS)) {
			throw diagError('FORGE_DIAG_INVALID_OPTION', `buffer.findings must be an integer in 1..${MAX_FINDINGS}`, { operation });
		}
		if (!isIntegerIn(buffer.recordBytes, 64, MAX_RECORD_BYTES)) {
			throw diagError('FORGE_DIAG_INVALID_OPTION', `buffer.recordBytes must be an integer in 64..${MAX_RECORD_BYTES}`, { operation });
		}
		const privacyIn = options.privacy === undefined ? {} : options.privacy;
		if (!isPlainObject(privacyIn)) {
			throw diagError('FORGE_DIAG_INVALID_OPTION', 'privacy must be an object', { operation });
		}
		const privacyExtras = Object.keys(privacyIn).filter((key) => key !== 'text');
		if (privacyExtras.length) {
			throw diagError('FORGE_DIAG_INVALID_OPTION', `unknown privacy option(s): ${privacyExtras.join(', ')}`, { operation });
		}
		const text = privacyIn.text === undefined ? 'redact' : privacyIn.text;
		if (text !== 'redact' && text !== 'literal') {
			throw diagError('FORGE_DIAG_INVALID_OPTION', "privacy.text must be 'redact' or 'literal'", { operation });
		}
		let moduleOptionsIn = options.moduleOptions === undefined ? {} : options.moduleOptions;
		if (!isPlainObject(moduleOptionsIn)) {
			throw diagError('FORGE_DIAG_INVALID_OPTION', 'moduleOptions must be an object', { operation });
		}
		for (const key of Object.keys(moduleOptionsIn)) {
			if (!modules.includes(key)) {
				throw diagError('FORGE_DIAG_INVALID_OPTION', `moduleOptions contains options for an unselected module '${key}'`, { operation, module: key });
			}
		}
		const moduleOptions = {};
		for (const id of modules) {
			const raw = moduleOptionsIn[id] === undefined ? {} : moduleOptionsIn[id];
			if (!isPlainObject(raw)) {
				throw diagError('FORGE_DIAG_INVALID_OPTION', `moduleOptions.${id} must be an object`, { operation, module: id });
			}
			const def = registry.get(id);
			let validated = { ...raw };
			if (def.validateOptions) {
				try {
					const out = def.validateOptions({ ...raw });
					if (out !== undefined) validated = out;
				} catch (error) {
					if (error instanceof ForgeDiagnosticsError) {
						throw diagError(error.code, error.message, {
							...error.details, operation, module: id, recoverable: true, cause: error,
						});
					}
					throw diagError('FORGE_DIAG_INVALID_OPTION', `invalid moduleOptions.${id}: ${error.message}`, {
						operation, module: id, recoverable: true, cause: error,
					});
				}
			}
			moduleOptions[id] = validated;
		}
		return { modules, moduleOptions, buffer, privacy: { text } };
	}

	async function attach(vmOrId, options) {
		const operation = 'attach';
		const vmRecord = resolveVm(vmOrId, operation);
		const normalized = normalizeAttachOptions(options, operation);
		const session = new InspectorSession(vmRecord, normalized);
		sessionsById.set(session.id, session);
		vmRecord.sessions.add(session);
		try {
			await session._start(operation);
			return session;
		} catch (error) {
			session._detachInternal('attach-failed');
			sessionsById.delete(session.id);
			vmRecord.sessions.delete(session);
			if (error instanceof ForgeDiagnosticsError) throw error;
			throw diagError('FORGE_DIAG_PROBE_FAILED', `cannot attach diagnostics: ${error?.message || error}`, {
				operation, recoverable: true, cause: error instanceof Error ? error : null,
			});
		}
	}

	function listVms() {
		const out = [];
		for (const record of [...vmRecords.values()]) {
			if (record.destroyed) continue;
			const vm = record.vmRef?.deref();
			if (!vm) continue;
			out.push({
				id: record.id,
				name: record.name,
				state: vmStateOf(vm),
				attachedSessions: record.sessions.size,
			});
		}
		return out;
	}

	function listSessions() {
		return [...sessionsById.values()].map((session) => ({
			id: session.id,
			vmId: session._vmId,
			state: session._state,
			modules: session._moduleIds,
		}));
	}

	// One native-ring consumer per VM. Multiple sessions/modules on the same VM
	// share head/tail consumption so records are never lost to a competing
	// consumer; each decoder receives every record and filters by its own type.
	function createNativeHub(vmRecord) {
		const decoders = new Set();
		const ownerSessions = new Set();
		let emu = null;
		let descriptor = null;
		let timer = null;
		let lastDropped = 0;
		let readyUnsubscribe = null;
		let decoderSequence = 0;

		function stopTimer() {
			if (timer !== null) { clearInterval(timer); timer = null; }
		}

		function startTimer() {
			if (timer !== null || decoders.size === 0) return;
			timer = setInterval(() => {
				try { pollNow(); } catch (_) { /* safe on main thread */ }
			}, NATIVE_POLL_INTERVAL_MS);
			timer.unref?.();
		}

		function detachEmulator() {
			if (readyUnsubscribe) { try { readyUnsubscribe(); } catch (_) {} readyUnsubscribe = null; }
			if (descriptor && typeof descriptor.setEnabled === 'function') {
				try { descriptor.setEnabled(false); } catch (_) {}
			}
			emu = null;
			descriptor = null;
			lastDropped = 0;
		}

		function attachEmulator(nextEmu) {
			if (emu === nextEmu && descriptor) return;
			if (readyUnsubscribe) { try { readyUnsubscribe(); } catch (_) {} readyUnsubscribe = null; }
			emu = nextEmu || null;
			descriptor = null;
			lastDropped = 0;
			if (emu && typeof emu.add_listener === 'function' && !emu.ready) {
				const onReady = () => {
					refresh();
					if (descriptor?.available && decoders.size > 0) {
						primeRing();
						startTimer();
						pollNow();
					}
				};
				try {
					emu.add_listener('emulator-loaded', onReady);
					readyUnsubscribe = () => emu?.remove_listener?.('emulator-loaded', onReady);
				} catch (_) { /* best effort */ }
			}
			refresh();
			if (descriptor?.available && decoders.size > 0) {
				primeRing();
				startTimer();
			}
		}

		function primeRing() {
			if (!descriptor?.available) return;
			try {
				descriptor.setEnabled?.(false);
				const drain = descriptor.read();
				if (drain && typeof drain.dropped === 'number') lastDropped = drain.dropped >>> 0;
				descriptor.setEnabled?.(true);
			} catch (_) { /* unavailable */ }
		}

		function refresh() {
			if (descriptor) return descriptor;
			if (!emu) return null;
			let candidate = null;
			try {
				if (typeof emu.inspectorNative === 'function') candidate = emu.inspectorNative();
			} catch (error) {
				candidate = { available: false, reason: 'PROBE_THREW', info: null, error: String(error?.message || error) };
			}
			if (!candidate) return null;
			// The wrapper returns an uncached NOT_READY placeholder before the
			// module is initialized; retry later instead of caching it.
			if (!candidate.available && candidate.reason === 'MODULE_NOT_READY') return candidate;
			descriptor = candidate;
			if (descriptor.available && typeof descriptor.setEnabled === 'function' && decoders.size > 0) {
				descriptor.setEnabled(true);
			}
			return descriptor;
		}

		function noteDropped(dropped) {
			const current = (dropped || 0) >>> 0;
			const delta = (current - lastDropped) >>> 0;
			if (delta > 0 && delta < 0x80000000) {
				for (const session of ownerSessions) session._noteNativeDropped(delta);
			}
			lastDropped = current;
		}

		function pollNow() {
			const current = refresh();
			if (!current?.available) return;
			let result;
			try { result = current.read(); } catch (_) { return; }
			if (!result) return;
			noteDropped(result.dropped);
			const records = Array.isArray(result.records) ? result.records : [];
			for (const record of records) {
				for (const entry of [...decoders]) {
					try { entry.decoder(record); } catch (_) { /* module error isolated */ }
				}
			}
		}

		return {
			vmId: vmRecord.id,
			attachEmulator,
			detachEmulator,
			refresh,
			pollNow,
			addDecoder(moduleId, decoder, session) {
				const entry = { token: '', moduleId, decoder, session };
				const remove = addDecoderEntry(entry);
				return remove;
			},
			get descriptor() { return descriptor; },
			get emulator() { return emu; },
			setEnabled(enabled) {
				if (descriptor?.available) {
					try { descriptor.setEnabled?.(Boolean(enabled) && decoders.size > 0); } catch (_) {}
				}
			},
			sourceChanged() {
				// Display/canvas changes do not replace the WASM module; re-check
				// the probe descriptor lazily on the next poll instead of caching
				// a stale NOT_READY placeholder.
				refresh();
			},
			teardown() {
				stopTimer();
				if (descriptor?.available) { try { descriptor.setEnabled(false); } catch (_) {} }
				if (readyUnsubscribe) { try { readyUnsubscribe(); } catch (_) {} readyUnsubscribe = null; }
				decoders.clear();
				ownerSessions.clear();
				emu = null;
				descriptor = null;
			},
		};

		function addDecoderEntry(entry) {
			const first = decoders.size === 0;
			entry.token = `dec_${++decoderSequence}`;
			decoders.add(entry);
			ownerSessions.add(entry.session);
			refresh();
			if (descriptor?.available) {
				if (first) primeRing();
				startTimer();
				pollNow();
			}
			return () => {
				decoders.delete(entry);
				let owned = false;
				for (const item of decoders) if (item.session === entry.session) owned = true;
				if (!owned) ownerSessions.delete(entry.session);
				if (decoders.size === 0) {
					stopTimer();
					if (descriptor?.available) { try { descriptor.setEnabled(false); } catch (_) {} }
				}
			};
		}
	}

	function getNativeHub(vmRecord) {
		let hub = vmRecord.nativeHub;
		if (!hub) {
			hub = createNativeHub(vmRecord);
			vmRecord.nativeHub = hub;
			nativeHubByVm.set(vmRecord.id, hub);
		}
		// Keep the hub in sync with the emulator lifecycle even when a session
		// only uses DOM probes. The bridge emits the current emulator now.
		const bridge = getBridge(vmRecord);
		if (bridge && !hub._bridgeBound) {
			hub._bridgeBound = true;
			if (typeof bridge.onEmulator === 'function') {
				try {
					bridge.onEmulator((emu) => {
						if (emu) hub.attachEmulator(emu);
						else hub.detachEmulator();
					});
				} catch (_) { /* bridge optional */ }
			}
		}
		if (!hub.emulator) {
			const emu = bridge && typeof bridge.emulator === 'function' ? bridge.emulator() : null;
			if (emu) hub.attachEmulator(emu);
		}
		return hub;
	}

	function makeEmulatorHandle(session, emu, mod) {
		return Object.freeze({
			module: () => emu || null,
			onReady(callback) {
				if (typeof callback !== 'function' || !emu) return () => {};
				if (emu.ready) { callback(); return () => {}; }
				if (typeof emu.add_listener === 'function') {
					const handler = () => { try { callback(); } catch (_) { /* isolated */ } };
					try {
						emu.add_listener('emulator-loaded', handler);
						return () => { try { emu.remove_listener?.('emulator-loaded', handler); } catch (_) {} };
					} catch (_) { return () => {}; }
				}
				return () => {};
			},
			nativeProbe: () => session._nativeProbe(mod),
			onWrapperEvent(callback) {
				if (typeof callback !== 'function' || !emu || typeof emu.add_inspector_event_listener !== 'function') return () => {};
				try {
					const off = emu.add_inspector_event_listener(callback);
					return typeof off === 'function' ? off : () => {};
				} catch (_) { return () => {}; }
			},
			emscripten() {
				try {
					const status = emu && typeof emu.inspectorEmscripten === 'function' ? emu.inspectorEmscripten() : null;
					if (status && typeof status === 'object') return status;
				} catch (_) { /* fall through */ }
				return { hookPresent: false, registrations: [], wrapper: false };
			},
		});
	}

	class InspectorSession {
		constructor(vmRecord, options) {
			this._vmRecord = vmRecord;
			this._vmId = vmRecord.id;
			this._id = randomId('insp');
			this._state = 'attaching';
			this._options = options;
			this._limits = Object.freeze({
				maxEvents: options.buffer.events,
				maxFindings: options.buffer.findings,
				maxRecordBytes: options.buffer.recordBytes,
			});
			this._privacy = Object.freeze({ text: options.privacy.text });
			this._moduleIds = options.modules.slice();
			this._modules = new Map();
			this._events = [];
			this._nextSeq = 1;
			this._findings = [];
			this._nextFindingSeq = 1;
			this._ledger = new Map();
			this._ledgerOrder = [];
			this._droppedEvents = 0;
			this._droppedNative = 0;
			this._droppedFindings = 0;
			this._overflows = 0;
			this._gaps = [];
			this._lastPollDropped = 0;
			this._lastPollDroppedTotal = 0;
			this._notifyScheduled = false;
			this._traceStates = new Map();
			this._traceOrder = [];
			this._findingIds = new Set();
			this._subscribers = new Set();
			this._disposers = [];
			this._since = epochNow();
			this._perfStart = perfNow();
			this._capturedAt = null;
			this._frozenSnapshot = null;
			this._frozenReport = null;
			for (const id of this._moduleIds) {
				const definition = registry.get(id);
				if (!definition) continue;
				this._modules.set(id, {
					definition,
					id,
					status: 'ok',
					requested: { status: 'ok', reasonCode: null, summary: 'active' },
					reasonCode: null,
					summary: 'active',
					coverage: new Map(),
					probes: new Map(),
					lastError: null,
					lastEmitted: null,
					ctx: null,
					impl: null,
					emulatorListeners: new Set(),
				});
			}
		}

		get id() { return this._id; }
		get vmId() { return this._vmId; }

		_ts() {
			const value = perfNow() - this._perfStart;
			return value < 0 ? 0 : Math.round(value * 1000) / 1000;
		}

		_assertNotDisposed(operation) {
			if (this._state === 'disposed' || this._state === 'disposing') {
				throw diagError('FORGE_DIAG_SESSION_DISPOSED', `diagnostics session is ${this._state}`, {
					operation, recoverable: false,
				});
			}
		}

		_droppedSummary() {
			return {
				total: this._droppedEvents + this._droppedNative,
				events: this._droppedEvents,
				native: this._droppedNative,
				findings: this._droppedFindings,
			};
		}

		_noteNativeDropped(count) {
			const delta = Math.max(0, Number(count) || 0);
			if (!delta) return;
			this._droppedNative += delta;
			this._overflows += 1;
			this._markAllTracesInvalid('BUFFER_OVERFLOW');
			this._refreshModulesAfterOverflow(true);
		}

		_refreshModulesAfterOverflow(notify) {
			if (!this._modules) return;
			for (const mod of this._modules.values()) {
				try { this._recomputeModuleStatus(mod, notify); } catch (_) { /* isolated */ }
			}
		}

		async _start(operation) {
			for (const mod of this._modules.values()) {
				mod.ctx = this._makeContext(mod);
				try {
					const impl = mod.definition.setup(mod.ctx, clone(this._options.moduleOptions[mod.id] || {}));
					if (!impl || typeof impl !== 'object') throw new Error('setup(ctx) must return an object');
					if (impl.start !== undefined && typeof impl.start !== 'function') throw new Error('module start must be a function');
					if (impl.invoke !== undefined && typeof impl.invoke !== 'function') throw new Error('module invoke must be a function');
					if (impl.dispose !== undefined && typeof impl.dispose !== 'function') throw new Error('module dispose must be a function');
					mod.impl = impl;
				} catch (error) {
					this._moduleContractError(mod, 'SETUP_FAILED', error);
				}
			}
			for (const mod of this._modules.values()) {
				if (!mod.impl || typeof mod.impl.start !== 'function') continue;
				try {
					await mod.impl.start();
				} catch (error) {
					this._moduleContractError(mod, 'START_FAILED', error);
				}
			}
			this._state = 'active';
			for (const mod of this._modules.values()) {
				this._recomputeModuleStatus(mod, false);
			}
		}

		_makeContext(mod) {
			const session = this;
			const vmRecord = this._vmRecord;
			const nativeProbe = () => this._nativeProbe(mod);
			const context = {
				apiVersion: 1,
				sessionId: this._id,
				vmId: this._vmId,
				limits: this._limits,
				privacy: this._privacy,
				emit(draft) {
					try { return session._emitFromModule(mod, draft); }
					catch (error) { session._moduleContractError(mod, error?.code || 'EMIT_FAILED', error); return null; }
				},
				addFinding(draft) {
					try { return session._addFindingFromModule(mod, draft); }
					catch (error) { session._moduleContractError(mod, error?.code || 'FINDING_FAILED', error); return null; }
				},
				setStatus(input) {
					try {
						if (!isPlainObject(input)) throw diagError('FORGE_DIAG_BAD_REQUEST', 'setStatus expects an object');
						const extras = Object.keys(input).filter((key) => !['status', 'reasonCode', 'summary'].includes(key));
						if (extras.length) throw diagError('FORGE_DIAG_BAD_REQUEST', `setStatus has unknown keys: ${extras.join(', ')}`);
						if (!STATUSES.includes(input.status)) throw diagError('FORGE_DIAG_BAD_REQUEST', 'invalid module status');
						if (input.reasonCode !== undefined && input.reasonCode !== null && typeof input.reasonCode !== 'string') throw diagError('FORGE_DIAG_BAD_REQUEST', 'reasonCode must be a string or null');
						if (input.summary !== undefined && typeof input.summary !== 'string') throw diagError('FORGE_DIAG_BAD_REQUEST', 'summary must be a string');
						mod.requested = {
							status: input.status,
							reasonCode: input.reasonCode ?? null,
							summary: (input.summary ?? '').slice(0, 512),
						};
						if (input.status !== 'error') mod.lastError = null;
						session._recomputeModuleStatus(mod, true);
					} catch (error) {
						session._moduleContractError(mod, error?.code || 'STATUS_FAILED', error);
					}
				},
				setCoverage(layer, state, detail) {
					try {
						if (!LAYERS.includes(layer)) throw diagError('FORGE_DIAG_BAD_REQUEST', `unknown coverage layer '${layer}'`);
						if (!COVERAGE_STATES.includes(state)) throw diagError('FORGE_DIAG_BAD_REQUEST', `invalid coverage state '${state}'`);
						const entry = { layer, state };
						if (detail !== undefined && detail !== null) entry.detail = String(detail).slice(0, 256);
						mod.coverage.set(layer, entry);
						session._recomputeModuleStatus(mod, true);
					} catch (error) {
						session._moduleContractError(mod, error?.code || 'COVERAGE_FAILED', error);
					}
				},
				registerProbe(probe) {
					try {
						if (!isPlainObject(probe)) throw diagError('FORGE_DIAG_BAD_REQUEST', 'probe must be an object');
						const extras = Object.keys(probe).filter((key) => !['id', 'layer', 'version', 'kind'].includes(key));
						if (extras.length) throw diagError('FORGE_DIAG_BAD_REQUEST', `probe has unknown keys: ${extras.join(', ')}`);
						if (!isNonEmptyString(probe.id, 96) || probe.id.includes('@')) throw diagError('FORGE_DIAG_BAD_REQUEST', 'probe id must be a non-empty string without @');
						if (!LAYERS.includes(probe.layer)) throw diagError('FORGE_DIAG_BAD_REQUEST', 'probe layer is invalid');
						if (!isNonEmptyString(probe.version, 32) || !/^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/.test(probe.version)) throw diagError('FORGE_DIAG_BAD_REQUEST', 'probe version must be a semantic version');
						if (!isNonEmptyString(probe.kind, 48)) throw diagError('FORGE_DIAG_BAD_REQUEST', 'probe kind must be a non-empty string');
						const key = `${probe.id}@${probe.version}`;
						mod.probes.set(key, { id: probe.id, layer: probe.layer, version: probe.version, kind: probe.kind });
						return key;
					} catch (error) {
						session._moduleContractError(mod, error?.code || 'PROBE_FAILED', error);
						return null;
					}
				},
				onVmEvent(name, listener) {
					if (!isNonEmptyString(name, 64) || typeof listener !== 'function') {
						throw diagError('FORGE_DIAG_BAD_REQUEST', 'onVmEvent expects an event name and a function');
					}
					const raw = vmRecord.vmRef?.deref()?._raw;
					if (!raw || typeof raw.event !== 'function') return () => {};
					let active = true;
					let unsubscribe = null;
					unsubscribe = raw.event(name, (payload) => {
						if (!active || session._state === 'disposed' || session._state === 'disposing') return;
						try {
							listener({
								name: payload?.name || name,
								type: payload?.type,
								code: payload?.code ?? 0,
								message: String(payload?.message ?? payload?.msg ?? ''),
							});
						} catch (error) {
							session._moduleContractError(mod, 'VM_LISTENER_FAILED', error);
						}
					});
					const off = () => {
						if (!active) return;
						active = false;
						try { unsubscribe?.(); } catch (_) {}
					};
					session._disposers.push(off);
					return off;
				},
				onEmulator(listener) {
					if (typeof listener !== 'function') throw diagError('FORGE_DIAG_BAD_REQUEST', 'onEmulator expects a function');
					let active = true;
					const deliver = (emu) => {
						if (!active || session._state === 'disposed' || session._state === 'disposing') return;
						try { listener(makeEmulatorHandle(session, emu, mod)); }
						catch (error) { session._moduleContractError(mod, 'EMULATOR_LISTENER_FAILED', error); }
					};
					const bridge = getBridge(vmRecord);
					getNativeHub(vmRecord);
					let unsubscribe = () => {};
					if (bridge && typeof bridge.onEmulator === 'function') {
						try { unsubscribe = bridge.onEmulator((emu) => deliver(emu)) || (() => {}); }
						catch (_) { deliver(null); }
					} else {
						deliver(bridge && typeof bridge.emulator === 'function' ? bridge.emulator() : null);
					}
					const off = () => {
						if (!active) return;
						active = false;
						try { unsubscribe(); } catch (_) {}
					};
					session._disposers.push(off);
					return off;
				},
				nativeProbe,
				onDispose(fn) {
					if (typeof fn !== 'function') throw diagError('FORGE_DIAG_BAD_REQUEST', 'onDispose expects a function');
					session._disposers.push(fn);
				},
				// Additional controlled capabilities used by the built-in probes.
				getCanvas() {
					const vm = vmRecord.vmRef?.deref();
					if (vm?._displayCanvas) return vm._displayCanvas;
					const bridge = getBridge(vmRecord);
					try { return bridge && typeof bridge.canvas === 'function' ? bridge.canvas() : null; }
					catch (_) { return null; }
				},
				onDisplayChange(listener) {
					if (typeof listener !== 'function') throw diagError('FORGE_DIAG_BAD_REQUEST', 'onDisplayChange expects a function');
					vmRecord.displayListeners.add(listener);
					const off = () => vmRecord.displayListeners.delete(listener);
					session._disposers.push(off);
					return off;
				},
				ptyInput() {
					const bridge = getBridge(vmRecord);
					try {
						if (bridge && typeof bridge.ptyInput === 'function') {
							const value = bridge.ptyInput();
							if (value && typeof value === 'object') return { count: Number(value.count) || 0, lastAt: Number(value.lastAt) || 0 };
						}
					} catch (_) {}
					return { count: 0, lastAt: 0 };
				},
				getDropped() { return session._droppedSummary(); },
				getDiagnosticsInfo() { return { sdkVersion: SDK_VERSION, apiVersion: 1, sessionId: session._id, vmId: session._vmId }; },
			};
			return Object.freeze(context);
		}

		_recomputeModuleStatus(mod, notify, options = {}) {
			const prevStatus = mod.status;
			const prevReason = mod.reasonCode;
			const prevSummary = mod.summary;
			let status = mod.requested?.status || 'ok';
			let reasonCode = mod.requested?.reasonCode ?? null;
			let summary = mod.requested?.summary || '';
			if (mod.lastError) {
				status = 'error';
				reasonCode = mod.lastError.code || 'MODULE_ERROR';
				summary = mod.lastError.message || 'module error';
			} else if (this._overflows > 0 && status === 'ok') {
				// A ring that dropped events cannot keep claiming full health.
				status = 'warn';
				reasonCode = 'EVENT_RING_OVERFLOW';
				summary = 'events were dropped; affected traces are inconclusive';
			}
			if (!notify) { /* callers may use notify=false for initial state */ }
			mod.status = status;
			mod.reasonCode = reasonCode;
			mod.summary = summary;
			const changed = prevStatus !== status || prevReason !== reasonCode || prevSummary !== summary;
			if (changed && notify && this._state === 'active' && !options.silent) {
				this._emitCore('inspector.module.status', {
					module: mod.id,
					previousStatus: prevStatus,
					status,
					reasonCode,
					summary,
					coverage: [...mod.coverage.values()].map((item) => clone(item)),
				}, status === 'error' ? 'error' : 'info');
			}
		}

		_moduleStatus(mod) {
			return moduleStatusView(mod);
		}

		_traceState(traceId) {
			if (!traceId) return null;
			let state = this._traceStates.get(traceId);
			if (!state) {
				state = { invalidReasons: new Set(), overflow: false };
				this._traceStates.set(traceId, state);
				this._traceOrder.push(traceId);
				if (this._traceOrder.length > 256) {
					const oldest = this._traceOrder.shift();
					if (oldest !== traceId) this._traceStates.delete(oldest);
				}
			}
			return state;
		}

		_markTraceInvalid(traceId, reason) {
			if (!traceId) return;
			const state = this._traceState(traceId);
			if (!state) return;
			if (reason === 'BUFFER_OVERFLOW') state.overflow = true;
			state.invalidReasons.add(reason || 'TRACE_INVALIDATED');
		}

		_markAllTracesInvalid(reason) {
			for (const traceId of this._traceStates.keys()) this._markTraceInvalid(traceId, reason);
		}

		_traceInvalidReasons(traceId) {
			const state = traceId ? this._traceStates.get(traceId) : null;
			return state ? [...state.invalidReasons] : [];
		}

		_moduleContractError(mod, code, error) {
			if (!mod || this._state === 'disposed' || this._state === 'disposing') return;
			const err = error instanceof ForgeDiagnosticsError
				? error
				: diagError(code || 'FORGE_DIAG_PROBE_FAILED', String(error?.message || error || 'module contract violation'), {
					operation: 'module', module: mod.id, recoverable: true,
				});
			const record = {
				code: err.code || code || 'FORGE_DIAG_PROBE_FAILED',
				message: String(err.message || 'module contract violation').slice(0, 512),
				at: this._ts(),
			};
			mod.lastError = record;
			this._recomputeModuleStatus(mod, true);
			this._emitCore('inspector.module.error', {
				module: mod.id,
				code: record.code,
				message: record.message,
			}, 'error');
		}

		_emitCore(type, data, severity = 'info') {
			if (this._state === 'disposed' || this._state === 'disposing') return null;
			const seq = this._nextSeq++;
			const event = {
				schema: EVENT_SCHEMA,
				id: `evt_${this._id}_${seq}`,
				seq,
				sessionId: this._id,
				ts: this._ts(),
				module: CORE_MODULE_ID,
				type,
				layer: 'dom',
				severity: severity || 'info',
				evidence: { kind: 'inferred', probe: CORE_PROBE, proof: 'none', matchedTo: null },
				data: fitDataToBudget(jsonSafe(data), this._limits.maxRecordBytes),
			};
			this._storeEvent(event);
			return { id: event.id, seq: event.seq, ts: event.ts };
		}

		_emitFromModule(mod, draft) {
			if (this._state === 'disposed' || this._state === 'disposing') return null;
			if (!isPlainObject(draft)) {
				throw diagError('FORGE_DIAG_BAD_REQUEST', 'event draft must be an object', {
					operation: 'emit', module: mod.id, recoverable: true,
				});
			}
			const allowed = ['type', 'layer', 'severity', 'traceId', 'traceStep', 'sourceTs', 'sourceClock', 'evidence', 'data'];
			const extras = Object.keys(draft).filter((key) => !allowed.includes(key) && key !== 'schema' && key !== 'module');
			if (extras.length) {
				throw diagError('FORGE_DIAG_BAD_REQUEST', `event draft has unknown keys: ${extras.join(', ')}`, {
					operation: 'emit', module: mod.id, recoverable: true,
				});
			}
			if (!isNonEmptyString(draft.type, 96) || !/^[a-z][a-z0-9-]*(?:\.[a-z0-9-]+)+$/.test(draft.type)) {
				throw diagError('FORGE_DIAG_BAD_REQUEST', 'event type must be a dotted lowercase identifier', {
					operation: 'emit', module: mod.id, recoverable: true,
				});
			}
			if (!LAYERS.includes(draft.layer)) {
				throw diagError('FORGE_DIAG_BAD_REQUEST', 'event layer is invalid', {
					operation: 'emit', module: mod.id, recoverable: true,
				});
			}
			let severity = draft.severity === undefined ? 'info' : draft.severity;
			if (!SEVERITIES.includes(severity)) {
				throw diagError('FORGE_DIAG_BAD_REQUEST', 'event severity is invalid', {
					operation: 'emit', module: mod.id, recoverable: true,
				});
			}
			if (draft.traceId !== undefined && (!isNonEmptyString(draft.traceId, 128) || !/^[A-Za-z][A-Za-z0-9_.:-]*$/.test(draft.traceId))) {
				throw diagError('FORGE_DIAG_BAD_REQUEST', 'traceId must be a non-empty identifier', {
					operation: 'emit', module: mod.id, recoverable: true,
				});
			}
			if (draft.traceStep !== undefined && (!Number.isInteger(draft.traceStep) || draft.traceStep < 0 || draft.traceStep > 0x7fffffff)) {
				throw diagError('FORGE_DIAG_BAD_REQUEST', 'traceStep must be a non-negative integer', {
					operation: 'emit', module: mod.id, recoverable: true,
				});
			}
			if (draft.sourceTs !== undefined) {
				if (typeof draft.sourceTs !== 'number' || !Number.isFinite(draft.sourceTs) || draft.sourceTs < 0) {
					throw diagError('FORGE_DIAG_BAD_REQUEST', 'sourceTs must be a finite non-negative number', {
						operation: 'emit', module: mod.id, recoverable: true,
					});
				}
				if (!['performance.now', 'dom.timeStamp', 'emscripten.now', 'qemu.clock', 'guest.clock', 'unknown'].includes(draft.sourceClock)) {
					throw diagError('FORGE_DIAG_BAD_REQUEST', 'sourceClock is required and must be a supported clock when sourceTs is set', {
						operation: 'emit', module: mod.id, recoverable: true,
					});
				}
			} else if (draft.sourceClock !== undefined && !['performance.now', 'dom.timeStamp', 'emscripten.now', 'qemu.clock', 'guest.clock', 'unknown'].includes(draft.sourceClock)) {
				throw diagError('FORGE_DIAG_BAD_REQUEST', 'sourceClock is invalid', {
					operation: 'emit', module: mod.id, recoverable: true,
				});
			}
			const ev = draft.evidence;
			if (!isPlainObject(ev) || !EVIDENCE_KINDS.includes(ev.kind) || !PROOFS.includes(ev.proof)) {
				throw diagError('FORGE_DIAG_BAD_REQUEST', 'evidence must contain valid kind and proof', {
					operation: 'emit', module: mod.id, recoverable: true,
				});
			}
			const evExtras = Object.keys(ev).filter((key) => !['kind', 'probe', 'proof', 'matchedTo'].includes(key));
			if (evExtras.length) {
				throw diagError('FORGE_DIAG_BAD_REQUEST', `evidence has unknown keys: ${evExtras.join(', ')}`, {
					operation: 'emit', module: mod.id, recoverable: true,
				});
			}
			if (!isNonEmptyString(ev.probe, 128) || !ev.probe.includes('@')) {
				throw diagError('FORGE_DIAG_BAD_REQUEST', 'evidence.probe must be a registered probe id@version', {
					operation: 'emit', module: mod.id, recoverable: true,
				});
			}
			if (ev.kind === 'observed') {
				if (ev.proof !== 'direct') {
					throw diagError('FORGE_DIAG_BAD_MODULE', 'observed evidence requires proof=direct', {
						operation: 'emit', module: mod.id, recoverable: true,
					});
				}
				const probe = mod.probes.get(ev.probe);
				if (!probe) {
					throw diagError('FORGE_DIAG_BAD_MODULE', `probe '${ev.probe}' is not registered by module '${mod.id}'`, {
						operation: 'emit', module: mod.id, recoverable: true,
					});
				}
				if (probe.layer !== draft.layer) {
					throw diagError('FORGE_DIAG_BAD_MODULE', `probe '${ev.probe}' observes layer '${probe.layer}', not '${draft.layer}'`, {
						operation: 'emit', module: mod.id, recoverable: true,
					});
				}
			} else if (ev.kind === 'correlated') {
				if (!['matched-key', 'matched-time', 'matched-key-time'].includes(ev.proof)) {
					throw diagError('FORGE_DIAG_BAD_REQUEST', 'correlated evidence requires a matched proof', {
						operation: 'emit', module: mod.id, recoverable: true,
					});
				}
				if (!isNonEmptyString(ev.matchedTo, 200)) {
					throw diagError('FORGE_DIAG_BAD_REQUEST', 'correlated evidence requires matchedTo', {
						operation: 'emit', module: mod.id, recoverable: true,
					});
				}
				const matched = this._ledger.get(ev.matchedTo);
				if (!matched) {
					throw diagError('FORGE_DIAG_BAD_REQUEST', `correlated evidence references unknown event '${ev.matchedTo}'`, {
						operation: 'emit', module: mod.id, recoverable: true,
					});
				}
				if (draft.traceId && matched.traceId && matched.traceId !== draft.traceId) {
					throw diagError('FORGE_DIAG_BAD_REQUEST', 'correlated evidence must reference an event in the same trace', {
						operation: 'emit', module: mod.id, recoverable: true,
					});
				}
			} else if (ev.matchedTo !== undefined && ev.matchedTo !== null) {
				if (!isNonEmptyString(ev.matchedTo, 200)) {
					throw diagError('FORGE_DIAG_BAD_REQUEST', 'evidence.matchedTo must be an event id or null', {
						operation: 'emit', module: mod.id, recoverable: true,
					});
				}
			}
			if (!isPlainObject(draft.data)) {
				throw diagError('FORGE_DIAG_BAD_REQUEST', 'event data must be a plain object', {
					operation: 'emit', module: mod.id, recoverable: true,
				});
			}
			let data = jsonSafe(draft.data);
			if (!isPlainObject(data)) data = { value: data };
			if (data.isTrusted === false) data.synthetic = true;
			if (data.synthetic === true) severity = 'warn';
			const redacted = redactDataForPrivacy(data, this._privacy.text);
			if (!isPlainObject(redacted)) {
				data = { value: redacted };
			} else {
				data = redacted;
			}
			data = fitDataToBudget(data, this._limits.maxRecordBytes);
			if (this._privacy.text === 'redact' && data.redacted === true) {
				// Mark that literal text was removed (the marker itself is not sensitive).
			}
			const seq = this._nextSeq++;
			const event = {
				schema: EVENT_SCHEMA,
				id: `evt_${this._id}_${seq}`,
				seq,
				sessionId: this._id,
				ts: this._ts(),
			};
			if (draft.sourceTs !== undefined) event.sourceTs = draft.sourceTs;
			if (draft.sourceClock !== undefined) event.sourceClock = draft.sourceClock;
			event.module = mod.id;
			event.type = draft.type;
			event.layer = draft.layer;
			event.severity = severity;
			if (draft.traceId !== undefined) event.traceId = draft.traceId;
			if (draft.traceStep !== undefined) event.traceStep = draft.traceStep;
			event.evidence = {
				kind: ev.kind,
				probe: ev.probe,
				proof: ev.proof,
				matchedTo: ev.matchedTo ?? null,
			};
			event.data = data;
			if (event.traceId) this._traceState(event.traceId);
			this._storeEvent(event);
			return { id: event.id, seq: event.seq, ts: event.ts };
		}

		_storeEvent(event) {
			while (this._events.length >= this._limits.maxEvents) {
				const dropped = this._events.shift();
				this._droppedEvents += 1;
				this._overflows += 1;
				if (dropped?.traceId) this._markTraceInvalid(dropped.traceId, 'BUFFER_OVERFLOW');
				// Keep status views honest immediately, without recursive core
				// emissions from inside the store path.
				this._refreshModulesAfterOverflow(false);
			}
			this._events.push(event);
			this._ledger.set(event.id, event);
			this._ledgerOrder.push(event.id);
			const ledgerLimit = Math.max(1024, this._limits.maxEvents * 4);
			while (this._ledgerOrder.length > ledgerLimit) {
				const oldId = this._ledgerOrder.shift();
				const old = this._ledger.get(oldId);
				if (old && old.traceId) {
					for (const finding of this._findings) {
						if (finding.traceId === old.traceId && finding.verdict === 'pass') {
							this._markTraceInvalid(old.traceId, 'EVIDENCE_EVICTED');
							break;
						}
					}
				}
				this._ledger.delete(oldId);
			}
			this._scheduleSubscribers(event.seq);
		}

		_validateEventFilter(filter) {
			if (filter === undefined) return {};
			if (!isPlainObject(filter)) {
				throw diagError('FORGE_DIAG_INVALID_OPTION', 'filter must be an object', { operation: 'poll', recoverable: true });
			}
			const allowed = ['module', 'traceId', 'minSeverity', 'after', 'limit'];
			const extras = Object.keys(filter).filter((key) => !allowed.includes(key));
			if (extras.length) {
				throw diagError('FORGE_DIAG_INVALID_OPTION', `unknown filter option(s): ${extras.join(', ')}`, { operation: 'poll', recoverable: true });
			}
			const out = {};
			if (filter.module !== undefined) {
				if (!isNonEmptyString(filter.module, 64)) throw diagError('FORGE_DIAG_INVALID_OPTION', 'filter.module must be a non-empty string', { operation: 'poll' });
				out.module = filter.module;
			}
			if (filter.traceId !== undefined) {
				if (!isNonEmptyString(filter.traceId, 128)) throw diagError('FORGE_DIAG_INVALID_OPTION', 'filter.traceId must be a non-empty string', { operation: 'poll' });
				out.traceId = filter.traceId;
			}
			if (filter.minSeverity !== undefined) {
				if (!SEVERITIES.includes(filter.minSeverity)) throw diagError('FORGE_DIAG_INVALID_OPTION', 'filter.minSeverity is invalid', { operation: 'poll' });
				out.minSeverity = filter.minSeverity;
			}
			return out;
		}

		_buildBatch(after, limit, filter, forOnEvent, previousDropped) {
			const events = this._events;
			const latestSeq = this._nextSeq - 1;
			let effectiveAfter = after;
			if (effectiveAfter === undefined) {
				effectiveAfter = events.length ? events[0].seq - 1 : latestSeq;
			}
			if (!Number.isInteger(effectiveAfter) || effectiveAfter < 0) {
				throw diagError('FORGE_DIAG_INVALID_OPTION', 'poll.after must be a non-negative integer seq', {
					operation: forOnEvent ? 'onEvent' : 'poll', recoverable: true,
				});
			}
			if (limit === undefined) limit = Math.min(256, this._limits.maxEvents);
			if (!Number.isInteger(limit) || limit < 1 || limit > 10000) {
				throw diagError('FORGE_DIAG_INVALID_OPTION', 'poll.limit must be an integer in 1..10000', {
					operation: forOnEvent ? 'onEvent' : 'poll', recoverable: true,
				});
			}
			const oldestSeq = events.length ? events[0].seq : latestSeq + 1;
			const oldestCursor = events.length ? oldestSeq : effectiveAfter + 1;
			const overflow = Boolean(events.length && effectiveAfter < oldestSeq - 1);
			const selected = [];
			if (events.length && effectiveAfter < latestSeq) {
				const minRank = filter.minSeverity ? SEVERITY_RANK[filter.minSeverity] : -1;
				for (const event of events) {
					if (event.seq <= effectiveAfter) continue;
					if (filter.module && event.module !== filter.module) continue;
					if (filter.traceId && event.traceId !== filter.traceId) continue;
					if (filter.minSeverity && SEVERITY_RANK[event.severity] < minRank) continue;
					selected.push(clone(event));
					if (selected.length >= limit) break;
				}
			}
			const nextCursor = selected.length ? selected[selected.length - 1].seq : effectiveAfter;
			const droppedSummary = this._droppedSummary();
			const totalDropped = droppedSummary.total + droppedSummary.findings;
			const batch = {
				schema: BATCH_SCHEMA,
				sessionId: this._id,
				events: selected,
				nextCursor,
				oldestCursor,
				dropped: { total: totalDropped, sinceLast: Math.max(0, totalDropped - (previousDropped || 0)) },
				overflow,
				status: this._statusView(),
			};
			if (overflow) {
				batch.gap = { from: effectiveAfter + 1, to: oldestSeq - 1 };
				batch.overflow = true;
			}
			if (forOnEvent) batch.onEvent = true;
			return batch;
		}

		_scheduleSubscribers(seq) {
			if (!this._subscribers || this._subscribers.size === 0) return;
			let pending = false;
			for (const sub of this._subscribers) {
				if (sub.active && sub.cursor < seq) { pending = true; break; }
			}
			if (!pending || this._notifyScheduled) return;
			this._notifyScheduled = true;
			Promise.resolve().then(() => this._flushSubscribers()).catch(() => { /* isolated */ });
		}

		_flushSubscribers() {
			this._notifyScheduled = false;
			if (this._state === 'disposed' || this._state === 'disposing') return;
			for (const sub of [...this._subscribers]) {
				if (!sub.active) continue;
				let batch;
				try {
					batch = this._buildBatch(sub.cursor, sub.limit, sub.filter, true, sub.seenDropped);
				} catch (_) {
					continue;
				}
				sub.cursor = batch.nextCursor;
				sub.seenDropped = batch.dropped.total;
				try { sub.listener(clone(batch)); } catch (_) { /* listener exceptions are isolated */ }
			}
			// Events may have been emitted by a listener; schedule one more drain.
			if (this._subscribers.size) {
				let more = false;
				for (const sub of this._subscribers) {
					if (sub.active && this._events.length && sub.cursor < this._events[this._events.length - 1].seq) { more = true; break; }
				}
				if (more) {
					this._notifyScheduled = true;
					Promise.resolve().then(() => this._flushSubscribers()).catch(() => {});
				}
			}
		}

		_normalizeFindingEvidence(item, traceId) {
			if (!isPlainObject(item)) {
				throw diagError('FORGE_DIAG_BAD_REQUEST', 'finding evidence entries must be objects', {
					operation: 'addFinding', module: 'keyboard', recoverable: true,
				});
			}
			const eventId = item.eventId;
			if (!isNonEmptyString(eventId, 200)) {
				throw diagError('FORGE_DIAG_BAD_REQUEST', 'finding evidence requires eventId', {
					operation: 'addFinding', recoverable: true,
				});
			}
			const ledgerEvent = this._ledger.get(eventId);
			if (ledgerEvent) {
				if (traceId && ledgerEvent.traceId && ledgerEvent.traceId !== traceId) {
					throw diagError('FORGE_DIAG_BAD_REQUEST', 'finding evidence must belong to the finding trace', {
						operation: 'addFinding', recoverable: true,
					});
				}
				return {
					eventId: ledgerEvent.id,
					layer: ledgerEvent.layer,
					type: ledgerEvent.type,
					seq: ledgerEvent.seq,
					traceStep: ledgerEvent.traceStep ?? null,
					kind: ledgerEvent.evidence.kind,
					probe: ledgerEvent.evidence.probe,
				};
			}
			// The event may have been evicted from the JS ring. Preserve the
			// module's header copy, but require it to be well-formed JSON.
			if (!isNonEmptyString(item.type, 96) || !LAYERS.includes(item.layer) || !Number.isInteger(item.seq) || item.seq < 1 ||
				!EVIDENCE_KINDS.includes(item.kind) || !isNonEmptyString(item.probe, 128) || !item.probe.includes('@')) {
				throw diagError('FORGE_DIAG_BAD_REQUEST', 'finding evidence header is malformed or refers to an unknown event', {
					operation: 'addFinding', recoverable: true,
				});
			}
			const header = {
				eventId, layer: item.layer, type: item.type, seq: item.seq,
				traceStep: Number.isInteger(item.traceStep) ? item.traceStep : null,
				kind: item.kind, probe: item.probe,
			};
			return header;
		}

		_normalizeEvidenceHeader(item) {
			if (item === null || item === undefined) return null;
			if (!isPlainObject(item)) {
				throw diagError('FORGE_DIAG_BAD_REQUEST', 'finding header must be an object', {
					operation: 'addFinding', recoverable: true,
				});
			}
			const extras = Object.keys(item).filter((key) => !['layer', 'eventId', 'type', 'seq'].includes(key));
			if (extras.length) {
				throw diagError('FORGE_DIAG_BAD_REQUEST', `finding header has unknown keys: ${extras.join(', ')}`, {
					operation: 'addFinding', recoverable: true,
				});
			}
			if (!LAYERS.includes(item.layer) || !isNonEmptyString(item.eventId, 200) || !isNonEmptyString(item.type, 96) ||
				!Number.isInteger(item.seq) || item.seq < 1) {
				throw diagError('FORGE_DIAG_BAD_REQUEST', 'finding header is malformed', {
					operation: 'addFinding', recoverable: true,
				});
			}
			return { layer: item.layer, eventId: item.eventId, type: item.type, seq: item.seq };
		}

		_enforceFinding(mod, draft, normalized) {
			const reasons = new Set(normalized.incompleteReasons);
			let verdict = normalized.verdict;
			const traceId = normalized.traceId;
			const traceInvalid = this._traceInvalidReasons(traceId);
			for (const reason of traceInvalid) reasons.add(reason);

			const actualEvents = [];
			for (const header of normalized.evidence) {
				const ev = this._ledger.get(header.eventId);
				if (ev && (!traceId || ev.traceId === traceId)) actualEvents.push(ev);
			}
			const traceEvents = traceId ? this._events.filter((ev) => ev.traceId === traceId) : [];
			const candidates = actualEvents.length ? actualEvents : traceEvents;

			if (mod.id === 'keyboard') {
				const domKeydown = candidates.find((ev) => ev.type === 'keyboard.dom.observed' && ev.data?.stage !== 'canvas-target' && ev.data?.isTrusted === true && ev.data?.synthetic !== true && String(ev.data?.eventType || ev.data?.type || 'keydown').includes('down'));
				const domAnyDown = domKeydown || candidates.find((ev) => ev.type === 'keyboard.dom.observed' && ev.data?.isTrusted === true && ev.data?.synthetic !== true && ev.data?.stage === 'canvas-target' && String(ev.data?.eventType || ev.data?.type || 'keydown').includes('down'));
				const emscripten = candidates.find((ev) => ev.type === 'keyboard.emscripten.callback' && ev.data?.eventType === 'keydown' && ev.data?.isTrusted === true && ev.data?.synthetic !== true && ev.data?.callbackResult !== 'threw');
				const qemuInput = candidates.find((ev) => ev.type === 'keyboard.qemu.input' && ev.data?.down === true && ev.data?.thread === 'qemu-pthread');
				const ps2Enqueue = candidates.find((ev) => ev.type === 'keyboard.qemu.ps2' && ev.data?.stage === 'enqueue');
				const ps2Irq = candidates.find((ev) => ev.type === 'keyboard.qemu.ps2' && ev.data?.stage === 'irq-raise');
				const mapped = qemuInput ? qemuInput.data?.mapped !== false : false;
				// A trusted DOM keydown is enough to judge a DOM-layer failure or
				// an unmapped QEMU key. Full-chain pass/other failures additionally
				// require the direct Emscripten callback event.
				const domTrusted = Boolean(domAnyDown);
				const trusted = Boolean(domTrusted && emscripten);

				const stageEvents = [domAnyDown, emscripten, qemuInput, ps2Enqueue, ps2Irq];
				const stageNames = ['dom', 'emscripten', 'qemu-input', 'ps2-enqueue', 'ps2-irq'];

				if (verdict === 'pass') {
					let ok = Boolean(normalized.confidence === 'observed' || normalized.confidence === 'correlated');
					if (!ok) reasons.add('UNVERIFIED_CONFIDENCE');
					if (!trusted) { ok = false; reasons.add('UNTRUSTED_OR_SYNTHETIC_INPUT'); }
					if (!domAnyDown || !emscripten) { ok = false; reasons.add('INCOMPLETE_CHAIN'); }
					if (!qemuInput) { ok = false; reasons.add('QEMU_INPUT_NOT_OBSERVED'); }
					if (qemuInput && !mapped) { ok = false; reasons.add('QEMU_UNMAPPED'); }
					if (!ps2Enqueue) { ok = false; reasons.add('PS2_NOT_ENQUEUED'); }
					if (!ps2Irq) { ok = false; reasons.add('PS2_IRQ_NOT_RAISED'); }
					if (traceInvalid.length) ok = false;
					if (reasons.size) ok = false;
					for (const stageEvent of stageEvents) {
						if (!stageEvent) continue;
						if (stageEvent.evidence?.kind === 'inferred') { ok = false; reasons.add('INFERRED_EVIDENCE'); }
					}
					if (!ok) {
						verdict = 'inconclusive';
						reasons.add('VERDICT_UNVERIFIED');
					}
				} else if (verdict === 'fail') {
					let ok = true;
					// Fail is about the first missing stage, so the trusted prefix
					// only has to contain the DOM event (full-chain failures check
					// the remaining prefix explicitly below).
					if (!domTrusted) { ok = false; reasons.add('UNTRUSTED_OR_SYNTHETIC_INPUT'); }
					if (!normalized.lastObserved) { ok = false; reasons.add('MISSING_LAST_OBSERVED'); }
					if (!normalized.firstMissing) { ok = false; reasons.add('MISSING_FIRST_MISSING'); }
					if (normalized.confidence === 'inferred') { ok = false; reasons.add('INFERRED_CONFIDENCE'); }
					if (traceInvalid.length) ok = false;
					if (reasons.size) ok = false;
					if (normalized.code === 'KEY_DOM_TARGET_OUTSIDE_CANVAS') {
						if (!domAnyDown) { ok = false; reasons.add('DOM_EVENT_NOT_OBSERVED'); }
					} else if (normalized.code === 'KEY_QEMU_UNMAPPED') {
						if (!domAnyDown || !emscripten || !qemuInput) { ok = false; reasons.add('INCOMPLETE_CHAIN'); }
						if (qemuInput && qemuInput.data?.mapped !== false) { ok = false; reasons.add('QEMU_KEY_WAS_MAPPED'); }
					} else if (normalized.code === 'KEY_PS2_NOT_ENQUEUED') {
						// QEMU accepted/mapped the key, but the PS/2 controller never
						// enqueued a scancode; the observed prefix stops at QEMU input.
						if (!domAnyDown || !emscripten || !qemuInput) { ok = false; reasons.add('INCOMPLETE_CHAIN'); }
						if (qemuInput && qemuInput.data?.mapped === false) { ok = false; reasons.add('QEMU_KEY_WAS_UNMAPPED'); }
					} else if (normalized.code === 'KEY_PS2_IRQ_NOT_RAISED') {
						// Enqueue happened but IRQ1 was not observed inside the window.
						if (!domAnyDown || !emscripten || !qemuInput || !ps2Enqueue) { ok = false; reasons.add('INCOMPLETE_CHAIN'); }
						if (qemuInput && qemuInput.data?.mapped === false) { ok = false; reasons.add('QEMU_KEY_WAS_UNMAPPED'); }
					} else if (normalized.firstMissing) {
						const missingLayer = normalized.firstMissing.layer;
						const order = ['dom', 'emscripten', 'qemu', 'guest'];
						const missingIndex = order.indexOf(missingLayer);
						if (missingIndex < 0) { ok = false; reasons.add('INVALID_FIRST_MISSING'); }
						else {
							const requiredPrefix = order.slice(0, missingIndex);
							if (requiredPrefix.includes('dom') && !domAnyDown) { ok = false; reasons.add('DOM_EVENT_NOT_OBSERVED'); }
							if (requiredPrefix.includes('emscripten') && !emscripten) { ok = false; reasons.add('EMSCRIPTEN_CALLBACK_NOT_OBSERVED'); }
							if (requiredPrefix.includes('qemu') && (!qemuInput || !ps2Enqueue)) { ok = false; reasons.add('QEMU_STAGE_NOT_OBSERVED'); }
						}
						// The probe for the next required stage must be active.
						const missingProbeId = normalized.firstMissing.probeId;
						const probeKnown = [...mod.probes.values()].some((probe) => {
							const full = `${probe.id}@${probe.version}`;
							return full === missingProbeId || probe.id === missingProbeId;
						});
						const activeProbe = probeKnown && this._probeIsActive(mod, mod.coverage.get(missingLayer));
						if (!activeProbe) { ok = false; reasons.add('NEXT_STAGE_PROBE_INACTIVE'); }
					}
					if (!ok) {
						verdict = 'inconclusive';
						reasons.add('VERDICT_UNVERIFIED');
					}
				}
			} else {
				// Generic modules get the same core evidence discipline, without
				// assuming keyboard-specific stages.
				if (verdict === 'pass') {
					const hasObserved = normalized.confidence !== 'inferred' && normalized.evidence.some((item) => item.kind === 'observed') && reasons.size === 0 && traceInvalid.length === 0;
					if (!hasObserved) {
						verdict = 'inconclusive';
						reasons.add('VERDICT_UNVERIFIED');
					}
				} else if (verdict === 'fail') {
					if (!normalized.lastObserved) reasons.add('MISSING_LAST_OBSERVED');
					if (!normalized.firstMissing) reasons.add('MISSING_FIRST_MISSING');
					if (normalized.confidence === 'inferred') reasons.add('INFERRED_CONFIDENCE');
					const ok = normalized.confidence !== 'inferred' && normalized.evidence.length > 0 && Boolean(normalized.lastObserved) && Boolean(normalized.firstMissing) && reasons.size === 0 && traceInvalid.length === 0;
					if (!ok) {
						verdict = 'inconclusive';
						reasons.add('VERDICT_UNVERIFIED');
					}
				}
			}
			// A fail/pass with leftover reasons can never stand.
			if (verdict !== 'inconclusive' && reasons.size > 0) {
				verdict = 'inconclusive';
				reasons.add('VERDICT_UNVERIFIED');
			}
			if (draft.verdict !== verdict) {
				// The module attempted to overrule Core's evidence rules. Keep
				// the finding (as inconclusive) and degrade the module health.
				const prevRequested = mod.requested;
				if (prevRequested.status === 'ok') {
					// Overflow is the root cause when a full chain was invalidated by
					// dropped events; keep that reason visible on the module status.
					const overflow = this._overflows > 0;
					mod.requested = {
						status: 'warn',
						reasonCode: overflow ? 'EVENT_RING_OVERFLOW' : 'FINDING_DOWNGRADED',
						summary: overflow
							? 'events were dropped; affected traces are inconclusive'
							: 'a finding verdict was downgraded by Core evidence rules',
					};
				}
				for (const reason of reasons) if (typeof reason === 'string') continue;
				this._recomputeModuleStatus(mod, true);
			}
			return { verdict, incompleteReasons: [...reasons] };
		}

		_probeIsActive(mod, coverage) {
			return Boolean(coverage && coverage.state === 'observed') && mod.status !== 'error';
		}

		_addFindingFromModule(mod, draft) {
			if (this._state === 'disposed' || this._state === 'disposing') return null;
			if (!isPlainObject(draft)) {
				throw diagError('FORGE_DIAG_BAD_REQUEST', 'finding draft must be an object', {
					operation: 'addFinding', module: mod.id, recoverable: true,
				});
			}
			const allowed = ['code', 'verdict', 'summary', 'lastObserved', 'firstMissing', 'confidence', 'evidence', 'incompleteReasons', 'matchWindowMs', 'supersedes', 'traceId'];
			const extras = Object.keys(draft).filter((key) => !allowed.includes(key));
			if (extras.length) {
				throw diagError('FORGE_DIAG_BAD_REQUEST', `finding draft has unknown keys: ${extras.join(', ')}`, {
					operation: 'addFinding', module: mod.id, recoverable: true,
				});
			}
			if (!isNonEmptyString(draft.code, 64) || !/^[A-Z][A-Z0-9_]{2,63}$/.test(draft.code)) {
				throw diagError('FORGE_DIAG_BAD_REQUEST', 'finding code must be an uppercase identifier', {
					operation: 'addFinding', module: mod.id, recoverable: true,
				});
			}
			if (!VERDICTS.includes(draft.verdict)) {
				throw diagError('FORGE_DIAG_BAD_REQUEST', 'finding verdict is invalid', {
					operation: 'addFinding', module: mod.id, recoverable: true,
				});
			}
			if (!isNonEmptyString(draft.traceId, 128) || !/^[A-Za-z][A-Za-z0-9_.:-]*$/.test(draft.traceId)) {
				throw diagError('FORGE_DIAG_BAD_REQUEST', 'finding traceId is required', {
					operation: 'addFinding', module: mod.id, recoverable: true,
				});
			}
			if (typeof draft.summary !== 'string' || draft.summary.length > 512) {
				throw diagError('FORGE_DIAG_BAD_REQUEST', 'finding summary must be a string up to 512 characters', {
					operation: 'addFinding', module: mod.id, recoverable: true,
				});
			}
			if (!CONFIDENCES.includes(draft.confidence)) {
				throw diagError('FORGE_DIAG_BAD_REQUEST', 'finding confidence is invalid', {
					operation: 'addFinding', module: mod.id, recoverable: true,
				});
			}
			let incompleteReasons = draft.incompleteReasons === undefined ? [] : draft.incompleteReasons;
			if (!Array.isArray(incompleteReasons) || incompleteReasons.length > 24 ||
				incompleteReasons.some((reason) => typeof reason !== 'string' || !/^[A-Z][A-Z0-9_]{1,63}$/.test(reason))) {
				throw diagError('FORGE_DIAG_BAD_REQUEST', 'incompleteReasons must be an array of uppercase reason codes', {
					operation: 'addFinding', module: mod.id, recoverable: true,
				});
			}
			incompleteReasons = [...new Set(incompleteReasons)];
			if (!Array.isArray(draft.evidence) || draft.evidence.length > MAX_FINDING_EVIDENCE) {
				throw diagError('FORGE_DIAG_BAD_REQUEST', `finding evidence must be an array of at most ${MAX_FINDING_EVIDENCE} headers`, {
					operation: 'addFinding', module: mod.id, recoverable: true,
				});
			}
			const evidence = draft.evidence.map((item) => this._normalizeFindingEvidence(item, draft.traceId));
			const lastObserved = this._normalizeEvidenceHeader(draft.lastObserved);
			let firstMissing = null;
			if (draft.firstMissing !== undefined && draft.firstMissing !== null) {
				const fm = draft.firstMissing;
				if (!isPlainObject(fm)) throw diagError('FORGE_DIAG_BAD_REQUEST', 'firstMissing must be an object or null', { operation: 'addFinding' });
				const fmExtras = Object.keys(fm).filter((key) => !['layer', 'probeId', 'required'].includes(key));
				if (fmExtras.length || !LAYERS.includes(fm.layer) || !isNonEmptyString(fm.probeId, 160) || typeof fm.required !== 'boolean') {
					throw diagError('FORGE_DIAG_BAD_REQUEST', 'firstMissing is malformed', { operation: 'addFinding' });
				}
				firstMissing = { layer: fm.layer, probeId: fm.probeId, required: fm.required };
			}
			let matchWindowMs;
			if (draft.matchWindowMs !== undefined) {
				if (typeof draft.matchWindowMs !== 'number' || !Number.isFinite(draft.matchWindowMs) || draft.matchWindowMs <= 0 || draft.matchWindowMs > 60000) {
					throw diagError('FORGE_DIAG_BAD_REQUEST', 'matchWindowMs must be a finite number in (0, 60000]', { operation: 'addFinding' });
				}
				matchWindowMs = draft.matchWindowMs;
			}
			let supersedes;
			if (draft.supersedes !== undefined) {
				if (!isNonEmptyString(draft.supersedes, 128) || !this._findingIds.has(draft.supersedes)) {
					throw diagError('FORGE_DIAG_BAD_REQUEST', 'supersedes must reference a finding from this session', { operation: 'addFinding' });
				}
				supersedes = draft.supersedes;
			}
			if (incompleteReasons.includes('LATE_EVENT') && !supersedes) {
				// Late findings must explicitly supersede an earlier finding.
				incompleteReasons = incompleteReasons.filter((r) => r !== 'LATE_EVENT');
				incompleteReasons.push('SUPERSEDES_MISSING');
			}
			const normalized = {
				code: draft.code,
				traceId: draft.traceId,
				verdict: draft.verdict,
				summary: draft.summary,
				lastObserved,
				firstMissing,
				confidence: draft.confidence,
				evidence,
				incompleteReasons,
				matchWindowMs,
				supersedes,
			};
			const enforced = this._enforceFinding(mod, draft, normalized);
			const seq = this._nextFindingSeq++;
			const finding = {
				schema: FINDING_SCHEMA,
				id: `kf_${this._id}_${seq}`,
				seq,
				sessionId: this._id,
				module: mod.id,
				traceId: normalized.traceId,
				createdAt: this._ts(),
				verdict: enforced.verdict,
				code: normalized.code,
				summary: normalized.summary,
				lastObserved: normalized.lastObserved,
				firstMissing: normalized.firstMissing,
				confidence: normalized.confidence,
				evidence: normalized.evidence,
				incompleteReasons: enforced.incompleteReasons,
			};
			if (normalized.matchWindowMs !== undefined) finding.matchWindowMs = normalized.matchWindowMs;
			if (normalized.supersedes !== undefined) finding.supersedes = normalized.supersedes;
			if (finding.verdict !== normalized.verdict) {
				// Core record of the attempted claim is metadata only; never a raw payload.
				finding.downgradedFrom = draft.verdict;
			}
			while (this._findings.length >= this._limits.maxFindings) {
				this._findings.shift();
				this._droppedFindings += 1;
			}
			this._findings.push(finding);
			this._findingIds.add(finding.id);
			if (this._findingIds.size > Math.max(1024, this._limits.maxFindings * 8)) {
				const first = this._findingIds.values().next().value;
				this._findingIds.delete(first);
			}
			return clone(finding);
		}

		_nativeProbe(mod) {
			const hub = getNativeHub(this._vmRecord);
			const session = this;
			const probe = {
				get available() {
					const descriptor = hub.refresh();
					return Boolean(descriptor && descriptor.available);
				},
				get info() {
					const descriptor = hub.refresh();
					return descriptor && descriptor.info ? clone(descriptor.info) : null;
				},
				get reason() {
					const descriptor = hub.refresh();
					return descriptor ? (descriptor.reason || null) : 'EMULATOR_NOT_ATTACHED';
				},
				onRecord(moduleId, decoder) {
					if (typeof moduleId !== 'string' || typeof decoder !== 'function') {
						throw diagError('FORGE_DIAG_BAD_REQUEST', 'nativeProbe.onRecord expects a module id and decoder function', {
							operation: 'nativeProbe', module: mod.id,
						});
					}
					const remove = hub.addDecoder(moduleId, decoder, session);
					return remove;
				},
			};
			return probe;
		}

		_statusView() {
			const modules = [...this._modules.values()].map((mod) => moduleStatusView(mod));
			let status = 'ok';
			for (const mod of modules) {
				if (statusOrder[mod.status] > statusOrder[status]) status = mod.status;
			}
			return {
				state: this._state,
				status,
				modules,
				dropped: this._droppedSummary(),
				since: this._since,
			};
		}

		_buildSnapshot() {
			return {
				schema: SNAPSHOT_SCHEMA,
				capturedAt: this._capturedAt || epochNow(),
				sessionId: this._id,
				vmId: this._vmId,
				status: this._statusView(),
				limits: { ...this._limits },
				privacy: { ...this._privacy },
				dropped: this._droppedSummary(),
				gaps: clone(this._gaps),
				events: clone(this._events),
				findings: clone(this._findings),
			};
		}

		_buildReport() {
			const status = this._statusView();
			return {
				schema: REPORT_SCHEMA,
				generatedAt: epochNow(),
				sdkVersion: SDK_VERSION,
				session: {
					id: this._id,
					vmId: this._vmId,
					state: this._state,
					since: this._since,
					detachReason: this._detachReason || null,
				},
				status,
				limits: { ...this._limits },
				privacy: { ...this._privacy },
				dropped: this._droppedSummary(),
				gaps: clone(this._gaps),
				modules: status.modules,
				events: clone(this._events),
				findings: clone(this._findings),
			};
		}

		_freezeOutputs() {
			if (!this._frozenSnapshot) this._frozenSnapshot = clone(this._buildSnapshot());
			if (!this._frozenReport) this._frozenReport = clone(this._buildReport());
		}

		_detachInternal(reason) {
			if (this._state === 'disposing' || this._state === 'disposed') return;
			this._state = 'disposing';
			this._detachReason = reason || 'detached';
			for (const sub of this._subscribers) sub.active = false;
			this._subscribers.clear();
			const mods = [...this._modules.values()].reverse();
			for (const mod of mods) {
				if (mod.impl && typeof mod.impl.dispose === 'function') {
					try { mod.impl.dispose(); } catch (_) { /* isolated during teardown */ }
				}
				mod.impl = null;
			}
			for (const dispose of [...this._disposers].reverse()) {
				try { dispose(); } catch (_) { /* isolated */ }
			}
			this._disposers.length = 0;
			this._state = 'disposed';
			this._capturedAt = epochNow();
			this._freezeOutputs();
			this._events.length = 0;
			this._findings.length = 0;
			this._ledger.clear();
			this._ledgerOrder.length = 0;
			this._gaps.length = 0;
			this._traceStates.clear();
			this._traceOrder.length = 0;
			this._modules.clear();
			this._vmRecord.sessions.delete(this);
			sessionsById.delete(this._id);
		}

		status() {
			this._assertNotDisposed('status');
			return clone(this._statusView());
		}

		modules() {
			this._assertNotDisposed('modules');
			return [...this._modules.values()].map((mod) => clone(moduleStatusView(mod)));
		}

		module(id) {
			this._assertNotDisposed('module');
			if (typeof id !== 'string') throw diagError('FORGE_DIAG_BAD_REQUEST', 'module id must be a string', { operation: 'module' });
			const mod = this._modules.get(id);
			return mod ? clone(moduleStatusView(mod)) : null;
		}

		poll(options) {
			this._assertNotDisposed('poll');
			if (options === undefined) options = {};
			if (!isPlainObject(options)) throw diagError('FORGE_DIAG_INVALID_OPTION', 'poll options must be an object', { operation: 'poll' });
			const allowed = ['after', 'limit', 'module', 'traceId', 'minSeverity'];
			const extras = Object.keys(options).filter((key) => !allowed.includes(key));
			if (extras.length) throw diagError('FORGE_DIAG_INVALID_OPTION', `unknown poll option(s): ${extras.join(', ')}`, { operation: 'poll' });
			const filter = this._validateEventFilter({
				module: options.module, traceId: options.traceId, minSeverity: options.minSeverity,
			});
			const previousDropped = this._lastPollDroppedTotal || 0;
			const batch = this._buildBatch(options.after, options.limit, filter, false, previousDropped);
			this._lastPollDroppedTotal = batch.dropped.total;
			if (batch.gap) {
				this._gaps.push({ ...batch.gap, at: this._ts(), source: 'poll' });
				if (this._gaps.length > 32) this._gaps.shift();
			}
			return batch;
		}

		onEvent(listener, filter) {
			this._assertNotDisposed('onEvent');
			if (typeof listener !== 'function') throw diagError('FORGE_DIAG_BAD_REQUEST', 'onEvent expects a listener function', { operation: 'onEvent' });
			const normalizedFilter = this._validateEventFilter(filter);
			let limit = 256;
			if (filter?.limit !== undefined) {
				if (!Number.isInteger(filter.limit) || filter.limit < 1 || filter.limit > 10000) {
					throw diagError('FORGE_DIAG_INVALID_OPTION', 'onEvent limit must be an integer in 1..10000', { operation: 'onEvent' });
				}
				limit = filter.limit;
			}
			const sub = {
				listener,
				filter: normalizedFilter,
				limit,
				cursor: this._events.length ? this._events[this._events.length - 1].seq : this._nextSeq - 1,
				seenDropped: this._droppedSummary().total + this._droppedFindings,
				active: true,
			};
			this._subscribers.add(sub);
			return () => {
				sub.active = false;
				this._subscribers.delete(sub);
			};
		}

		findings(options) {
			this._assertNotDisposed('findings');
			if (options === undefined) options = {};
			if (!isPlainObject(options)) throw diagError('FORGE_DIAG_INVALID_OPTION', 'findings options must be an object', { operation: 'findings' });
			const allowed = ['after', 'traceId', 'verdict'];
			const extras = Object.keys(options).filter((key) => !allowed.includes(key));
			if (extras.length) throw diagError('FORGE_DIAG_INVALID_OPTION', `unknown findings option(s): ${extras.join(', ')}`, { operation: 'findings' });
			const after = options.after === undefined ? 0 : options.after;
			if (!Number.isInteger(after) || after < 0) throw diagError('FORGE_DIAG_INVALID_OPTION', 'findings.after must be a non-negative integer', { operation: 'findings' });
			if (options.traceId !== undefined && !isNonEmptyString(options.traceId, 128)) throw diagError('FORGE_DIAG_INVALID_OPTION', 'findings.traceId must be a non-empty string', { operation: 'findings' });
			if (options.verdict !== undefined && !VERDICTS.includes(options.verdict)) throw diagError('FORGE_DIAG_INVALID_OPTION', 'findings.verdict is invalid', { operation: 'findings' });
			return this._findings
				.filter((f) => f.seq > after && (!options.traceId || f.traceId === options.traceId) && (!options.verdict || f.verdict === options.verdict))
				.map((f) => clone(f));
		}

		async invoke(moduleId, action, params) {
			this._assertNotDisposed('invoke');
			if (!isNonEmptyString(moduleId, 64) || !isNonEmptyString(action, 64)) {
				throw diagError('FORGE_DIAG_BAD_REQUEST', 'invoke expects a module id and action', { operation: 'invoke' });
			}
			if (params !== undefined && !isPlainObject(params)) {
				throw diagError('FORGE_DIAG_INVALID_OPTION', 'invoke params must be an object', { operation: 'invoke', module: moduleId });
			}
			const mod = this._modules.get(moduleId);
			if (!mod) {
				throw diagError('FORGE_DIAG_MODULE_UNKNOWN', `module '${moduleId}' is not attached to this session`, {
					operation: 'invoke', module: moduleId, recoverable: true,
				});
			}
			if (!mod.definition.actions.includes(action)) {
				throw diagError('FORGE_DIAG_ACTION_UNSUPPORTED', `module '${moduleId}' has no action '${action}'`, {
					operation: 'invoke', module: moduleId, recoverable: true,
				});
			}
			if (!mod.impl || typeof mod.impl.invoke !== 'function') {
				throw diagError('FORGE_DIAG_ACTION_UNSUPPORTED', `module '${moduleId}' does not implement actions`, {
					operation: 'invoke', module: moduleId, recoverable: true,
				});
			}
			const controller = typeof AbortController === 'function' ? new AbortController() : null;
			let result;
			try {
				result = await mod.impl.invoke(action, params || {}, controller ? controller.signal : undefined);
			} catch (error) {
				if (error instanceof ForgeDiagnosticsError) throw error;
				const wrapped = diagError('FORGE_DIAG_PROBE_FAILED', `module action '${moduleId}.${action}' failed: ${error?.message || error}`, {
					operation: 'invoke', module: moduleId, recoverable: true, cause: error instanceof Error ? error : null,
				});
				this._moduleContractError(mod, 'ACTION_FAILED', error);
				throw wrapped;
			}
			return { ok: true, moduleId, action, result: jsonSafe(result) };
		}

		async detach() {
			this._detachInternal('detached');
		}

		snapshot() {
			if (this._state === 'disposed' || this._state === 'disposing') {
				if (!this._frozenSnapshot) this._freezeOutputs();
				return clone(this._frozenSnapshot);
			}
			this._capturedAt = epochNow();
			const snapshot = this._buildSnapshot();
			this._capturedAt = null;
			return clone(snapshot);
		}

		export() {
			if (this._state === 'disposed' || this._state === 'disposing') {
				if (!this._frozenReport) this._freezeOutputs();
				return clone(this._frozenReport);
			}
			return clone(this._buildReport());
		}
	}

	const publicApi = {
		attach,
		listVMs: listVms,
		sessions: listSessions,
		registerModule,
		listModules,
		errors: Object.freeze({ ForgeDiagnosticsError }),
		schemas: Object.freeze({
			event: EVENT_SCHEMA, batch: BATCH_SCHEMA, finding: FINDING_SCHEMA,
			snapshot: SNAPSHOT_SCHEMA, report: REPORT_SCHEMA,
		}),
	};
	const internal = Object.freeze({
		registerVm,
		notifyDisplayChange,
		onVmDestroying,
		onVmDestroyed,
		getNativeHub,
	});
	try {
		Object.defineProperty(publicApi, Symbol.for('forge.diagnostics.internal'), { value: internal, enumerable: false });
		Object.defineProperty(publicApi, Symbol.for('forge.diagnostics.classes'), { value: Object.freeze({ ForgeDiagnosticsError, InspectorSession }), enumerable: false });
	} catch (_) { /* symbols always available in target runtimes */ }
	return Object.freeze(publicApi);
}
