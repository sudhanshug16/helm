#!/bin/bash
# Opens a disk image of the small app and fails unless it holds this app, whole, in that version, with a helmd that runs.
#
#   scripts/verify.sh <disk image> <version> [team]
#
# `team`: the developer who has to have signed it. An update asks macOS the same (packages/protocol/src/mac-app-node.ts).
set -euo pipefail
image=$1 version=$2 team=${3:-}
mount=$(mktemp -d)
trap 'hdiutil detach -quiet "$mount" || hdiutil detach -quiet -force "$mount" || true; rmdir "$mount" || true' EXIT
hdiutil attach "$image" -quiet -nobrowse -readonly -mountpoint "$mount"
app=$mount/Helm.app
rule='identifier "dev.helm.desktop"'
if [ -n "$team" ]; then rule="$rule and anchor apple generic and certificate leaf[subject.OU] = \"$team\""; fi
codesign --verify --deep --strict --verbose=2 "-R=$rule" "$app"
is() { [ "$(plutil -extract "$1" raw "$app/Contents/Info.plist")" = "$2" ] || { echo "::error::$1 isn't $2"; exit 1; }; }
is CFBundleShortVersionString "$version"
# Without it every updater takes it for the Electron app, and would put that one in its place.
is HelmSmallApp true
[ "$(lipo -archs "$app/Contents/MacOS/Helm")" = arm64 ] || { echo "::error::The app isn't for Apple silicon"; exit 1; }
"$(dirname "$0")/../../../scripts/release/smoke-helmd.sh" "$app/Contents/Resources/bin/helmd" "$version"
