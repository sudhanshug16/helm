#!/bin/bash
# Makes Helm.app in apps/mac/build.
#
#   scripts/build.sh [--release] [--version X.Y.Z] [--resources DIR | --bare] [--sign IDENTITY] [--dmg]
#
# Without --release it is a test build: "Helm Test", dev.helm.mac.test, with folders and a port of its own, and it takes no
# links. --resources: where bin/helmd and web/ are (default: apps/desktop/resources, made there by `bun run prepare:sidecar`
# and `bun run build`). --bare: without them, to look at the size of the app alone. --sign: a Developer ID in the keychain,
# instead of an ad hoc signature. --dmg: also the disk image that a release has. HELM_SENTRY_DSN and HELM_BACKEND_SENTRY_DSN:
# where crash reports of the app and of helmd go; without them this build sends none.
set -euo pipefail
here=$(cd "$(dirname "$0")/.." && pwd)
desktop=$here/../desktop
resources=$desktop/resources
release=0 bare=0 version=0.0.0 identity=- dmg=0
while [ $# -gt 0 ]; do
  case $1 in
    --release) release=1 ;;
    --bare) bare=1 ;;
    --version) version=$2; shift ;;
    --resources) resources=$2; shift ;;
    --sign) identity=$2; shift ;;
    --dmg) dmg=1 ;;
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
plutil -replace HelmSentryDSN -string "${HELM_SENTRY_DSN:-}" "$info"
plutil -replace HelmBackendSentryDSN -string "${HELM_BACKEND_SENTRY_DSN:-}" "$info"
if [ $release = 0 ]; then
  plutil -replace CFBundleIdentifier -string dev.helm.mac.test "$info"
  plutil -replace CFBundleName -string "$name" "$info"
  plutil -replace CFBundleDisplayName -string "$name" "$info"
  # macOS must never hand a link to a test build.
  plutil -remove CFBundleURLTypes "$info"
  # So that a test can have a pretended GitHub on this computer. The released app only gets HTTPS.
  plutil -replace NSAppTransportSecurity -json '{"NSAllowsLocalNetworking":true}' "$info"
fi
cp "$desktop/assets/icons/icon.icns" "$app/Contents/Resources/icon.icns"
# The menu bar shows 18 points: 18 and 36 pixels are all it needs, and the full picture is 1024.
sips -z 18 18 "$desktop/assets/icons/icon.png" --out "$app/Contents/Resources/Tray.png" >/dev/null
sips -z 36 36 "$desktop/assets/icons/icon.png" --out "$app/Contents/Resources/Tray@2x.png" >/dev/null
# The plugin that setup puts into Ardia: nothing but what Ardia may see.
mkdir "$app/Contents/Resources/ardia-plugin"
cp -R "$desktop/ardia-plugin/plugin.json" "$desktop/ardia-plugin/NOTICE" "$desktop/ardia-plugin/src" "$app/Contents/Resources/ardia-plugin/"

hard=(--force --sign "$identity" --options runtime)
# Apple notarizes only what has its time stamp. An ad hoc signature can't have one.
if [ "$identity" = - ]; then hard+=(--timestamp=none); else hard+=(--timestamp); fi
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

if [ $dmg = 1 ]; then
  # The name updaters look for: desktopFiles in packages/daemon/src/updates/release-client.ts, `asset` in src/install.blood. Never
  # `Helm_…`, which is the Electron app's for every updater, install.sh and the Hub's download page.
  image=$out/Helm-Small_${version}_aarch64.dmg
  mkdir "$out/stage"
  cp -c -R "$out/$name.app" "$out/stage/" 2>/dev/null || cp -R "$out/$name.app" "$out/stage/"
  ln -s /Applications "$out/stage/Applications"
  # hdiutil sometimes finds its own new volume busy, on GitHub's machines above all.
  for i in 1 2 3; do
    rm -f "$image"
    if hdiutil create -quiet -volname "$name" -srcfolder "$out/stage" -format ULFO -fs HFS+ "$image"; then break; fi
    if [ "$i" = 3 ]; then echo "build.sh: no disk image" >&2; exit 1; fi
    sleep 5
  done
  rm -rf "$out/stage"
  if [ "$identity" != - ]; then codesign --force --sign "$identity" --timestamp "$image"; fi
  echo "$image"
fi
