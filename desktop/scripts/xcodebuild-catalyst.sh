#!/usr/bin/env bash
# xcodebuild step only (Release, Mac Catalyst arm64, ad hoc signature). Log: desktop/.build/xcodebuild.log
set -euo pipefail
export LANG="${LANG:-en_US.UTF-8}"
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
BUILD="$ROOT/desktop/.build"; mkdir -p "$BUILD"
cd "$ROOT/app/ios"
# IPHONEOS_DEPLOYMENT_TARGET=16.4 for every pod: pods at 15.1 map to macOS 10.15 under
# Catalyst, below Xcode 27's minimum (12.0). ARCHS=arm64: the engine/Skia Catalyst slices are arm64.
# ENABLE_HARDENED_RUNTIME=NO: ad hoc signatures carry no Team ID, so library validation
# would refuse the embedded frameworks (dyld: "different Team IDs").
if xcodebuild -workspace Sarau.xcworkspace -scheme Sarau -configuration Release \
  -destination 'platform=macOS,variant=Mac Catalyst,arch=arm64' \
  -derivedDataPath "$BUILD/DerivedData" \
  ARCHS=arm64 ONLY_ACTIVE_ARCH=YES IPHONEOS_DEPLOYMENT_TARGET=16.4 \
  CODE_SIGN_IDENTITY=- CODE_SIGN_STYLE=Manual DEVELOPMENT_TEAM= PROVISIONING_PROFILE_SPECIFIER= ENABLE_HARDENED_RUNTIME=NO \
  build > "$BUILD/xcodebuild.log" 2>&1; then
  echo "BUILD SUCCEEDED"
else
  { grep -E "error:|ambiguous" "$BUILD/xcodebuild.log" | grep -v '^ ' | sort -u | head -25; } || true
  echo "BUILD FAILED (see $BUILD/xcodebuild.log)"; exit 1
fi
