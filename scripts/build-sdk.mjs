#!/usr/bin/env node
// Generate the public SDK entry points.
//
// Canonical public URL is /forge.js, a real ES module that imports ./vnext.js
// (the Web Worker management library) and exposes Forge with the manifest/vnext
// contract. /forge.esm.js is an alias; /forge.global.js is the classic-script
// variant with vnext.js bundled inline. Both vnext.js and vnext.worker.js are
// emitted alongside forge.js so the worker URL resolves relative to vnext.js.
//
// /forge.legacy.js keeps the 1.x runtime + Inspector bundle for regression tests
// of existing internals; it is not part of the public vnext contract.

import { mkdir, readFile, writeFile, copyFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(fileURLToPath(new URL('..', import.meta.url)));
const out = path.resolve(process.argv[2] || path.join(root, 'dist'));
const readSource = (name) => readFile(path.join(root, 'js', name), 'utf8').then((text) => text.trim());

const vnextSource = await readSource('vnext.js');
const forgeSource = await readSource('forge.js');
const facadeBody = forgeSource.match(/const Forge = Object\.freeze\([\s\S]*?\n\}\);/)?.[0];
if (!facadeBody) throw new Error('js/forge.js must define "const Forge = Object.freeze({ ... });"');

const esmHeader = '/* Forge - Launch machine on your page for free. */\n/* Generated from js/forge.js + js/vnext.js by scripts/build-sdk.mjs. */\n';
const esm = `${esmHeader}
${forgeSource}
`;

// Classic-script variant: inline vnext.js (no ESM syntax) + the same facade.
const vnextClassicBody = vnextSource
	.replace(/import\.meta\.url/g, "(typeof document !== 'undefined' && document.currentScript?.src ? document.currentScript.src : (globalThis.location?.href || 'http://localhost/'))")
	.replace(/export default ForgeVNext;[\s\S]*$/m, '');
const classic = `/* Forge - Launch machine on your page for free. */
/* Generated from js/vnext.js + js/forge.js by scripts/build-sdk.mjs. */
(function () {
	'use strict';

${vnextClassicBody}

globalThis.ForgeVNext = ForgeVNext;

${facadeBody}

	if (typeof globalThis !== 'undefined') {
		globalThis.Forge = Forge;
		globalThis.ForgeVNext = ForgeVNext;
	}
	if (typeof module === 'object' && module.exports) module.exports = Forge;
})();
`;

// Internal legacy 1.x bundle (Inspector + host API regression tests only).
const runtime = await readSource('forge-runtime.js');
const inspectorCore = await readSource('inspector-core.js');
const inspectorKeyboard = await readSource('inspector-keyboard.js');
const legacyBundle = `${runtime}\n\n${inspectorCore}\n\n${inspectorKeyboard}`;
const legacy = `/* Forge 1.x legacy bundle - regression tests only, not part of the public vnext contract. */
${legacyBundle}

const Forge = createForge(import.meta.url);
if (typeof globalThis !== 'undefined') globalThis.Forge = Forge;
export default Forge;
`;

await mkdir(out, { recursive: true });
await Promise.all([
	writeFile(path.join(out, 'forge.js'), esm),
	writeFile(path.join(out, 'forge.esm.js'), esm),
	writeFile(path.join(out, 'forge.global.js'), classic),
	writeFile(path.join(out, 'forge.legacy.js'), legacy),
	writeFile(path.join(out, 'vnext.js'), `/* Forge vNext - Web Worker management library loaded by /forge.js. */\n/* Generated from js/vnext.js by scripts/build-sdk.mjs. */\n${vnextSource}\n`),
	copyFile(path.join(root, 'js', 'vnext.worker.js'), path.join(out, 'vnext.worker.js')),
]);
console.log(`wrote ${path.join(out, 'forge.js')}, forge.esm.js, forge.global.js, forge.legacy.js, vnext.js, vnext.worker.js`);
