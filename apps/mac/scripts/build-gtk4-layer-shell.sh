#!/bin/bash
# Builds and installs gtk4-layer-shell from its pinned upstream source archive (verified by SHA-256).
# Ubuntu 24.04 LTS does not package gtk4-layer-shell, and bundling our own copy keeps the AppImage
# and .deb working on Ubuntu 24.04+, Debian 13, Fedora, and Arch without distro package drift.
#
#   scripts/build-gtk4-layer-shell.sh [--prefix /usr/local] [--cache-dir DIR]
set -euo pipefail

VERSION="1.3.0"
SHA256="1ebb01ab14e98afd1727f68f64981c37bd23305b1f131f5667c02b94cf593192"
URL="https://github.com/wmww/gtk4-layer-shell/archive/refs/tags/v${VERSION}.tar.gz"

prefix="/usr/local"
cache_dir=""
while [ $# -gt 0 ]; do
  case "$1" in
    --prefix) prefix=$2; shift ;;
    --cache-dir) cache_dir=$2; shift ;;
    *) echo "build-gtk4-layer-shell.sh: unknown option $1" >&2; exit 2 ;;
  esac
  shift
done

lib="$prefix/lib/libgtk4-layer-shell.so.${VERSION}"
lic="$prefix/share/licenses/gtk4-layer-shell/LICENSE"
if [ -f "$lib" ] && [ -f "$lic" ]; then
  echo "gtk4-layer-shell ${VERSION} already installed in ${prefix}"
  exit 0
fi

work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT

tarball="${cache_dir:+$cache_dir/gtk4-layer-shell-${VERSION}.tar.gz}"
if [ -z "$tarball" ]; then
  tarball="$work/gtk4-layer-shell-${VERSION}.tar.gz"
else
  mkdir -p "$cache_dir"
fi

check_sha() {
  [ -f "$tarball" ] && printf '%s  %s\n' "$SHA256" "$tarball" | sha256sum -c - >/dev/null 2>&1
}

if ! check_sha; then
  rm -f "$tarball"
  curl -fsSL --proto '=https' --retry 3 --connect-timeout 20 --max-time 180 "$URL" -o "$tarball"
  check_sha || { rm -f "$tarball"; echo "build-gtk4-layer-shell.sh: SHA-256 mismatch for v${VERSION}" >&2; exit 1; }
fi

tar -xzf "$tarball" -C "$work"
src="$work/gtk4-layer-shell-${VERSION}"
build="$work/build"

meson setup "$build" "$src" \
  --prefix="$prefix" \
  --libdir=lib \
  --buildtype=release \
  -Dexamples=false \
  -Ddocs=false \
  -Dtests=false \
  -Dintrospection=false \
  -Dvapi=false
ninja -C "$build"

run_install() {
  if [ "$(id -u)" -eq 0 ] || { [ -d "$prefix/lib" ] && [ -w "$prefix/lib" ] && [ -w "$prefix" ]; } || { [ ! -e "$prefix" ] && [ -w "$(dirname "$prefix")" ]; }; then
    "$@"
  else
    sudo "$@"
  fi
}

run_install ninja -C "$build" install
run_install mkdir -p "$prefix/share/licenses/gtk4-layer-shell"
run_install install -m 0644 "$src/LICENSE" "$lic"
if [ "$prefix" = "/usr/local" ] && command -v ldconfig >/dev/null 2>&1; then
  run_install ldconfig
fi

echo "installed gtk4-layer-shell ${VERSION} into ${prefix}"
