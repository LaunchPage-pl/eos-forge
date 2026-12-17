#!/usr/bin/env bash
# Re-create the vendored v86_64 artifacts. Requires network access, git, curl,
# tar and sha256sum. The JavaScript bundle is built from the pinned upstream
# commit; the WASM and BIOS images are the pinned prebuilt release artifacts.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
VENDOR="$ROOT/vendor/v86_64"
COMMIT="c394574477b57eadfc859f593b4aecb08fa37cb6"
BASE="https://portlandhodl.github.io/v86_64"
ESBUILD_VERSION="0.28.2"

fetch_checked() {
	local url="$1" target="$2" expected="$3"
	mkdir -p "$(dirname "$target")"
	if [[ -f "$target" ]] && echo "$expected  $target" | sha256sum -c --status; then
		echo "already present: $target"
		return
	fi
	echo "downloading $url"
	curl -fsSL "$url" -o "$target"
	echo "$expected  $target" | sha256sum -c
}

fetch_checked "$BASE/build/v86.wasm" "$VENDOR/v86.wasm" \
	"fc9e655c68eaf8aed50ccf987897bfb211ae793832b498a6d9c6a4733618ad2b"
fetch_checked "$BASE/bios/seabios.bin" "$VENDOR/bios/seabios.bin" \
	"73e3f359102e3a9982c35fce98eb7cd08f18303ac7f1ba6ebfbe6cdc1c244d98"
fetch_checked "$BASE/bios/vgabios.bin" "$VENDOR/bios/vgabios.bin" \
	"a4bc0d80cc3ca028c73dafa8fee396b8d054ce87ebd8abfbd31b06b437607880"

TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT

if [[ ! -f "$VENDOR/libv86.mjs" ]]; then
	echo "building libv86.mjs from v86_64@$COMMIT"
	git clone --quiet https://github.com/portlandhodl/v86_64.git "$TMP/v86_64"
	git -C "$TMP/v86_64" checkout --quiet "$COMMIT"
	ESBUILD_TARBALL="$(npm view "@esbuild/linux-x64@$ESBUILD_VERSION" dist.tarball | tail -1)"
	curl -fsSL "$ESBUILD_TARBALL" -o "$TMP/esbuild.tgz"
	tar -xzf "$TMP/esbuild.tgz" -C "$TMP"
	chmod +x "$TMP/package/bin/esbuild"
	(cd "$TMP/v86_64" && "$TMP/package/bin/esbuild" src/main.js \
		--bundle --format=esm --define:DEBUG=false --platform=browser \
		--outfile="$VENDOR/libv86.mjs" \
		--external:perf_hooks --external:crypto --external:node:crypto \
		--external:fs --external:node:fs/promises \
		--external:./capstone-x86.min.js --external:./libwabt.cjs)
fi

cp "$TMP/v86_64/LICENSE" "$VENDOR/LICENSE" 2>/dev/null || true
cp "$TMP/v86_64/LICENSE.MIT" "$VENDOR/LICENSE.MIT" 2>/dev/null || true
echo "v86_64 assets ready in $VENDOR"
