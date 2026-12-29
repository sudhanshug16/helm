#!/usr/bin/env bash
# Builds "Helm for Ardia.app" (electron-builder.trial.yml) for Apple Silicon on Linux, signed ad hoc, as a zip.
#   scripts/package-trial.sh OUT_DIR
# Needs rcodesign (RCODESIGN) and the released Helm.app unpacked (HELM_APP): its three Swift helpers cannot be built here.
# They change rarely; the check below fails when their source is newer than that release.
set -euo pipefail
out=$(realpath -m "${1:?output folder}"); cd -- "$(dirname -- "$0")/.."
cache=$HOME/.cache; rcodesign=${RCODESIGN:-$(find "$cache/helm-cef/rcodesign" -name rcodesign -type f | head -1)}
helm=${HELM_APP:-"$(ls -d "$cache"/helm-ardia/macapp/helm/*/Helm.app | tail -1)"}
version=${VERSION:-$(basename "$(dirname "$helm")" | grep -oE '[0-9]+\.[0-9]+\.[0-9]+')}
git diff --quiet "v$version" HEAD -- scripts/helm-mac-panel.mm scripts/helm-modifier-key.swift scripts/helm-screen-point.swift \
  || { echo "The Swift helpers changed since v$version; use a newer Helm.app." >&2; exit 1; }
export HELM_BUILD_VERSION=$version TMPDIR=$cache/helm-ardia/macapp/tmp; mkdir -p "$TMPDIR"  # /tmp is too small for Electron
export VITE_HELM_PORT=4244
bun scripts/prepare-extensions.ts; bun run build >/dev/null 2>&1
bun build electron/trial.ts --target=node --external=electron --outfile=dist-electron/trial.cjs --format=cjs >/dev/null
# The window must never reach the installed Helm: it would show and change the real data.
if grep -rqE 'https?://(127\.0\.0\.1|localhost):4242' dist dist-electron/main.cjs || ! grep -rq 4244 dist/assets; then
  echo "The interface still names port 4242." >&2; exit 1
fi
rm -rf resources/bin; mkdir -p resources/bin
(cd ../../packages/daemon && bun scripts/build-binary.ts --target=bun-darwin-arm64 --outfile "$OLDPWD/resources/bin/helmd" >/dev/null)
cp "$helm"/Contents/Resources/bin/helm-{mac-panel.node,modifier-key,screen-point} resources/bin/
rm -rf release-trial; bunx electron-builder --mac dir --arm64 --config electron-builder.trial.yml -c.extraMetadata.version="$version" --publish never
app="release-trial/mac-arm64/Helm for Ardia.app"; ents=assets/entitlements.mac.plist
# Links and the default browser stay with the installed Helm. A child config cannot take the parent's `protocols` away.
python3 -I - "$app/Contents/Info.plist" <<'PY'
import plistlib, sys
plist = plistlib.load(open(sys.argv[1], "rb")); plist.pop("CFBundleURLTypes", None); plistlib.dump(plist, open(sys.argv[1], "wb"))
PY
sign() { "$rcodesign" sign "$@" >/dev/null 2>&1 || { echo "signing failed: ${*: -1}" >&2; exit 1; }; }
# Inside out: signing a bundle seals what is already in it.
for f in "$app"/Contents/Resources/bin/*; do sign --binary-identifier "$(basename "$f" .node)" --entitlements-xml-file "$ents" "$f"; done
for f in "$app"/Contents/Frameworks/*.framework; do sign "$f"; done
for f in "$app"/Contents/Frameworks/*.app; do sign --entitlements-xml-file "$ents" "$f"; done
sign --exclude '**' --entitlements-xml-file "$ents" "$app"
mkdir -p "$out"; rm -f "$out/Helm-for-Ardia-app-macos-arm64.zip"
(cd release-trial/mac-arm64 && zip -qry -1 "$out/Helm-for-Ardia-app-macos-arm64.zip" "Helm for Ardia.app"); ls -l "$out"/*.zip
