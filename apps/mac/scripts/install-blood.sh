#!/bin/bash
# Unpacks the one version of Blood that package.blood names, checked against ../blood.sha256, and says where it is. For CI and
# releases; on a machine of one's own `curl -fsSL https://blood-lang.org/install.sh | sh` is as good.
#
#   scripts/install-blood.sh <folder>
#
# Supports macOS arm64, Linux x86_64, and Linux arm64. An archive already in <folder> (CI's cache) isn't downloaded again,
# but is checked against blood.sha256 all the same.
set -euo pipefail
here=$(cd "$(dirname "$0")/.." && pwd)
folder=$1
version=$(sed -nE 's/^ *toolchain: "([0-9.]+)"$/\1/p' "$here/package.blood")
os=$(uname -s)
arch=$(uname -m)
case "$os:$arch" in
  Darwin:arm64)   target=macos-arm64 ;;
  Linux:x86_64)   target=linux-x86_64 ;;
  Linux:aarch64|Linux:arm64) target=linux-arm64 ;;
  *) echo "install-blood.sh: unsupported host $os/$arch." >&2; exit 1 ;;
esac
name=blood-$version-$target.tar.gz
line=$(grep -E "^[0-9a-f]{64}  $name\$" "$here/blood.sha256" || true)
if [ -z "$version" ] || [ -z "$line" ]; then
  echo "install-blood.sh: blood.sha256 has no checksum for '$name', the version in package.blood." >&2; exit 1
fi
mkdir -p "$folder"
cd "$folder"
check_sha() {
  if command -v sha256sum >/dev/null 2>&1; then
    printf '%s\n' "$line" | sha256sum -c - >&2
  else
    printf '%s\n' "$line" | shasum -a 256 -c - >&2
  fi
}
right() { [ -f "$name" ] && check_sha; }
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
