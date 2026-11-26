#!/usr/bin/env bash
# Adds a Mac Catalyst slice (ios-arm64-maccatalyst, aarch64-apple-ios-macabi) to
# SarauEngine.xcframework so the Expo app can be built as a Mac Catalyst app
# (see desktop/build-mac.sh). Keeps the iOS device/simulator slices that
# build-ios.sh produced; builds them first if the xcframework is missing.
#
# Needs: Xcode, rustup target add aarch64-apple-ios-macabi
# Env:   PROFILE=release (default) | dev, FEATURES (default "analysis"),
#        MACCATALYST_DEPLOYMENT_TARGET (iOS version of the Catalyst build, default 16.4).
set -euo pipefail

ENGINE_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
APP_MODULE_DIR="$(cd "$ENGINE_DIR/../app" && pwd)/modules/sarau-engine"
OUT_DIR="$APP_MODULE_DIR/ios"
XCFRAMEWORK="$OUT_DIR/SarauEngine.xcframework"
PROFILE="${PROFILE:-release}"
FEATURES="${FEATURES:-analysis}"
CATALYST_IOS="${MACCATALYST_DEPLOYMENT_TARGET:-16.4}"
PROFILE_DIR="$PROFILE"; [[ "$PROFILE" == "dev" ]] && PROFILE_DIR="debug"
T=aarch64-apple-ios-macabi

cd "$ENGINE_DIR"
rustup target list --installed | grep -qx "$T" || { echo "missing rust target: rustup target add $T" >&2; exit 1; }

if [[ ! -f "$XCFRAMEWORK/ios-arm64/libssa_ffi.a" ]]; then
  echo "==> no iOS slices yet, running build-ios.sh"
  "$ENGINE_DIR/scripts/build-ios.sh"
fi

echo "==> cargo ($PROFILE) $T"
MACOS_SDK="$(xcrun --sdk macosx --show-sdk-path)"
# bindgen (signalsmith-stretch) + cc need the macabi clang triple and the macOS SDK
# with the iOSSupport (Catalyst) headers on the search path.
env "BINDGEN_EXTRA_CLANG_ARGS_${T//-/_}=--target=arm64-apple-ios$CATALYST_IOS-macabi -isysroot $MACOS_SDK -isystem $MACOS_SDK/System/iOSSupport/usr/include -iframework $MACOS_SDK/System/iOSSupport/System/Library/Frameworks" \
  IPHONEOS_DEPLOYMENT_TARGET="$CATALYST_IOS" \
  cargo rustc -p ssa-ffi --lib --crate-type staticlib --profile "$PROFILE" --target "$T" \
    --no-default-features --features "$FEATURES"

WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT
mkdir -p "$WORK/device" "$WORK/sim" "$WORK/catalyst" "$WORK/headers"
cp "$XCFRAMEWORK/ios-arm64/libssa_ffi.a" "$WORK/device/"
cp "$XCFRAMEWORK/ios-arm64_x86_64-simulator/libssa_ffi.a" "$WORK/sim/"
cp "$ENGINE_DIR/target/$T/$PROFILE_DIR/libssa_ffi.a" "$WORK/catalyst/"
cp "$XCFRAMEWORK/ios-arm64/Headers/"* "$WORK/headers/"

rm -rf "$XCFRAMEWORK"
xcodebuild -create-xcframework \
  -library "$WORK/device/libssa_ffi.a" -headers "$WORK/headers" \
  -library "$WORK/sim/libssa_ffi.a" -headers "$WORK/headers" \
  -library "$WORK/catalyst/libssa_ffi.a" -headers "$WORK/headers" \
  -output "$XCFRAMEWORK" >/dev/null

echo "==> $XCFRAMEWORK"
ls "$XCFRAMEWORK"
