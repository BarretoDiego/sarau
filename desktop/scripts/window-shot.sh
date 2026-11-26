#!/usr/bin/env bash
# Captures the Sarau window (no shadow) to the given PNG: window-shot.sh out.png [owner-name]
set -euo pipefail
OUT="$1"; OWNER="${2:-Sarau}"
ID="$(WIN_OWNER="$OWNER" swift -e '
import CoreGraphics
import Foundation
let owner = ProcessInfo.processInfo.environment["WIN_OWNER"]!
let list = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID) as! [[String: Any]]
let w = list.filter { ($0[kCGWindowOwnerName as String] as? String) == owner && ($0[kCGWindowLayer as String] as? Int) == 0 }.max { (($0[kCGWindowBounds as String] as! [String: CGFloat])["Width"]!) < (($1[kCGWindowBounds as String] as! [String: CGFloat])["Width"]!) }
if let n = w?[kCGWindowNumber as String] as? Int { print(n) }
')"
[[ -n "$ID" ]] || { echo "no on-screen window for $OWNER" >&2; exit 1; }
screencapture -o -x -l"$ID" "$OUT"
echo "$OUT (window $ID)"
