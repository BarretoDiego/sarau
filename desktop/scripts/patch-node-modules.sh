#!/usr/bin/env bash
# Idempotent source fixes in app/node_modules that only matter for the Mac Catalyst build
# (node_modules is not versioned; build-mac.sh re-applies these after every install).
set -euo pipefail
NM="$(cd "$(dirname "${BASH_SOURCE[0]}")/../../app/node_modules" && pwd)"

# Reanimated: on Catalyst <AppKit/AppKit.h> is "available" but drags in QuickDraw, whose
# Rect/Point clash with Reanimated's C++ types. Catalyst uses the UIKit branch anyway.
f="$NM/react-native-reanimated/apple/reanimated/apple/REAReducedMotion.h"
grep -q 'TARGET_OS_MACCATALYST' "$f" || \
  sed -i '' 's|^#if __has_include(<AppKit/AppKit.h>)$|#if __has_include(<AppKit/AppKit.h>) \&\& !TARGET_OS_MACCATALYST|' "$f"


# expo-camera: VisionKit live scanner is unavailable on Catalyst (see the script header).
python3 -I "$(dirname "${BASH_SOURCE[0]}")/patch-expo-camera.py" "$NM/expo-camera/ios"

# expo-secure-store: Mac Catalyst only has the data protection keychain, which needs an
# entitlement an ad hoc signature cannot carry ("A required entitlement is not present").
# Append a file-backed SecItem shim (secure-store-catalyst-shim.swift, Catalyst-only).
f="$NM/expo-secure-store/ios/SecureStoreModule.swift"
if ! grep -q 'sarau-desktop: catalyst' "$f"; then
  cat "$(dirname "${BASH_SOURCE[0]}")/secure-store-catalyst-shim.swift" >> "$f"
  echo "patch expo-secure-store"
else
  echo "ok    expo-secure-store"
fi
