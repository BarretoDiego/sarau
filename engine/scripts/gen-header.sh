#!/usr/bin/env bash
# Regenerates crates/ssa-ffi/include/sarau_engine.h (commit the result).
# Needs: cargo install cbindgen
set -euo pipefail
ENGINE_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
CRATE="$ENGINE_DIR/crates/ssa-ffi"
command -v cbindgen >/dev/null || { echo "cbindgen not found: cargo install cbindgen" >&2; exit 1; }
cbindgen --config "$CRATE/cbindgen.toml" --crate ssa-ffi --output "$CRATE/include/sarau_engine.h" "$CRATE"
echo "wrote $CRATE/include/sarau_engine.h"
