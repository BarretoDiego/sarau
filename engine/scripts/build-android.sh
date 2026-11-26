#!/usr/bin/env bash
# Builds libssa_ffi.so (with the JNI entry points, feature `jni`) for the Expo module at
# app/modules/sarau-engine/android/src/main/jniLibs/<abi>/.
#
# Needs: Android NDK (ANDROID_NDK_HOME, or $ANDROID_HOME/ndk/<version>), cargo-ndk
#   cargo install cargo-ndk
#   rustup target add aarch64-linux-android armv7-linux-androideabi x86_64-linux-android
# Env:  PROFILE=release (default) | dev, ANDROID_API (default 26: AAudio), ABIS
#       (default "arm64-v8a armeabi-v7a x86_64"), FEATURES (default "analysis,jni").
set -euo pipefail

ENGINE_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
APP_MODULE_DIR="$(cd "$ENGINE_DIR/../app" && pwd)/modules/sarau-engine"
OUT_DIR="$APP_MODULE_DIR/android/src/main/jniLibs"
PROFILE="${PROFILE:-release}"
ANDROID_API="${ANDROID_API:-26}"
ABIS="${ABIS:-arm64-v8a armeabi-v7a x86_64}"
FEATURES="${FEATURES:-analysis,jni}"

if [[ -z "${ANDROID_NDK_HOME:-}" ]]; then
  SDK="${ANDROID_HOME:-${ANDROID_SDK_ROOT:-$HOME/Library/Android/sdk}}"
  if [[ -d "$SDK/ndk" ]]; then
    ANDROID_NDK_HOME="$SDK/ndk/$(ls "$SDK/ndk" | sort -V | tail -1)"
    export ANDROID_NDK_HOME
  fi
fi
[[ -n "${ANDROID_NDK_HOME:-}" && -d "$ANDROID_NDK_HOME" ]] || {
  echo "Android NDK not found: install it (sdkmanager 'ndk;<version>') or set ANDROID_NDK_HOME" >&2; exit 1; }
command -v cargo-ndk >/dev/null || { echo "cargo-ndk not found: cargo install cargo-ndk" >&2; exit 1; }

TARGET_ARGS=()
for abi in $ABIS; do TARGET_ARGS+=(-t "$abi"); done

cd "$ENGINE_DIR"
mkdir -p "$OUT_DIR"
PROFILE_ARGS=(--release); [[ "$PROFILE" == "dev" ]] && PROFILE_ARGS=()
cargo ndk "${TARGET_ARGS[@]}" -P "$ANDROID_API" -o "$OUT_DIR" \
  build -p ssa-ffi --lib "${PROFILE_ARGS[@]}" --no-default-features --features "$FEATURES"

echo "==> $OUT_DIR"
find "$OUT_DIR" -name 'libssa_ffi.so' -exec du -h {} \;
