#!/usr/bin/env python3
"""Retag a thin arm64 iOS static archive (or object) as Mac Catalyst, in place.

Rewrites the platform field of every LC_BUILD_VERSION load command from
PLATFORM_IOS (2) to PLATFORM_MACCATALYST (6). Sizes never change, so the
archive layout and its symbol table stay valid (duplicate member names are fine).

Used by desktop/scripts/skia-catalyst.sh because @shopify/react-native-skia ships
no maccatalyst slice. iOS and Mac Catalyst share the same SDK surface (UIKit,
Metal, CoreText), so iOS-compiled objects link and run under Catalyst.
"""
import struct
import sys

MH_MAGIC_64 = 0xFEEDFACF
LC_BUILD_VERSION = 0x32
LC_VERSION_MIN_IPHONEOS = 0x25
PLATFORM_IOS, PLATFORM_MACCATALYST = 2, 6


def patch_macho(buf, off):
    magic, _cpu, _sub, _ft, ncmds, _sz, _flags, _res = struct.unpack_from("<IiiIIIII", buf, off)
    if magic != MH_MAGIC_64:
        return 0
    p, n = off + 32, 0
    for _ in range(ncmds):
        cmd, cmdsize = struct.unpack_from("<II", buf, p)
        if cmd == LC_VERSION_MIN_IPHONEOS:
            raise SystemExit("LC_VERSION_MIN_IPHONEOS found; cannot retag in place")
        if cmd == LC_BUILD_VERSION:
            (platform,) = struct.unpack_from("<I", buf, p + 8)
            if platform == PLATFORM_IOS:
                struct.pack_into("<I", buf, p + 8, PLATFORM_MACCATALYST)
                n += 1
            elif platform != PLATFORM_MACCATALYST:
                raise SystemExit(f"unexpected platform {platform} at {p}")
        p += cmdsize
    return n


def main(path):
    buf = bytearray(open(path, "rb").read())
    patched = 0
    if buf[:8] == b"!<arch>\n":
        p = 8
        while p + 60 <= len(buf):
            hdr = buf[p:p + 60]
            name = hdr[0:16].decode().strip()
            size = int(hdr[48:58].decode().strip())
            data = p + 60
            name_len = int(name[3:]) if name.startswith("#1/") else 0
            body = data + name_len
            if body + 4 <= len(buf) and struct.unpack_from("<I", buf, body)[0] == MH_MAGIC_64:
                patched += patch_macho(buf, body)
            p = data + size
            if p % 2:
                p += 1
    else:
        patched = patch_macho(buf, 0)
    open(path, "wb").write(buf)
    print(f"{path}: retagged {patched} objects")


if __name__ == "__main__":
    for a in sys.argv[1:]:
        main(a)
