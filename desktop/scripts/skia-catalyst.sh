#!/usr/bin/env bash
# Adds an ios-arm64-maccatalyst slice to every Skia xcframework that
# @shopify/react-native-skia copied into node_modules/@shopify/react-native-skia/libs/ios
# (it ships only iOS device/simulator/macOS/tvOS slices). Run after `pod install`
# (the podspec copies the libs during install). Idempotent.
set -euo pipefail
APP_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/../../app" && pwd)"
LIBS="$APP_DIR/node_modules/@shopify/react-native-skia/libs/ios"
RETAG="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/retag-catalyst.py"
[[ -d "$LIBS" ]] || { echo "missing $LIBS (run pod install first)" >&2; exit 1; }
for xcf in "$LIBS"/*.xcframework; do
  name="$(basename "$xcf" .xcframework)"
  if [[ -d "$xcf/ios-arm64-maccatalyst" ]]; then echo "ok   $name"; continue; fi
  dev="$(ls -d "$xcf"/ios-arm64*/ | grep -v simulator | head -1)"
  sim="$(ls -d "$xcf"/ios-*simulator/ | head -1)"
  work="$(mktemp -d)"
  mkdir -p "$work/dev" "$work/sim" "$work/cat"
  cp "$dev/$name.a" "$work/dev/"; cp "$sim/$name.a" "$work/sim/"
  lipo "$dev/$name.a" -thin arm64 -output "$work/cat/$name.a"
  python3 -I "$RETAG" "$work/cat/$name.a"
  rm -rf "$xcf"
  xcodebuild -create-xcframework -library "$work/dev/$name.a" -library "$work/sim/$name.a" \
    -library "$work/cat/$name.a" -output "$xcf" >/dev/null
  rm -rf "$work"
  echo "add  $name -> $(ls "$xcf" | tr '\n' ' ')"
done
