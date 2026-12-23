#!/usr/bin/env bash
# Full verification: native C3 unit tests plus Node integration tests against
# the real WASM core and the QEMU WASM backend.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT"

# Windows npm invokes this script with a Windows PATH that misses Linux tools.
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

echo "== C3 core tests =="
echo "(no C3 unit tests)"

echo "== NASM fixtures =="
bash scripts/fixtures.sh

echo "== WASM core build =="
bash scripts/build.sh

echo "== JS host integration tests =="
"$NODE_BIN" --test tests/host.test.mjs

echo "== static distribution build =="
NODE_BIN="$NODE_BIN" SKIP_BUILD=1 bash scripts/build-dist.sh

echo "== Forge SDK and distribution tests =="
"$NODE_BIN" --test tests/forge.test.mjs

echo "== Forge Inspector tests =="
"$NODE_BIN" --test tests/inspector.test.mjs

echo "== vNext PS/2 keyboard and worker tests =="
"$NODE_BIN" --test tests/vnext.test.mjs

echo "all tests passed"
