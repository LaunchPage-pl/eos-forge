// EOS Forge - canonical public SDK entrypoint (/forge.js).
// Loads vnext.js, the Web Worker management library, and exposes the vnext
// manifest contract (Q1-Q15) as the default Forge export.
// Existing 1.x code is preserved only as the internal legacy bundle; it is not
// part of the public vnext contract.

import ForgeVNext, {
	ForgeVM,
	ForgeError, ForgeConfigError, ForgeManifestError, ForgeResourceError,
	ForgeUnsupportedError, ForgeWorkerError, ForgeBackendError,
	validateManifest, registerBackend, EVENT_NAMES, STATE_NAMES, VERSION,
} from './vnext.js';

const Forge = Object.freeze({
	version: VERSION,
	limit: ForgeVNext.limit,
	errors: ForgeVNext.errors,
	isForgeError: ForgeVNext.isForgeError,
	create: ForgeVNext.create,
	validateManifest: ForgeVNext.validateManifest,
	registerBackend: ForgeVNext.registerBackend,
	backends: ForgeVNext.backends,
	// Q7 A+: ABI v1 consumer lives in the worker; diagnostics bridge is not wired yet.
	diagnostics: Object.freeze({
		registerModule() { throw new ForgeUnsupportedError('Forge.diagnostics.registerModule', 'vnext diagnostics bridge not wired in this build'); },
		listModules() { return []; },
	}),
});

if (typeof globalThis !== 'undefined') {
	globalThis.Forge = Forge;
	globalThis.ForgeVNext = ForgeVNext;
}

export default Forge;
export {
	Forge, ForgeVM, ForgeVNext,
	ForgeError, ForgeConfigError, ForgeManifestError, ForgeResourceError,
	ForgeUnsupportedError, ForgeWorkerError, ForgeBackendError,
	validateManifest, registerBackend, EVENT_NAMES, STATE_NAMES, VERSION,
};
