#!/usr/bin/env node
// Generate the public SDK entry points from one dependency-free runtime file.
//
// Browsers cannot parse one file as both a classic <script> and a native ES
// module with a default export. The canonical public URL is /forge.js, which is
// a real ES module (so `import Forge from "/forge.js"` works) and also assigns
// window.Forge. /forge.global.js is the classic-script variant for pages that
// cannot use type="module". /forge.esm.js is kept as a compatibility alias.

import { mkdir, readFile, writeFile } from 'node:fs/promises';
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

await mkdir(out, { recursive: true });
await Promise.all([
	writeFile(path.join(out, 'forge.js'), esm),
	writeFile(path.join(out, 'forge.global.js'), classic),
	writeFile(path.join(out, 'forge.esm.js'), esm),
]);
console.log(`wrote ${path.join(out, 'forge.js')}, forge.global.js and forge.esm.js`);
