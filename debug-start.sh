#!/usr/bin/env bash
# Build the WASM core and serve the browser example.
# Single pipeline: builds (WSL/Linux) then serves (current shell).
# On Windows Git Bash without c3c/emcc, build is delegated to WSL.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")" && pwd)"
cd "$ROOT"

HOST="${HOST:-127.0.0.1}"
PORT="${PORT:-8080}"
OPEN_BROWSER="${OPEN_BROWSER:-1}"

is_windows_shell() {
	case "$(uname -s 2>/dev/null || echo unknown)" in
		MINGW*|MSYS*|CYGWIN*) return 0 ;;
		*) return 1 ;;
	esac
}

# Windows npm invokes Bash with a Windows PATH that misses Linux tools.
if ! command -v c3c >/dev/null 2>&1 && [[ -x "$HOME/.c3/c3c" ]]; then
	export PATH="$HOME/.c3:$PATH"
fi

if [[ "${SKIP_BUILD:-0}" != "1" ]]; then
	if command -v c3c >/dev/null 2>&1 && command -v emcc >/dev/null 2>&1; then
		echo "== building WASM core (debug-friendly O0 build) =="
		bash scripts/build.sh
	elif is_windows_shell && command -v wsl >/dev/null 2>&1; then
		echo "== building WASM core via WSL =="
		WSL_ROOT="$(wsl -e wslpath -a "$ROOT" | tr -d '\r')"
		wsl bash -lc "cd '$WSL_ROOT' && bash scripts/build.sh"
	else
		echo "== skipping build (no c3c/emcc; set SKIP_BUILD=1 to silence) =="
		echo "   Build on WSL: wsl bash -lc \"cd <repo> && npm run build\""
	fi
fi

echo "== assembling NASM fixtures =="
if command -v nasm >/dev/null 2>&1; then
	bash scripts/fixtures.sh
elif is_windows_shell && command -v wsl >/dev/null 2>&1; then
	WSL_ROOT="$(wsl -e wslpath -a "$ROOT" | tr -d '\r')"
	wsl bash -lc "cd '$WSL_ROOT' && bash scripts/fixtures.sh"
else
	echo "note: nasm not found, skipping fixtures (boot.flp must already exist)"
fi

URL_BASIC="http://${HOST}:${PORT}/examples/basic/index.html"
echo
echo "EOS Forge debug server:"
echo "  basic: $URL_BASIC"
echo "Config: examples/basic/config.json"
echo "Engine:  build/eos-forge.wasm"
echo "Press Ctrl+C to stop."

if [[ "$OPEN_BROWSER" == "1" ]] && command -v xdg-open >/dev/null 2>&1; then
	xdg-open "$URL_BASIC" >/dev/null 2>&1 &
fi

if command -v python3 >/dev/null 2>&1; then
	exec python3 scripts/serve.py --port "$PORT" --bind "$HOST" --directory "$ROOT"
fi
if command -v python >/dev/null 2>&1; then
	exec python scripts/serve.py --port "$PORT" --bind "$HOST" --directory "$ROOT"
fi
if command -v py >/dev/null 2>&1; then
	exec py -3 scripts/serve.py --port "$PORT" --bind "$HOST" --directory "$ROOT"
fi

echo "error: python not found; install Python or serve $ROOT manually" >&2
exit 1
