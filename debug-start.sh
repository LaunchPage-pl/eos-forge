#!/usr/bin/env bash
# Build the WASM core and serve the browser example with readable build output.
# Useful for local debugging of the JS host and the C3 ABI.
# Compilation runs on WSL; the HTTP server runs in the current shell
# (Git Bash on Windows, or WSL).
set -euo pipefail

ROOT="$(cd "$(dirname "$0")" && pwd)"
cd "$ROOT"

HOST="${HOST:-127.0.0.1}"
PORT="${PORT:-8080}"
OPEN_BROWSER="${OPEN_BROWSER:-1}"

# Windows npm invokes Bash with a Windows PATH that misses Linux tools.
if ! command -v c3c >/dev/null 2>&1 && [[ -x "$HOME/.c3/c3c" ]]; then
	export PATH="$HOME/.c3:$PATH"
fi

if [[ "${SKIP_BUILD:-0}" != "1" ]]; then
	echo "== building WASM core (debug-friendly O0 build) =="
	bash scripts/build.sh
fi

echo "== assembling NASM fixtures =="
bash scripts/fixtures.sh

URL_BASIC="http://${HOST}:${PORT}/examples/basic/index.html"
URL_QWASM="http://${HOST}:${PORT}/examples/qemu-wasm/index.html"
echo
echo "EOS Forge debug server:"
echo "  basic:      $URL_BASIC"
echo "  qemu-wasm:  $URL_QWASM (requires npm run qemu-assets)"
echo "Config:       examples/basic/config.json"
echo "Engine:       build/eos-forge.wasm"
echo "Press Ctrl+C to stop."

if [[ "$OPEN_BROWSER" == "1" ]] && command -v xdg-open >/dev/null 2>&1; then
	xdg-open "$URL_BASIC" >/dev/null 2>&1 &
fi

if command -v python3 >/dev/null 2>&1; then
	exec python3 -m http.server "$PORT" --bind "$HOST" --directory "$ROOT"
fi

echo "error: python3 not found; install it or serve $ROOT manually" >&2
exit 1
