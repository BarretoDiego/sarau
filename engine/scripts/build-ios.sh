#!/usr/bin/env bash
# Builds SarauEngine.xcframework (static libssa_ffi.a + C header + modulemap) for the Expo
# module at app/modules/sarau-engine/ios/.
#
#   ios-arm64                  device (aarch64-apple-ios)
#   ios-arm64_x86_64-simulator simulator, fat via lipo (aarch64-apple-ios-sim + x86_64-apple-ios)
#
# Needs: Xcode command line tools, rustup targets
#   rustup target add aarch64-apple-ios aarch64-apple-ios-sim x86_64-apple-ios
# Env:  PROFILE=release (default) | dev, IPHONEOS_DEPLOYMENT_TARGET (default 15.1),
#       FEATURES (default "analysis").
set -euo pipefail

ENGINE_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
APP_MODULE_DIR="$(cd "$ENGINE_DIR/../app" && pwd)/modules/sarau-engine"
OUT_DIR="$APP_MODULE_DIR/ios"
XCFRAMEWORK="$OUT_DIR/SarauEngine.xcframework"
PROFILE="${PROFILE:-release}"
FEATURES="${FEATURES:-analysis}"
export IPHONEOS_DEPLOYMENT_TARGET="${IPHONEOS_DEPLOYMENT_TARGET:-15.1}"

PROFILE_DIR="$PROFILE"; [[ "$PROFILE" == "dev" ]] && PROFILE_DIR="debug"
TARGETS=(aarch64-apple-ios aarch64-apple-ios-sim x86_64-apple-ios)

cd "$ENGINE_DIR"
for t in "${TARGETS[@]}"; do
  rustup target list --installed | grep -qx "$t" || { echo "missing rust target $t: rustup target add $t" >&2; exit 1; }
done

# bindgen (signalsmith-stretch's build script) needs clang-friendly triples + SDK roots:
# clang rejects Rust's "aarch64-apple-ios-sim" triple.
clang_args() {
  case "$1" in
    aarch64-apple-ios) echo "--target=arm64-apple-ios$IPHONEOS_DEPLOYMENT_TARGET -isysroot $(xcrun --sdk iphoneos --show-sdk-path)" ;;
    aarch64-apple-ios-sim) echo "--target=arm64-apple-ios$IPHONEOS_DEPLOYMENT_TARGET-simulator -isysroot $(xcrun --sdk iphonesimulator --show-sdk-path)" ;;
    x86_64-apple-ios) echo "--target=x86_64-apple-ios$IPHONEOS_DEPLOYMENT_TARGET-simulator -isysroot $(xcrun --sdk iphonesimulator --show-sdk-path)" ;;
  esac
}

for t in "${TARGETS[@]}"; do
  echo "==> cargo ($PROFILE) $t"
  env "BINDGEN_EXTRA_CLANG_ARGS_${t//-/_}=$(clang_args "$t")" \
  cargo rustc -p ssa-ffi --lib --crate-type staticlib --profile "$PROFILE" --target "$t" \
    --no-default-features --features "$FEATURES"
done

WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT
mkdir -p "$WORK/device" "$WORK/sim" "$WORK/headers"

lib() { echo "$ENGINE_DIR/target/$1/$PROFILE_DIR/libssa_ffi.a"; }

# Xcode 27.2 strip -S removes ThinLTO's .llvm.<id> suffixes from Rust symbols,
# which makes distinct symbols collide at link time. Package the intact archives.
cp "$(lib aarch64-apple-ios)" "$WORK/device/libssa_ffi.a"
lipo -create "$(lib aarch64-apple-ios-sim)" "$(lib x86_64-apple-ios)" -output "$WORK/sim/libssa_ffi.a"

"$ENGINE_DIR/scripts/gen-header.sh" >/dev/null || echo "warning: header not regenerated (cbindgen missing?), using committed one" >&2
cp "$ENGINE_DIR/crates/ssa-ffi/include/sarau_engine.h" "$WORK/headers/"
cat > "$WORK/headers/module.modulemap" <<'MAP'
module SarauEngineFFI {
  header "sarau_engine.h"
  export *
}
MAP

rm -rf "$XCFRAMEWORK"
mkdir -p "$OUT_DIR"
xcodebuild -create-xcframework \
  -library "$WORK/device/libssa_ffi.a" -headers "$WORK/headers" \
  -library "$WORK/sim/libssa_ffi.a" -headers "$WORK/headers" \
  -output "$XCFRAMEWORK" >/dev/null

echo "==> $XCFRAMEWORK"
find "$XCFRAMEWORK" -name 'libssa_ffi.a' -exec du -h {} \;
du -sh "$XCFRAMEWORK"
