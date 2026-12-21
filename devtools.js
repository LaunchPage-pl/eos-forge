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
 *   const session = await forgeTools.init();        // window.demoVm or registry
 *
 * Classic page usage is also supported:
 *   <script src="https://forge.launchpage.pl/devtools.js"></script>
 *   const session = await forgeTools.init(vm, { privacy: { text: 'redact' } });
 */
(function (root) {
	'use strict';

	var VERSION = '1.0.0';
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
			session = attachConvenience(session, api);
			lastSession = session;
		} catch (_) { /* return the plain session if it cannot be extended */ }
		return session;
	}

	// Adds DevTools-friendly shortcuts without changing the InspectorSession
	// contract. All state stays in the session itself (poll/findings/export).
	function attachConvenience(session, api) {
		function define(name, value) {
			Object.defineProperty(session, name, { value: value, enumerable: false, configurable: true, writable: false });
		}
		define('toolsVersion', VERSION);
		define('forge', api);
		define('arm', function (params) { return session.invoke('keyboard', 'arm', params || {}); });
		define('disarm', function () { return session.invoke('keyboard', 'disarm', {}); });
		define('clear', function () { return session.invoke('keyboard', 'clear', {}); });
		define('printStatus', function () {
			var status = session.status();
			if (root.console && typeof root.console.table === 'function') {
				root.console.table(status.modules.map(function (m) {
					return {
						module: m.id, status: m.status, reason: m.reasonCode || '',
						coverage: m.coverage.map(function (c) { return c.layer + ':' + c.state; }).join(' '),
					};
				}));
			}
			return status;
		});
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

	var tools = {
		version: VERSION,
		source: SOURCE,
		init: init,
		detect: detect,
		get lastSession() { return lastSession; },
	};
	try { Object.freeze(tools); } catch (_) {}
	if (root) root.forgeTools = tools;
})(typeof globalThis !== 'undefined' ? globalThis : (typeof window !== 'undefined' ? window : this));
