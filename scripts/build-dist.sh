#!/usr/bin/env bash
# Build the static Forge deployment directory for https://forge.launchpage.pl
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT"

DIST="${DIST:-$ROOT/dist}"
MACHINE="$DIST/machine"

# npm on Windows invokes Bash with a PATH that has no `node` command even
# though node.exe is installed. Resolve it the same way scripts/test.sh does.
NODE_BIN="${NODE_BIN:-$(command -v node || true)}"
if [[ -z "$NODE_BIN" ]]; then
	for candidate in "/mnt/c/Program Files/nodejs/node.exe" "/mnt/c/Program Files (x86)/nodejs/node.exe"; do
		if [[ -x "$candidate" ]]; then NODE_BIN="$candidate"; break; fi
	done
fi
if [[ -z "$NODE_BIN" ]]; then
	echo "error: node not found" >&2
	exit 1
fi

rm -rf "$DIST"
mkdir -p "$MACHINE" "$DIST/systems" "$DIST/docs"

# Ensure core WASM is built.
if [[ "${SKIP_BUILD:-0}" != "1" || ! -f build/eos-forge.wasm || ! -f build/eos-forge.js ]]; then
	echo "== build core =="
	bash scripts/build.sh
fi

echo "== generate public SDK entry points =="
# Use a relative path: Windows Node resolves /mnt/c/... to C:\mnt\c\...
"$NODE_BIN" scripts/build-sdk.mjs dist

# DevTools bootstrap. It is a plain static file: no build step, no WASM.
cp devtools.js "$DIST/devtools.js"

echo "== assemble machine runtime =="
cp js/eos.js "$MACHINE/eos-host.js"
cp js/qemu-backend.js "$MACHINE/qemu-backend.js"
cp js/qemu-wasm-module.js "$MACHINE/qemu-wasm-module.js"

cp build/eos-forge.wasm "$MACHINE/eos.wasm"
cp build/eos-forge.js "$MACHINE/eos.js"
cp build/eos-forge.cjs "$MACHINE/eos.cjs"

QEMU_VENDOR="$ROOT/vendor/qemu_wasm"
HAVE_QEMU=1
if [[ -f "$QEMU_VENDOR/qemu-system-x86_64.wasm" && -f "$QEMU_VENDOR/qemu-system-x86_64.js" ]]; then
	cp "$QEMU_VENDOR/qemu-system-x86_64.wasm" "$MACHINE/qemu.wasm"
	cp "$QEMU_VENDOR/qemu-system-x86_64.js" "$MACHINE/qemu.js"
	# Use a relative path: Windows Node resolves /mnt/c/... to C:\mnt\c\...
	"$NODE_BIN" scripts/patch-qemu-mailbox.mjs "dist/machine/qemu.js"
	if [[ -f "$QEMU_VENDOR/qemu-system-x86_64.worker.js" ]]; then
		cp "$QEMU_VENDOR/qemu-system-x86_64.worker.js" "$MACHINE/qemu.worker.js"
	else
		echo "warning: QEMU pthread worker missing in vendor/qemu_wasm" >&2
	fi
	if [[ -d "$QEMU_VENDOR/pc-bios" ]]; then
		mkdir -p "$MACHINE/pc-bios"
		cp "$QEMU_VENDOR/pc-bios"/* "$MACHINE/pc-bios/"
	fi
	if [[ -d "$QEMU_VENDOR/firmware" ]]; then
		mkdir -p "$MACHINE/firmware"
		cp "$QEMU_VENDOR/firmware"/* "$MACHINE/firmware/" 2>/dev/null || true
	fi
	if [[ -d "$QEMU_VENDOR/guest" ]]; then
		mkdir -p "$MACHINE/guest"
		cp "$QEMU_VENDOR/guest"/* "$MACHINE/guest/" 2>/dev/null || true
	fi
else
	HAVE_QEMU=0
	cat > "$MACHINE/MISSING-ASSETS.md" <<'MD'
# QEMU WASM artifacts are missing

This deployment contains the Forge SDK, core and documentation, but not a
runnable QEMU WebAssembly engine. Run `npm run qemu-assets` in the repository
(Docker + network required) and then `npm run build:dist` again.
MD
fi

# Regenerate the QFW EFI Shell artifacts when their pinned inputs are staged,
# then copy them into dist/. The generator verifies both input hashes first.
if [[ "$HAVE_QEMU" == "1" && -f "$QEMU_VENDOR/firmware/u-boot-x86_64.rom" && -f "$QEMU_VENDOR/firmware/shellx64.efi" ]]; then
	echo "== QFW EFI Shell firmware =="
	bash "$ROOT/scripts/build-uboot-qfw-firmware.sh" >/dev/null
	cp "$QEMU_VENDOR/firmware/u-boot-x86_64-qfwprobe.rom" \
		"$QEMU_VENDOR/firmware/u-boot-x86_64-qfwprobe.meta.json" \
		"$QEMU_VENDOR/firmware/shellx64-bzimage.bin" \
		"$QEMU_VENDOR/firmware/shellx64-bzimage.meta.json" \
		"$MACHINE/firmware/"
fi

echo "== systems, docs and hosting config =="
cp systems/*.json "$DIST/systems/"
cp systems/LICENSE "$DIST/systems/LICENSE"
if [[ "$HAVE_QEMU" == "0" ]]; then
	python3 - "$DIST/systems/linux.json" <<'PY'
import json, pathlib, sys
p = pathlib.Path(sys.argv[1])
data = json.loads(p.read_text())
data['notes'] = (data.get('notes', '') + ' QEMU assets are missing in this dist build; this manifest stays valid for forge-manifest/v1 but cannot boot until /machine/guest assets are staged.').strip()
p.write_text(json.dumps(data, indent=2) + "\n")
PY
fi

cp docs/index.html "$DIST/docs/index.html"
cp docs/DEPLOYMENT.md "$DIST/docs/DEPLOYMENT.md"
cp docs/FIRMWARE.md "$DIST/docs/FIRMWARE.md"
cp docs/LICENSES.md "$DIST/docs/LICENSES.md"
if [[ -f docs/INSPECTOR.md ]]; then cp docs/INSPECTOR.md "$DIST/docs/INSPECTOR.md"; fi
if [[ -f docs/native-probe-abi.md ]]; then cp docs/native-probe-abi.md "$DIST/docs/native-probe-abi.md"; fi
if [[ -f "$QEMU_VENDOR/inspector-provenance.json" ]]; then
	cp "$QEMU_VENDOR/inspector-provenance.json" "$MACHINE/inspector-provenance.json"
fi

echo "== example pages =="
mkdir -p "$DIST/examples/forge"
cp examples/forge/index.html examples/forge/README.md "$DIST/examples/forge/"

mkdir -p "$DIST/examples/guest-fs"
cp examples/guest-fs/index.html examples/guest-fs/README.md "$DIST/examples/guest-fs/"

# Guest filesystem driver installer (real path /driver/linux-x64.sh).
mkdir -p "$DIST/driver"
cp driver/linux-x64.sh "$DIST/driver/linux-x64.sh"
cp driver/linux-x64.sh.sha256 "$DIST/driver/linux-x64.sh.sha256"

cp LICENSE "$DIST/LICENSE.txt"
cp THIRD-PARTY.md "$DIST/THIRD-PARTY.md"

cat > "$DIST/index.html" <<'HTML'
<!doctype html>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Forge</title>
<meta http-equiv="refresh" content="0; url=./docs/">
<link rel="canonical" href="./docs/">
<p>Redirecting to <a href="./docs/">Forge docs</a>...</p>
HTML

cat > "$DIST/_headers" <<'HDR'
/*
  Cross-Origin-Opener-Policy: same-origin
  Cross-Origin-Embedder-Policy: require-corp
  Cross-Origin-Resource-Policy: cross-origin
  Access-Control-Allow-Origin: *
  Access-Control-Allow-Methods: GET, HEAD, OPTIONS
  Access-Control-Allow-Headers: *

/machine/*.wasm
  Content-Type: application/wasm

/machine/*.js
  Content-Type: text/javascript
HDR

cat > "$DIST/.htaccess" <<'HT'
AddType application/wasm .wasm
Header set Cross-Origin-Opener-Policy "same-origin"
Header set Cross-Origin-Embedder-Policy "require-corp"
Header set Cross-Origin-Resource-Policy "cross-origin"
Header set Access-Control-Allow-Origin "*"
Header set Access-Control-Allow-Methods "GET, HEAD, OPTIONS"
Header set Access-Control-Allow-Headers "*"
HT

echo "dist ready: $DIST"
find "$DIST" -maxdepth 3 -type f | sort | sed "s|$DIST/||"
