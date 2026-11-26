#!/usr/bin/env bash
# React Native 0.88.1's prebuilt tarballs (React-Core-prebuilt, ReactNativeDependencies)
# ship their maccatalyst frameworks with the symlinks dereferenced (top-level copies +
# Versions/A + a real Versions/Current directory); codesign rejects them with
# "bundle format is ambiguous". Rebuild the versioned layout inside app/ios/Pods.
# Idempotent; rerun after pod install or a Debug<->Release switch (the
# replace-*-version.js build phases re-extract the tarballs then).
set -euo pipefail
PODS="$(cd "$(dirname "${BASH_SOURCE[0]}")/../../app/ios/Pods" && pwd)"

fix() {
  local fw="$1" bin; bin="$(basename "$fw" .framework)"
  [[ -d "$fw" ]] || { echo "skip $fw (missing)"; return; }
  if [[ -L "$fw/$bin" && -L "$fw/Versions/Current" ]]; then echo "ok   $bin.framework"; return; fi
  (
    cd "$fw"
    local A=Versions/A
    mkdir -p "$A/Resources"
    [[ -f Resources/Info.plist ]] && cp Resources/Info.plist "$A/Resources/Info.plist"
    for e in *; do
      case "$e" in
        Versions|Resources|"$bin") ;;
        Headers|Modules) rm -rf "${A:?}/$e"; mv "$e" "$A/" ;;
        *) rm -rf "${A:?}/Resources/$e"; mv "$e" "$A/Resources/" ;;  # bundles, PrivacyInfo
      esac
    done
    rm -rf "$bin" Resources Versions/Current
    ln -s A Versions/Current
    for l in "$bin" Resources Headers Modules; do
      if [[ -e "Versions/Current/$l" ]]; then ln -sfn "Versions/Current/$l" "$l"; fi
    done
  )
  echo "fix  $bin.framework: $(ls "$fw" | tr '\n' ' ')"
}

fix "$PODS/React-Core-prebuilt/React.xcframework/ios-arm64_x86_64-maccatalyst/React.framework"
fix "$PODS/ReactNativeDependencies/framework/packages/react-native/ReactNativeDependencies.xcframework/ios-arm64_x86_64-maccatalyst/ReactNativeDependencies.framework"
