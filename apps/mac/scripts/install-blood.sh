#!/bin/bash
# Unpacks the one version of Blood that package.blood names, checked against ../blood.sha256, and says where it is. For CI and
# releases; on a Mac of one's own `curl -fsSL https://blood-lang.org/install.sh | sh` is as good.
#
#   scripts/install-blood.sh <folder>
#
# An archive that is in the folder already (CI's cache) isn't downloaded again, but is checked all the same. A new version needs
# the checksum of its `blood-<version>-macos-arm64.tar.gz`, from https://github.com/anomalyco/blood/releases.
set -euo pipefail
here=$(cd "$(dirname "$0")/.." && pwd)
folder=$1
version=$(sed -nE 's/^ *toolchain: "([0-9.]+)"$/\1/p' "$here/package.blood")
name=blood-$version-macos-arm64.tar.gz
if [ -z "$version" ] || ! grep -qE "^[0-9a-f]{64}  $name\$" "$here/blood.sha256"; then
  echo "install-blood.sh: blood.sha256 has no checksum for '$name', the version in package.blood." >&2; exit 1
fi
mkdir -p "$folder"
cd "$folder"
right() { [ -f "$name" ] && shasum -a 256 -c "$here/blood.sha256" >&2; }
if ! right; then
  rm -f "$name"
  curl -fsSL --proto '=https' --retry 3 --connect-timeout 20 --max-time 600 "https://github.com/anomalyco/blood/releases/download/v$version/$name" -o "$name"
  right || { rm -f "$name"; echo "install-blood.sh: $name isn't what blood.sha256 says." >&2; exit 1; }
fi
rm -rf toolchain
mkdir toolchain
tar -xzf "$name" -C toolchain
# It looks for itself in ~/.blood otherwise.
[ "$(toolchain/blood --version | cut -d ' ' -f 2)" = "$version" ] || { echo "install-blood.sh: that isn't Blood $version." >&2; exit 1; }
echo "$PWD/toolchain"
