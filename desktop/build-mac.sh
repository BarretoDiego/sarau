#!/usr/bin/env bash
# Builds Sarau as a Mac Catalyst app (Release, arm64, ad hoc "Sign to Run Locally")
# and installs it to /Applications/Sarau.app.
#
#   desktop/build-mac.sh            build + install
#   desktop/build-mac.sh --no-install
#   desktop/build-mac.sh --clean    also wipes desktop/.build (DerivedData, ~3-5 GB)
#
# Steps: Rust engine Catalyst slice -> expo prebuild (app/ios, gitignored) ->
# Catalyst switches in the generated project -> pod install -> Skia Catalyst slices ->
# xcodebuild -> install (previous app moved to ~/Applications/Sarau.app.bak-<date>).
# See desktop/README.md for why Catalyst and what does not work on the Mac yet.
set -euo pipefail
export LANG="${LANG:-en_US.UTF-8}" LC_ALL="${LC_ALL:-en_US.UTF-8}"

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
APP="$ROOT/app"
BUILD="$ROOT/desktop/.build"
INSTALL=1
for a in "$@"; do
  case "$a" in
    --no-install) INSTALL=0 ;;
    --clean) rm -rf "$BUILD" ;;
    *) echo "unknown option $a" >&2; exit 2 ;;
  esac
done
mkdir -p "$BUILD"

echo "==> engine: iOS slices + Mac Catalyst slice (from the current engine/ sources)"
[[ "${SKIP_ENGINE:-0}" == 1 ]] || "$ROOT/engine/scripts/build-ios.sh"
"$ROOT/engine/scripts/build-mac.sh"

cd "$APP"
# Never install/clean node_modules here: other tools share it. Fail instead.
[[ -d node_modules/expo ]] || { echo "app/node_modules missing: run npm ci in app/ first" >&2; exit 1; }
echo "==> Catalyst source fixes in node_modules (Reanimated, expo-camera, expo-secure-store)"
"$ROOT/desktop/scripts/patch-node-modules.sh"

echo "==> expo prebuild (ios)"
CI=1 npx expo prebuild -p ios --no-install

echo "==> enable Mac Catalyst in app/ios"
"$ROOT/desktop/scripts/enable-catalyst.sh"

echo "==> pod install (Expo modules from source: the precompiled ones have no Catalyst slice)"
cd "$APP/ios"
EXPO_USE_PRECOMPILED_MODULES=0 pod install
"$ROOT/desktop/scripts/skia-catalyst.sh"
# Skia slices added after the first install: reinstall so the xcframework copy scripts see them.
EXPO_USE_PRECOMPILED_MODULES=0 pod install >/dev/null
# Switch the RN prebuilts to Release now (the build phases would re-extract them from the
# tarballs mid-build and undo the next fix), then repair their Catalyst framework layout.
RN="$APP/node_modules/react-native"
RNV="$(node -p "require('$RN/package.json').version")"
# (both scripts resolve their marker files relative to the Pods directory)
(cd "$APP/ios/Pods" && node "$RN/scripts/replace-rncore-version.js" -c Release -r "$RNV" -p "$APP/ios/Pods" >/dev/null)
(cd "$APP/ios/Pods" && node "$RN/third-party-podspecs/replace_dependencies_version.js" -c Release -r "$RNV" -p "$APP/ios/Pods" >/dev/null)
"$ROOT/desktop/scripts/fix-rn-catalyst-frameworks.sh"

echo "==> xcodebuild (Release, Mac Catalyst arm64) — log: $BUILD/xcodebuild.log"
"$ROOT/desktop/scripts/xcodebuild-catalyst.sh"

PRODUCT="$BUILD/DerivedData/Build/Products/Release-maccatalyst/Sarau.app"
codesign --verify --deep "$PRODUCT"
echo "==> built $PRODUCT"

if [[ "$INSTALL" == 1 ]]; then
  osascript -e 'tell application id "org.selfstream.sarau" to quit' >/dev/null 2>&1 || true
  if [[ -e /Applications/Sarau.app ]]; then
    mkdir -p "$HOME/Applications"
    BAK="$HOME/Applications/Sarau.app.bak-$(date +%Y%m%d-%H%M%S)"
    mv /Applications/Sarau.app "$BAK"
    echo "==> previous app moved to $BAK"
  fi
  ditto "$PRODUCT" /Applications/Sarau.app
  echo "==> installed /Applications/Sarau.app"
fi
