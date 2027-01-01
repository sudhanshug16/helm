#!/bin/bash
# Verifies a Linux AppImage or .deb produced by build-linux.sh: ELF arch, metadata, desktop entry, and bundled helmd.
#
#   scripts/verify-linux.sh <AppImage-or-deb> <version> [amd64|arm64]
set -euo pipefail

artifact=$1
version=$2
arch=${3:-amd64}
smoke=$(cd "$(dirname "$0")/../../../scripts/release" && pwd)/smoke-helmd.sh

case "$arch" in
  amd64|x86_64|x64) elf_expect="x86-64"; deb_arch="amd64" ;;
  arm64|aarch64)    elf_expect="aarch64"; deb_arch="arm64" ;;
  *) echo "verify-linux.sh: unsupported arch $arch" >&2; exit 2 ;;
esac

work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT

check_elf() {
  local bin=$1
  [ -x "$bin" ] || { echo "::error::$bin is missing or not executable"; exit 1; }
  local hdr
  hdr=$(od -An -tx1 -N4 "$bin" | tr -d ' \n')
  [ "$hdr" = "7f454c46" ] || { echo "::error::$bin is not an ELF binary ($hdr)"; exit 1; }
  if command -v readelf >/dev/null 2>&1; then
    local mach
    mach=$(readelf -h "$bin" | grep -i Machine || true)
    case "$elf_expect:$mach" in
      x86-64:*X86-64*|x86-64:*x86-64*|aarch64:*AArch64*) ;;
      *) echo "::error::$bin machine mismatch: expected $elf_expect, got '$mach'"; exit 1 ;;
    esac
  fi
}

check_resources() {
  local res=$1 want_kind=$2
  [ "$(cat "$res/VERSION")" = "$version" ] || { echo "::error::VERSION isn't $version"; exit 1; }
  [ "$(cat "$res/BUNDLE_ID")" = "dev.helm.desktop" ] || { echo "::error::BUNDLE_ID isn't dev.helm.desktop"; exit 1; }
  [ "$(cat "$res/INSTALL_KIND")" = "$want_kind" ] || { echo "::error::INSTALL_KIND isn't $want_kind"; exit 1; }
  [ -f "$res/ardia-plugin/plugin.json" ] || { echo "::error::ardia-plugin missing"; exit 1; }
  [ -f "$res/web/index.html" ] || { echo "::error::web/index.html missing"; exit 1; }
  "$smoke" "$res/bin/helmd" "$version"
}

case "$artifact" in
  *.AppImage)
    check_elf "$artifact"
    abs=$(readlink -f "$artifact")
    (cd "$work" && "$abs" --appimage-extract >/dev/null)
    root=$work/squashfs-root
    [ -x "$root/AppRun" ] || { echo "::error::AppRun missing"; exit 1; }
    grep -q "MimeType=x-scheme-handler/helm;" "$root/Helm.desktop" || { echo "::error::Helm.desktop missing helm:// handler"; exit 1; }
    check_elf "$root/usr/bin/helm"
    check_resources "$root/usr/bin/resources" appimage
    # Verify AppRun reports missing runtime libraries with Debian/Ubuntu, Fedora, and Arch install commands.
    mkdir -p "$work/fakebin"
    cat > "$work/fakebin/ldd" <<'LDD'
#!/bin/sh
printf '\tlibgtk4-layer-shell.so.0 => not found\n'
LDD
    chmod 0755 "$work/fakebin/ldd"
    dep_out=$(PATH="$work/fakebin:$PATH" DISPLAY="" WAYLAND_DISPLAY="" "$root/AppRun" 2>&1 || true)
    for needle in "libgtk4-layer-shell.so.0" "sudo apt install" "sudo dnf install" "sudo pacman -S"; do
      grep -Fq "$needle" <<< "$dep_out" || { echo "::error::AppRun missing-dependency message lacks '$needle': $dep_out"; exit 1; }
    done
    ;;
  *.deb)
    [ "$(dpkg-deb -f "$artifact" Package)" = "helm" ] || { echo "::error::.deb Package isn't helm"; exit 1; }
    [ "$(dpkg-deb -f "$artifact" Version)" = "$version" ] || { echo "::error::.deb Version isn't $version"; exit 1; }
    [ "$(dpkg-deb -f "$artifact" Architecture)" = "$deb_arch" ] || { echo "::error::.deb Architecture isn't $deb_arch"; exit 1; }
    deb_deps=$(dpkg-deb -f "$artifact" Depends)
    deb_recs=$(dpkg-deb -f "$artifact" Recommends)
    for dep in libgtk-4-1 libgtk4-layer-shell0 libdbus-1-3 libx11-6; do
      grep -Fq "$dep" <<< "$deb_deps" || { echo "::error::.deb Depends lacks $dep ($deb_deps)"; exit 1; }
    done
    for rec in pipewire ffmpeg wtype wl-clipboard grim; do
      grep -Fq "$rec" <<< "$deb_recs" || { echo "::error::.deb Recommends lacks $rec ($deb_recs)"; exit 1; }
    done
    dpkg-deb -x "$artifact" "$work/deb"
    root=$work/deb
    [ -L "$root/usr/bin/helm" ] || { echo "::error::/usr/bin/helm symlink missing"; exit 1; }
    grep -q "MimeType=x-scheme-handler/helm;" "$root/usr/share/applications/Helm.desktop" || { echo "::error::desktop entry missing helm:// handler"; exit 1; }
    check_elf "$root/usr/lib/helm/helm"
    check_resources "$root/usr/lib/helm/resources" deb
    ;;
  *)
    echo "verify-linux.sh: expected .AppImage or .deb, got $artifact" >&2
    exit 2
    ;;
esac

echo "verified: $artifact ($version, $arch)"
