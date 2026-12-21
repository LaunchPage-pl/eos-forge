/* Forge Inspector DevTools bootstrap (https://forge.launchpage.pl/devtools.js).
 *
 * Lightweight, in-page helper. It never loads another WASM binary and never
 * opens a network connection: it only wraps the already loaded public SDK
 * (`window.Forge.diagnostics`) so a browser DevTools console can attach to the
 * current demo VM.
 *
 * Bootstrap (DevTools console on a page that uses the Forge SDK):
 *   const src = await (await fetch('https://forge.launchpage.pl/devtools.js')).text();
 *   (0, eval)(src);
 *   const s = await forgeTools.init();        // window.demoVm or registry
 *   s.help()                                  // quick commands
 *   s.arm();  // press key in VM canvas, then:
 *   s.chain(); s.findings(); s.export();
 *
 * Classic page usage is also supported:
 *   <script src="https://forge.launchpage.pl/devtools.js"></script>
 *   const session = await forgeTools.init(vm, { privacy: { text: 'redact' } });
 */
(function (root) {
	'use strict';

	var VERSION = '1.1.0';
	var SOURCE = 'https://forge.launchpage.pl/devtools.js';
	var lastSession = null;

	function forgeApi() {
		var api = root && root.Forge;
		if (!api) {
			throw new Error('forgeTools: window.Forge is not loaded on this page; open a page that uses the Forge SDK first');
		}
		if (!api.diagnostics || typeof api.diagnostics.attach !== 'function') {
			throw new Error('forgeTools: this Forge build has no diagnostics namespace (expected Forge.diagnostics)');
		}
		return api;
	}

	function isVmLike(value) {
		if (!value || typeof value !== 'object') return false;
		// ForgeVM stores the wrapped host VM and its diagnostics id.
		if ('_raw' in value && typeof value.state === 'function') return true;
		return false;
	}

	function isRegisteredVm(api, value) {
		if (!isVmLike(value)) return false;
		try {
			var list = api.diagnostics.listVMs();
			for (var i = 0; i < list.length; i++) {
				if (list[i].id === value._vmId) return true;
			}
		} catch (_) { /* fall through */ }
		return false;
	}

	function detectVm(api) {
		var demo = root && root.demoVm;
		if (demo !== undefined && demo !== null) {
			if (isRegisteredVm(api, demo)) return { vm: demo, via: 'window.demoVm' };
			// Not created by this SDK instance (e.g. a page variable from another
			// realm): let attach() report the precise error.
			if (typeof api.diagnostics.attach === 'function') {
				return { vm: demo, via: 'window.demoVm' };
			}
		}
		var vms = api.diagnostics.listVMs();
		if (!vms.length) return null;
		if (vms.length === 1) return { vm: vms[0].id, via: 'registry', entry: vms[0] };
		// Several live VMs: prefer a running one, otherwise the newest entry.
		for (var i = vms.length - 1; i >= 0; i--) {
			if (vms[i].state === 'running') return { vm: vms[i].id, via: 'registry', entry: vms[i] };
		}
		return { vm: vms[vms.length - 1].id, via: 'registry', entry: vms[vms.length - 1] };
	}

	function normalizeInitArgs(vmOrOptions, maybeOptions) {
		var options;
		if (isVmLike(vmOrOptions)) {
			options = maybeOptions;
			return { vm: vmOrOptions, explicit: true, options: options || {} };
		}
		// init() / init(options)
		options = vmOrOptions === undefined ? {} : vmOrOptions;
		if (options === null || typeof options !== 'object' || Array.isArray(options)) {
			throw new TypeError('forgeTools.init(vm?, options?): options must be an object');
		}
		return { vm: undefined, explicit: false, options: options };
	}

	function asArray(value) { return Array.isArray(value) ? value : []; }
	function hasConsole() { return root && root.console; }
	function log() { if (hasConsole() && typeof root.console.log === 'function') root.console.log.apply(root.console, arguments); }
	function table(rows) {
		if (!hasConsole()) return;
		if (typeof root.console.table === 'function') root.console.table(rows);
		else if (typeof root.console.log === 'function') root.console.log(rows);
	}

	function summarizeEvent(ev) {
		var p = ev && ev.payload && typeof ev.payload === 'object' ? ev.payload : {};
		var detail = p.reasonCode || p.code || p.key || p.text || p.message || '';
		if (p.qemuScancode !== undefined && p.qemuScancode !== null) detail += (detail ? ' ' : '') + 'sc=' + p.qemuScancode;
		if (p.irq !== undefined && p.irq !== null) detail += (detail ? ' ' : '') + 'irq=' + p.irq;
		if (p.guestPath) detail += (detail ? ' ' : '') + 'guest=' + p.guestPath;
		return {
			seq: ev.seq,
			ts: ev.ts,
			severity: ev.severity,
			type: ev.type,
			traceId: ev.traceId || '',
			step: p.traceStep === undefined ? '' : p.traceStep,
			probe: p.probe || ev.probeId || '',
			detail: detail,
		};
	}

	function traceSteps(events) {
		var steps = { 1: 'DOM', 2: 'Emscripten/SDL', 3: 'QEMU input', 4: 'PS/2 enqueue', 5: 'IRQ1', 6: 'Guest' };
		var byTrace = {};
		for (var i = 0; i < events.length; i++) {
			var ev = events[i];
			var tid = ev.traceId || '(no-trace)';
			if (!byTrace[tid]) byTrace[tid] = { traceId: tid, events: [], seen: {}, lastSeq: ev.seq, firstTs: ev.ts, lastTs: ev.ts, types: [] };
			var t = byTrace[tid];
			t.events.push(ev);
			t.lastSeq = ev.seq;
			t.lastTs = ev.ts;
			t.types.push(ev.type);
			var p = ev.payload && typeof ev.payload === 'object' ? ev.payload : {};
			var step = p.traceStep;
			if (step === 1 || /keyboard\.dom\./.test(ev.type)) t.seen[1] = ev.type;
			if (step === 2 || /keyboard\.emscripten\./.test(ev.type)) t.seen[2] = ev.type;
			if (step === 3 || /keyboard\.qemu\.input\./.test(ev.type)) t.seen[3] = ev.type;
			if (step === 4 || /keyboard\.qemu\.scancode\./.test(ev.type)) t.seen[4] = ev.type;
			if (step === 5 || /keyboard\.qemu\.irq\./.test(ev.type)) t.seen[5] = ev.type;
			if (step === 6 || /keyboard\.guest\./.test(ev.type)) t.seen[6] = ev.type;
		}
		var rows = [];
		var keys = Object.keys(byTrace);
		for (var k = 0; k < keys.length; k++) {
			var tr = byTrace[keys[k]];
			var row = { traceId: tr.traceId, events: tr.events.length, lastSeq: tr.lastSeq };
			for (var s = 1; s <= 6; s++) row[s + ':' + steps[s]] = tr.seen[s] ? 'yes' : '-';
			row.verdict = tr.seen[6] ? 'guest-observed' : (tr.seen[5] ? 'irq-seen' : (tr.seen[4] ? 'scancode-seen' : (tr.seen[3] ? 'qemu-input-seen' : (tr.seen[2] ? 'emscripten-seen' : (tr.seen[1] ? 'dom-only' : 'no-keyboard-step')))));
			rows.push(row);
		}
		return rows;
	}

	function downloadText(filename, text) {
		var doc = root && root.document;
		if (!doc || !doc.createElement) throw new Error('forgeTools: download() requires a browser document');
		var blob = new root.Blob([text], { type: 'application/json' });
		var url = root.URL.createObjectURL(blob);
		var a = doc.createElement('a');
		a.href = url;
		a.download = filename;
		a.rel = 'noopener';
		(doc.body || doc.documentElement).appendChild(a);
		a.click();
		a.remove();
		setTimeout(function () { try { root.URL.revokeObjectURL(url); } catch (_) {} }, 0);
		return filename;
	}

	function formatReportName(session) {
		var id = session && session.id ? String(session.id).replace(/[^a-zA-Z0-9._-]+/g, '-') : 'session';
		return 'forge-inspector-' + id + '.json';
	}

	async function init(vmOrOptions, maybeOptions) {
		var api = forgeApi();
		var args = normalizeInitArgs(vmOrOptions, maybeOptions);
		var target = args.vm;
		var via = 'argument';
		if (target === undefined || target === null) {
			var found = detectVm(api);
			if (!found) {
				throw new Error('forgeTools.init: no live Forge VM found (window.demoVm is unset and Forge.diagnostics.listVMs() is empty)');
			}
			target = found.vm;
			via = found.via;
		}
		var options = Object.assign({}, args.options);
		if (options.modules === undefined) options.modules = ['keyboard'];
		var session = await api.diagnostics.attach(target, options);
		lastSession = session;
		try {
			session = attachConvenience(session, api, { via: via });
			lastSession = session;
		} catch (_) { /* return the plain session if it cannot be extended */ }
		return session;
	}

	// Adds DevTools-friendly shortcuts without changing the InspectorSession
	// contract. All state stays in the session itself (poll/findings/export).
	function attachConvenience(session, api, meta) {
		function define(name, value) {
			Object.defineProperty(session, name, { value: value, enumerable: false, configurable: true, writable: false });
		}
		define('toolsVersion', VERSION);
		define('forge', api);
		define('targetVia', (meta && meta.via) || 'unknown');

		define('arm', function (params) { return session.invoke('keyboard', 'arm', params || {}); });
		define('disarm', function () { return session.invoke('keyboard', 'disarm', {}); });
		define('clear', function () { return session.invoke('keyboard', 'clear', {}); });

		define('printStatus', function () {
			var status = session.status();
			log('[forgeTools] session=' + session.id + ' vm=' + session.vmId + ' state=' + status.state + ' status=' + status.status);
			table(status.modules.map(function (m) {
				return {
					module: m.id,
					status: m.status,
					reason: m.reasonCode || '',
					coverage: asArray(m.coverage).map(function (c) { return c.layer + ':' + c.state; }).join(' '),
					gaps: asArray(m.gaps).map(function (g) { return g.code || g.layer || 'gap'; }).join(' '),
					summary: m.summary || '',
				};
			}));
			if (status.dropped && status.dropped.total) log('[forgeTools] dropped', status.dropped);
			return status;
		});

		define('pollNow', function (options) { return session.poll(options || {}); });
		define('tail', function (n, options) {
			var limit = (typeof n === 'number' && n > 0) ? n : 30;
			var batch = session.poll(Object.assign({ limit: limit }, options || {}));
			var events = asArray(batch.events);
			var rows = events.map(summarizeEvent);
			table(rows);
			return { batch: batch, rows: rows };
		});

		define('find', function (options) {
			var list = session.findings(options || {});
			table(asArray(list).map(function (f) {
				return {
					id: f.id, severity: f.severity, verdict: f.verdict, code: f.code,
					traceId: f.traceId || '', summary: f.summary || '', blocking: f.blocking ? 'yes' : 'no',
				};
			}));
			return list;
		});

		define('chain', function (options) {
			var batch = session.poll(Object.assign({ limit: 500 }, options || {}));
			var rows = traceSteps(asArray(batch.events));
			table(rows);
			var unresolved = rows.filter(function (r) { return r['3:QEMU input'] !== 'yes'; });
			if (rows.length === 0) log('[forgeTools] no events. Arm a trace (s.arm()), focus VM canvas, press a key, then run s.chain().');
			else if (unresolved.length) log('[forgeTools] traces without QEMU input evidence:', unresolved.map(function (r) { return r.traceId; }).join(', '));
			else log('[forgeTools] all shown traces reached QEMU input evidence.');
			return rows;
		});

		define('snapshot', function (options) {
			var status = _status();
			var recent = _poll(Object.assign({ limit: 50 }, options || {}));
			var findings = _findings({});
			var out = { status: status, recent: recent, findings: findings, chain: traceSteps(asArray(recent.events)) };
			return out;
		});

		define('exportJson', function () { return session.export(); });
		// keep session.export() as-is (InspectorSession method); exportJson is the alias.
		define('copyExport', async function () {
			var text = JSON.stringify(_export(), null, 2);
			var nav = root && root.navigator;
			if (nav && nav.clipboard && typeof nav.clipboard.writeText === 'function') {
				await nav.clipboard.writeText(text);
				log('[forgeTools] export copied to clipboard (' + text.length + ' chars)');
				return { copied: true, chars: text.length };
			}
			log(text);
			return { copied: false, chars: text.length, text: text };
		});
		define('download', function (filename) {
			var name = filename || formatReportName(session);
			var text = JSON.stringify(_export(), null, 2);
			return downloadText(name, text);
		});

		define('watch', function (ms, options) {
			var interval = (typeof ms === 'number' && ms >= 100) ? ms : 1000;
			var cursor = (options && options.after) || 0;
			var stopped = false;
			var handle = { stopped: false };
			handle.stop = function () { stopped = true; handle.stopped = true; log('[forgeTools] watch stopped'); return handle; };
			async function tick() {
				if (stopped || session.state === 'disposed') { handle.stopped = true; return; }
				try {
					var batch = session.poll(Object.assign({}, options || {}, { after: cursor, limit: (options && options.limit) || 100 }));
					cursor = batch.cursor || cursor;
					var events = asArray(batch.events);
					if (events.length) {
						table(events.map(summarizeEvent));
						if (batch.overflow) log('[forgeTools] poll overflow; consider export()/chain()');
					}
				} catch (e) {
					log('[forgeTools] watch error', e);
				}
				if (!stopped && session.state !== 'disposed') root.setTimeout(tick, interval);
			}
			log('[forgeTools] watching events every ' + interval + 'ms; call handle.stop() to stop');
			root.setTimeout(tick, 0);
			return handle;
		});

		define('help', function () {
			var lines = [
				'forgeTools session helpers (Chrome DevTools console):',
				'  s.printStatus()         - module/probe status table',
				'  s.arm({ key })          - arm keyboard trace (default: next key)',
				'  s.disarm() / s.clear()  - stop/clear trace',
				'  s.tail(n=30)            - recent events table',
				'  s.chain()               - per-trace DOM->Emscripten->QEMU->PS/2->IRQ->Guest summary',
				'  s.find()                - findings table',
				'  s.snapshot()            - {status, recent, findings, chain}',
				'  s.export()              - full JSON report (programmatic)',
				'  await s.copyExport()    - copy JSON report to clipboard',
				'  s.download()            - download JSON report file',
				'  s.watch(1000)           - live event polling; handle.stop() to stop',
				'  s.help()                - this help',
				'',
				'Typical P0 flow: await s.arm(); focus VM canvas; press key; s.chain(); s.find(); await s.copyExport();',
			];
			log(lines.join('\n'));
			return lines.join('\n');
		});

		log('[forgeTools] attached session ' + session.id + ' to vm ' + session.vmId + ' (via ' + ((meta && meta.via) || 'unknown') + '). Type s.help() for commands.');
		return session;
	}

	function detect() {
		var api = forgeApi();
		var demo = root && root.demoVm;
		return {
			forgeVersion: api.version,
			hasDemoVm: demo !== undefined && demo !== null,
			demoVmRegistered: isRegisteredVm(api, demo),
			vms: api.diagnostics.listVMs(),
			modules: api.diagnostics.listModules().map(function (m) { return m.id; }),
			lastSessionId: lastSession ? lastSession.id : null,
		};
	}

	function help() {
		var lines = [
			'forgeTools (console DevTools, variant A):',
			'  const src = await (await fetch("https://forge.launchpage.pl/devtools.js")).text(); (0, eval)(src);',
			'  const s = await forgeTools.init();   // attaches to window.demoVm or the only registered VM',
			'  s.help()                             // session commands',
			'  forgeTools.detect()                  // SDK/VM/module discovery',
			'',
			'Clean systems stay clean: nothing loads until you fetch+eval this file.',
		];
		log(lines.join('\n'));
		return lines.join('\n');
	}

	var tools = {
		version: VERSION,
		source: SOURCE,
		init: init,
		detect: detect,
		help: help,
		get lastSession() { return lastSession; },
	};
	try { Object.freeze(tools); } catch (_) {}
	if (root) root.forgeTools = tools;
})(typeof globalThis !== 'undefined' ? globalThis : (typeof window !== 'undefined' ? window : this));


