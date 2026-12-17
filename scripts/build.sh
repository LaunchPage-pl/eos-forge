#!/usr/bin/env bash
# Build the C3 core for WebAssembly (Emscripten target).
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT"

# Windows npm invokes this script with a Windows PATH that misses Linux tools.
if ! command -v c3c >/dev/null 2>&1 && [[ -x "$HOME/.c3/c3c" ]]; then
	export PATH="$HOME/.c3:$PATH"
fi

if [[ -f /home/iskra/emsdk/emsdk_env.sh ]]; then
	# shellcheck disable=SC1091
	source /home/iskra/emsdk/emsdk_env.sh >/dev/null 2>&1 || true
fi

if ! command -v emcc >/dev/null 2>&1; then
	echo "error: emcc not found. Install Emscripten (emsdk) and put it on PATH." >&2
	exit 1
fi

c3c build eos-forge

test -s build/eos-forge.wasm
test -s build/eos-forge.js

# Node treats .js as ESM because the repository package.json sets type=module.
# Keep a CommonJS copy of the UMD glue for `import()` from the Node host API.
cp build/eos-forge.js build/eos-forge.cjs

echo "built build/eos-forge.wasm ($(wc -c < build/eos-forge.wasm) bytes)"
