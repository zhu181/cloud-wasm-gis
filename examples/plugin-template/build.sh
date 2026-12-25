#!/usr/bin/env bash
# Builds the plugin and stamps the `cwgp` custom section that names it.
#
#   ./build.sh            → target/wasm32-wasip1/release/cwgp-plugin.wasm
#
# The section is what lets the panel show "ndvi@1.2.0" instead of a filename
# (src/plugins.ts reads it; docs/plugin-authoring.md §4 explains why it is a
# custom section and not a manifest). The name/version come from this package's
# Cargo.toml, so they can never disagree with the crate.
set -euo pipefail

cd "$(dirname "$0")"

rustup target add wasm32-wasip1 >/dev/null 2>&1 || true
cargo build --release --target wasm32-wasip1

NAME=$(sed -n 's/^name *= *"\(.*\)"/\1/p' Cargo.toml | head -1)
VERSION=$(sed -n 's/^version *= *"\(.*\)"/\1/p' Cargo.toml | head -1)
BUILT="target/wasm32-wasip1/release/cwgp-plugin.wasm"
OUT="cwgp-plugin.wasm"

node - "$BUILT" "$OUT" "$NAME" "$VERSION" <<'JS'
// Appends a custom section named `cwgp` holding {"name":…,"version":…}.
const fs = require("node:fs");
const [built, out, name, version] = process.argv.slice(2);
const wasm = fs.readFileSync(built);
const payload = Buffer.from(JSON.stringify({ name, version }), "utf8");
const sectionName = Buffer.from("cwgp", "utf8");
const body = Buffer.concat([Buffer.from([sectionName.length]), sectionName, payload]);
// Section id 0 (custom) + LEB128 length + body. Both lengths here are < 128.
fs.writeFileSync(out, Buffer.concat([wasm, Buffer.from([0x00, body.length]), body]));
JS

echo "built $OUT ($(wc -c <"$OUT") bytes) as $NAME@$VERSION"
