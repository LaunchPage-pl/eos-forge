#!/usr/bin/env node
// Generate the public SDK entry points from one dependency-free runtime file.
//
// Browsers cannot parse one file as both a classic <script> and a native ES
// module with a default export. The canonical public URL is /forge.js, which is
// a real ES module (so `import Forge from "/forge.js"` works) and also assigns
// window.Forge. /forge.global.js is the classic-script variant for pages that
// cannot use type="module". /forge.esm.js is kept as a compatibility alias.
//
// vnext.js is a separate worker-managed entry point (Q4/Q5). It is emitted as
// its own module and does not replace forge.js.

import { mkdir, readFile, writeFile, copyFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(fileURLToPath(new URL('..', import.meta.url)));
const out = path.resolve(process.argv[2] || path.join(root, 'dist'));
const readSource = (name) => readFile(path.join(root, 'js', name), 'utf8').then((text) => text.trim());
// Order matters: the Inspector Core and built-in modules are plain top-level
// functions in the same bundled scope as createForge(), so the public SDK
// stays one dependency-free file with no extra fetch/CSP requirement.
const runtime = await readSource('forge-runtime.js');
const inspectorCore = await readSource('inspector-core.js');
const inspectorKeyboard = await readSource('inspector-keyboard.js');
const bundle = `${runtime}\n\n${inspectorCore}\n\n${inspectorKeyboard}`;

const esmHeader = `/* Forge - Launch machine on your page for free. */
/* Generated from js/forge-runtime.js + js/inspector-core.js + js/inspector-keyboard.js by scripts/build-sdk.mjs. */
`;

const esm = `${esmHeader}
${bundle}

const Forge = createForge(import.meta.url);
if (typeof globalThis !== 'undefined') globalThis.Forge = Forge;
export default Forge;
`;

const classic = `/* Forge - Launch machine on your page for free. */
/* Generated from js/forge-runtime.js + js/inspector-core.js + js/inspector-keyboard.js by scripts/build-sdk.mjs. */
(function () {
	'use strict';
	var scriptUrl = (function () {
		if (typeof document !== 'undefined') {
			var current = document.currentScript;
			if (current && current.src) return current.src;
			var scripts = document.querySelectorAll ? document.querySelectorAll('script[src]') : [];
			for (var i = scripts.length - 1; i >= 0; i--) {
				if (/forge(?:\\.global|\\.esm)?\\.js(?:[?#]|$)/.test(scripts[i].src)) return scripts[i].src;
			}
		}
		if (typeof location !== 'undefined') return location.href;
		return 'http://localhost/forge.js';
	})();

${bundle}

	var Forge = createForge(scriptUrl);
	if (typeof globalThis !== 'undefined') globalThis.Forge = Forge;
	if (typeof module === 'object' && module.exports) module.exports = Forge;
})();
`;

// vnext: separate worker-managed API (ESM). Kept as source module for clarity.
const vnextSource = await readFile(path.join(root, 'js', 'vnext.js'), 'utf8');
const vnextEsm = `/* Forge vNext - worker-managed VM API. */
/* Generated from js/vnext.js by scripts/build-sdk.mjs. */
${vnextSource}
`;
const vnextGlobalBody = vnextSource
	.replace(/import\.meta\.url/g, "(typeof document !== 'undefined' ? document.baseURI : (globalThis.location?.href || 'http://localhost/'))")
	.replace(/export default Forge;[\s\S]*$/m, 'globalThis.ForgeVNext = Forge;\nif (typeof module === \'object\' && module.exports) module.exports = Forge;');
const vnextGlobal = `/* Forge vNext - global wrapper (experimental). Prefer ESM import. */
/* Generated from js/vnext.js by scripts/build-sdk.mjs. */
(function(){
${vnextGlobalBody}
})();
`;

await mkdir(out, { recursive: true });
await Promise.all([
	writeFile(path.join(out, 'forge.js'), esm),
	writeFile(path.join(out, 'forge.global.js'), classic),
	writeFile(path.join(out, 'forge.esm.js'), esm),
	writeFile(path.join(out, 'vnext.js'), vnextEsm),
	writeFile(path.join(out, 'vnext.global.js'), vnextGlobal),
	copyFile(path.join(root, 'js', 'vnext.worker.js'), path.join(out, 'vnext.worker.js')),
]);
console.log(`wrote ${path.join(out, 'forge.js')}, forge.global.js, forge.esm.js, vnext.js, vnext.global.js, vnext.worker.js`);
