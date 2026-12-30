#!/bin/sh
# build.sh [out-dir]: the module for the window and its JavaScript, into out-dir (default crates/web/pkg).
# Needs the wasm32-unknown-unknown target and wasm-bindgen 0.2.130 (cargo install wasm-bindgen-cli --version 0.2.130 --locked).
set -e
cd "$(dirname "$0")/../.."
OUT="${1:-crates/web/pkg}"
# masks of a drawing nest as deep as a parent has them: more stack than the default 1 MiB
export CARGO_TARGET_WASM32_UNKNOWN_UNKNOWN_RUSTFLAGS="-C link-arg=-zstack-size=4194304"
cargo build -p gora-web --target wasm32-unknown-unknown --profile web
wasm-bindgen --target web --remove-name-section --remove-producers-section --out-dir "$OUT" "${CARGO_TARGET_DIR:-target}/wasm32-unknown-unknown/web/gora_web.wasm"
cp crates/web/js/index.mjs crates/web/js/index.d.mts "$OUT"/
printf '{"type":"module"}\n' > "$OUT"/package.json
ls -l "$OUT"/gora_web_bg.wasm
gzip -9 -c "$OUT"/gora_web_bg.wasm | wc -c
