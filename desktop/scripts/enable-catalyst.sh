#!/usr/bin/env bash
# Turns on Mac Catalyst in the generated app/ios project (prebuild output, gitignored):
# app target build settings + react_native_post_install(:mac_catalyst_enabled => true).
# Idempotent.
set -euo pipefail
IOS_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/../../app/ios" && pwd)"
PBX="$IOS_DIR/Sarau.xcodeproj/project.pbxproj"
sed -i '' 's/:mac_catalyst_enabled => false/:mac_catalyst_enabled => true/' "$IOS_DIR/Podfile"
if ! grep -q SUPPORTS_MACCATALYST "$PBX"; then
  sed -i '' -E 's/^([[:space:]]*)PRODUCT_BUNDLE_IDENTIFIER = (.*);$/\1PRODUCT_BUNDLE_IDENTIFIER = \2;\
\1SUPPORTS_MACCATALYST = YES;\
\1SUPPORTS_MAC_DESIGNED_FOR_IPHONE_IPAD = NO;\
\1DERIVE_MACCATALYST_PRODUCT_BUNDLE_IDENTIFIER = NO;/' "$PBX"
fi
grep -c "SUPPORTS_MACCATALYST = YES" "$PBX" | xargs echo "catalyst-enabled build configurations:"
