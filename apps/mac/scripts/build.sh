#!/bin/bash
# Makes Helm.app, signed ad hoc, in apps/mac/build.
#
#   scripts/build.sh [--release] [--version X.Y.Z] [--resources DIR | --bare]
#
# Without --release it is a test build: "Helm Test", dev.helm.mac.test, with folders and a port of its own, and it takes no
# links. --resources: where bin/helmd and web/ are (default: apps/desktop/resources, made there by `bun run prepare:sidecar`
# and `bun run build`). --bare: without them, to look at the size of the app alone.
set -euo pipefail
here=$(cd "$(dirname "$0")/.." && pwd)
desktop=$here/../desktop
resources=$desktop/resources
release=0 bare=0 version=0.0.0
while [ $# -gt 0 ]; do
  case $1 in
    --release) release=1 ;;
    --bare) bare=1 ;;
    --version) version=$2; shift ;;
    --resources) resources=$2; shift ;;
    *) echo "build.sh: what is $1?" >&2; exit 2 ;;
  esac
  shift
done
if [ $bare = 0 ] && { [ ! -x "$resources/bin/helmd" ] || [ ! -f "$resources/web/index.html" ]; }; then
  echo "build.sh: no bin/helmd or web/index.html in $resources. Make them in apps/desktop, or use --bare." >&2; exit 1
fi
export PATH="$HOME/.blood/bin:$PATH" MACOSX_DEPLOYMENT_TARGET=15.0
out=$here/build
name=$([ $release = 1 ] && echo Helm || echo "Helm Test")
app=$out/stage/$name.app
rm -rf "$out/stage"
mkdir -p "$app/Contents/MacOS" "$app/Contents/Resources"
(cd "$here" && blood build --release --opt=z --lto=thin -o "$out/stage/helm")
cp "$out/stage/helm" "$app/Contents/MacOS/Helm"
strip -S -x "$app/Contents/MacOS/Helm"

info=$app/Contents/Info.plist
cp "$here/Info.plist" "$info"
plutil -replace CFBundleShortVersionString -string "$version" "$info"
plutil -replace CFBundleVersion -string "$version" "$info"
if [ $release = 0 ]; then
  plutil -replace CFBundleIdentifier -string dev.helm.mac.test "$info"
  plutil -replace CFBundleName -string "$name" "$info"
  plutil -replace CFBundleDisplayName -string "$name" "$info"
  # macOS must never hand a link to a test build.
  plutil -remove CFBundleURLTypes "$info"
fi
cp "$desktop/assets/icons/icon.icns" "$app/Contents/Resources/icon.icns"
# The menu bar shows 18 points: 18 and 36 pixels are all it needs, and the full picture is 1024.
sips -z 18 18 "$desktop/assets/icons/icon.png" --out "$app/Contents/Resources/Tray.png" >/dev/null
sips -z 36 36 "$desktop/assets/icons/icon.png" --out "$app/Contents/Resources/Tray@2x.png" >/dev/null
# The plugin that setup puts into Ardia: nothing but what Ardia may see.
mkdir "$app/Contents/Resources/ardia-plugin"
cp -R "$desktop/ardia-plugin/plugin.json" "$desktop/ardia-plugin/NOTICE" "$desktop/ardia-plugin/src" "$app/Contents/Resources/ardia-plugin/"

hard=(--force --sign - --options runtime --timestamp=none)
if [ $bare = 0 ]; then
  mkdir "$app/Contents/Resources/bin"
  cp "$resources/bin/helmd" "$app/Contents/Resources/bin/helmd"
  rsync -a --exclude '*.map' "$resources/web" "$app/Contents/Resources/"
  codesign "${hard[@]}" --entitlements "$desktop/assets/entitlements.mac.plist" "$app/Contents/Resources/bin/helmd"
fi
codesign "${hard[@]}" --entitlements "$here/Helm.entitlements" "$app"
codesign --verify --deep --strict "$app"
rm -rf "$out/$name.app"
mv "$app" "$out/$name.app"
rm -rf "$out/stage"
echo "$out/$name.app"
