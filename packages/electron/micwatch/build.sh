#!/bin/bash
# Builds the microphone-use helper: one universal (arm64 + x86_64)
# executable, build/CodecastMicUsers, from Sources/main.swift. No-op when the
# binary is newer than its sources. Codecast.app ships it in Resources (signed
# with the Developer ID by electron-builder) and main.js runs it on the
# meeting-detection tick.
set -e
cd "$(dirname "$0")"
OUT=build/CodecastMicUsers
MIN=12.0
if [ -f "$OUT" ] && [ -z "$(find Sources build.sh -newer "$OUT" -type f)" ]; then exit 0; fi
mkdir -p build
for arch in arm64 x86_64; do
  xcrun swiftc -O -swift-version 5 -target "$arch-apple-macos$MIN" -framework CoreAudio -o "build/mic-$arch" Sources/main.swift
done
lipo -create build/mic-arm64 build/mic-x86_64 -output "$OUT"
rm -f build/mic-arm64 build/mic-x86_64
echo "micwatch: built $OUT ($(lipo -archs "$OUT"))"
