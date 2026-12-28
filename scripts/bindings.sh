#!/usr/bin/env bash
# Regenerates the TypeScript contract clients in packages/ from the built wasm.
set -euo pipefail
cd "$(dirname "$0")/.."
for wasm in tillfront_till tillfront_capital tillfront_factory tillfront_mock_blend tillfront_usdc_swap mallow_vault; do
  c="${wasm#*_}"
  dir="packages/${c//_/-}"
  # keep our package.json edits (name, sdk version)
  cp "$dir/package.json" "/tmp/tf-pkg-$c.json" 2>/dev/null || true
  stellar contract bindings typescript --wasm "wasm/$wasm.wasm" --output-dir "$dir" --overwrite >/dev/null
  [ -f "/tmp/tf-pkg-$c.json" ] && cp "/tmp/tf-pkg-$c.json" "$dir/package.json"
done
echo "bindings regenerated"
