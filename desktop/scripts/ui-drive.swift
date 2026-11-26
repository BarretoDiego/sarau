import CoreGraphics
import Foundation
// Drives the Sarau window for screenshots/tests (needs Accessibility/Input permission for the caller).
// usage: swift ui-drive.swift scroll <lines> | click <x> <y>   (points from the main window top-left)
let a = CommandLine.arguments
let list = CGWindowListCopyWindowInfo([.optionOnScreenOnly], kCGNullWindowID) as! [[String: Any]]
let w = list.filter { ($0[kCGWindowOwnerName as String] as? String) == "Sarau" && ($0[kCGWindowLayer as String] as? Int) == 0 }.max { (($0[kCGWindowBounds as String] as! [String: CGFloat])["Width"]!) < (($1[kCGWindowBounds as String] as! [String: CGFloat])["Width"]!) }!
let b = w[kCGWindowBounds as String] as! [String: CGFloat]
let ox = b["X"]!, oy = b["Y"]!, ww = b["Width"]!, wh = b["Height"]!
let src = CGEventSource(stateID: .hidSystemState)
func move(_ p: CGPoint) { CGEvent(mouseEventSource: src, mouseType: .mouseMoved, mouseCursorPosition: p, mouseButton: .left)?.post(tap: .cghidEventTap) }
if a[1] == "scroll" {
  let p = CGPoint(x: ox + ww / 2, y: oy + wh / 2); move(p); usleep(100_000)
  let dy = Int32(a[2])!
  for _ in 0..<abs(dy) { CGEvent(scrollWheelEvent2Source: src, units: .line, wheelCount: 1, wheel1: dy > 0 ? -5 : 5, wheel2: 0, wheel3: 0)?.post(tap: .cghidEventTap); usleep(20_000) }
} else if a[1] == "click" {
  let p = CGPoint(x: ox + CGFloat(Double(a[2])!), y: oy + CGFloat(Double(a[3])!)); move(p); usleep(100_000)
  CGEvent(mouseEventSource: src, mouseType: .leftMouseDown, mouseCursorPosition: p, mouseButton: .left)?.post(tap: .cghidEventTap); usleep(60_000)
  CGEvent(mouseEventSource: src, mouseType: .leftMouseUp, mouseCursorPosition: p, mouseButton: .left)?.post(tap: .cghidEventTap)
}
print("ok", ox, oy, ww, wh)
