#!/usr/bin/env bash
# Build the WASM core and serve the browser example with readable build output.
# Useful for local debugging of the JS host, the C3 ABI and the v86_64 backend.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")" && pwd)"
cd "$ROOT"

HOST="${HOST:-127.0.0.1}"
PORT="${PORT:-8080}"
OPEN_BROWSER="${OPEN_BROWSER:-1}"

# Windows npm invokes Bash with a Windows PATH that misses Linux/Node tools.
if ! command -v c3c >/dev/null 2>&1 && [[ -x "$HOME/.c3/c3c" ]]; then
	export PATH="$HOME/.c3:$PATH"
fi
NODE_BIN="$(command -v node || true)"
if [[ -z "$NODE_BIN" ]]; then
	for candidate in "/mnt/c/Program Files/nodejs/node.exe" "/mnt/c/Program Files (x86)/nodejs/node.exe"; do
		if [[ -x "$candidate" ]]; then NODE_BIN="$candidate"; break; fi
	done
fi
if [[ -z "$NODE_BIN" ]]; then
	echo "error: node not found" >&2
	exit 1
fi

if [[ -f /home/iskra/emsdk/emsdk_env.sh ]]; then
	# shellcheck disable=SC1091
	source /home/iskra/emsdk/emsdk_env.sh >/dev/null 2>&1 || true
fi

if [[ "${SKIP_BUILD:-0}" != "1" ]]; then
	echo "== building WASM core (debug-friendly O0 build) =="
	bash scripts/build.sh
fi

if [[ ! -s tests/fixtures/boot.flp ]]; then
	echo "== generating boot floppy fixture =="
	"$NODE_BIN" tests/fixtures/make-boot-floppy.mjs
fi

URL="http://${HOST}:${PORT}/examples/basic/index.html"
echo
echo "EOS Forge debug server: $URL"
echo "Config:  examples/basic/config.json"
echo "Engine:  build/eos-forge.wasm"
echo "Backend: vendor/v86_64/libv86.mjs + v86.wasm"
echo "Press Ctrl+C to stop."

if [[ "$OPEN_BROWSER" == "1" ]] && command -v xdg-open >/dev/null 2>&1; then
	xdg-open "$URL" >/dev/null 2>&1 &
fi

if command -v python3 >/dev/null 2>&1; then
	exec python3 -m http.server "$PORT" --bind "$HOST" --directory "$ROOT"
fi

echo "error: python3 not found; install it or serve $ROOT manually" >&2
exit 1
