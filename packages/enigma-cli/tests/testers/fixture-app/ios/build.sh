#!/usr/bin/env bash
# Builds the fixture app for the simulator with swiftc alone. Usage: build.sh <Out.app>
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd)
mkdir -p "$1"
xcrun -sdk iphonesimulator swiftc -parse-as-library -target "$(uname -m)-apple-ios17.0-simulator" "$here/App.swift" -o "$1/TesterTasks"
cp "$here/Info.plist" "$1/Info.plist"
codesign --force --sign - "$1"
