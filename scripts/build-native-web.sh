#!/bin/sh
# Rebuilds src/renderer/lib/native-core/gora-web (checked in: a normal build of Gora needs no Rust) from the Rust workspace.
# GORA_NATIVE_DIR: the gora-native workspace. Needs the wasm32-unknown-unknown target and wasm-bindgen 0.2.130.
set -e
root=$(cd "$(dirname "$0")/.." && pwd)
native=${GORA_NATIVE_DIR:?set GORA_NATIVE_DIR to the gora-native workspace}
out="$root/src/renderer/lib/native-core/gora-web"
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
sh "$native/crates/web/build.sh" "$tmp"
# The window passes the bytes itself (wasm-bytes.ts): with this address left in, Vite would put the module in the bundle twice.
sed "s#new URL('gora_web_bg.wasm', import.meta.url)#undefined#" "$tmp/gora_web.js" > "$tmp/gora_web.js.new"
if cmp -s "$tmp/gora_web.js" "$tmp/gora_web.js.new"; then echo "gora_web.js changed shape: update build-native-web.sh" >&2; exit 1; fi
mv "$tmp/gora_web.js.new" "$tmp/gora_web.js"
mkdir -p "$out"
for f in gora_web.js gora_web.d.ts gora_web_bg.wasm gora_web_bg.wasm.d.ts index.mjs index.d.mts package.json; do
  cp "$tmp/$f" "$out/$f"
  chmod 644 "$out/$f"
done
