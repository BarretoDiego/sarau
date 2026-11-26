#!/usr/bin/env python3
"""Makes expo-camera compile for Mac Catalyst (idempotent).

VisionKit's DataScannerViewController/RecognizedItem and
AVCapturePhotoOutput.isAutoDeferredPhotoDeliveryEnabled are unavailable on Catalyst.
The live VisionKit scanner is compiled out there (launchScanner throws
"unavailable"); CameraView, permissions and AVFoundation barcode scanning stay.
Usage: patch-expo-camera.py <node_modules/expo-camera/ios>
"""
import pathlib
import sys

ROOT = pathlib.Path(sys.argv[1])
MARK = "// sarau-desktop: catalyst"
IF = "#if !targetEnvironment(macCatalyst) " + MARK
ELSE = "#else"
END = "#endif"


def patch(rel, edits):
    p = ROOT / rel
    s = p.read_text()
    if MARK in s:
        print(f"ok    {rel}")
        return
    for old, new in edits:
        if s.count(old) != 1:
            raise SystemExit(f"{rel}: anchor matched {s.count(old)}x:\n{old}")
        s = s.replace(old, new)
    p.write_text(s)
    print(f"patch {rel}")


# Whole delegate: DataScannerViewControllerDelegate does not exist on Catalyst.
p = ROOT / "Current/VisionScannerDelegate.swift"
s = p.read_text()
if MARK not in s:
    a = "@available(iOS 16.0, *)\nclass VisionScannerDelegate"
    i = s.index(a)
    p.write_text(s[:i] + IF + "\n" + s[i:].rstrip("\n") + "\n" + END + "\n")
    print("patch Current/VisionScannerDelegate.swift")
else:
    print("ok    Current/VisionScannerDelegate.swift")

patch("Current/BarcodeScannerUtils.swift", [(
    "  @available(iOS 16.0, *)\n  static func visionDataScannerObjectToDictionary",
    f"{IF}\n  @available(iOS 16.0, *)\n  static func visionDataScannerObjectToDictionary",
), (
    "    return result\n  }\n\n  // iOS reports upc_a",
    f"    return result\n  }}\n{END}\n\n  // iOS reports upc_a",
)])

patch("Current/CameraSessionManager.swift", [(
    "    photoOutput.isAutoDeferredPhotoDeliveryEnabled = false\n",
    f"{IF}\n    photoOutput.isAutoDeferredPhotoDeliveryEnabled = false\n{END}\n",
)])

patch("CameraViewModule.swift", [(
    "    AsyncFunction(\"launchScanner\") { (options: VisionScannerOptions?) in\n      if #available(iOS 16.0, *) {",
    f"    AsyncFunction(\"launchScanner\") {{ (options: VisionScannerOptions?) in\n{IF}\n      if #available(iOS 16.0, *) {{",
), (
    "          launchScanner(with: options)\n        }\n      }\n    }\n",
    f"          launchScanner(with: options)\n        }}\n      }}\n{ELSE}\n      throw CameraScannerUnavailableException()\n{END}\n    }}\n",
), (
    "    AsyncFunction(\"dismissScanner\") {\n      if #available(iOS 16.0, *) {\n        await MainActor.run {\n          dismissScanner()\n        }\n      }\n    }\n",
    f"    AsyncFunction(\"dismissScanner\") {{\n{IF}\n      if #available(iOS 16.0, *) {{\n        await MainActor.run {{\n          dismissScanner()\n        }}\n      }}\n{END}\n    }}\n",
), (
    "  @available(iOS 16.0, *)\n  @MainActor\n  private func launchScanner(",
    f"{IF}\n  @available(iOS 16.0, *)\n  @MainActor\n  private func launchScanner(",
), (
    "      self?.onScannerDismissed()\n    }\n  }\n",
    f"      self?.onScannerDismissed()\n    }}\n  }}\n{END}\n",
), (
    "    if #available(iOS 16.0, *) {\n      if let controller = scannerContext?.controller as? DataScannerViewController {\n        controller.stopScanning()\n      }\n    }\n",
    f"{IF}\n    if #available(iOS 16.0, *) {{\n      if let controller = scannerContext?.controller as? DataScannerViewController {{\n        controller.stopScanning()\n      }}\n    }}\n{END}\n",
)])
