#!/bin/bash
# Builds Helm's Linux app binary, AppImage, and .deb in apps/mac/build/linux.
#
#   scripts/build-linux.sh [--release] [--version X.Y.Z] [--arch amd64|arm64] [--resources DIR | --bare] [--appimage] [--deb]
#
# Without --release it builds a test copy (dev.helm.linux.test) with its own port and folders.
# Release artifact names match release-client.ts and release.yml:
#   Helm_<version>_amd64.AppImage · Helm_<version>_amd64.deb
#   Helm_<version>_aarch64.AppImage · Helm_<version>_arm64.deb
set -euo pipefail

here=$(cd "$(dirname "$0")/.." && pwd)
desktop=$here/../desktop
resources=$desktop/resources
release=0 bare=0 version=0.0.0 make_appimage=0 make_deb=0
host_arch=$(uname -m)
case "$host_arch" in
  x86_64)        arch=amd64 ;;
  aarch64|arm64) arch=arm64 ;;
  *) echo "build-linux.sh: unsupported host arch $host_arch" >&2; exit 1 ;;
esac

while [ $# -gt 0 ]; do
  case $1 in
    --release) release=1 ;;
    --bare) bare=1 ;;
    --version) version=$2; shift ;;
    --arch) arch=$2; shift ;;
    --resources) resources=$2; shift ;;
    --appimage) make_appimage=1 ;;
    --deb) make_deb=1 ;;
    *) echo "build-linux.sh: unknown option $1" >&2; exit 2 ;;
  esac
  shift
done

case "$arch" in
  amd64|x86_64|x64)
    deb_arch=amd64
    appimage_arch=amd64
    rt_arch=x86_64
    rt_sha=2fca8b443c92510f1483a883f60061ad09b46b978b2631c807cd873a47ec260d
    ;;
  arm64|aarch64)
    deb_arch=arm64
    appimage_arch=aarch64
    rt_arch=aarch64
    rt_sha=00cbdfcf917cc6c0ff6d3347d59e0ca1f7f45a6df1a428a0d6d8a78664d87444
    ;;
  *) echo "build-linux.sh: unsupported arch $arch" >&2; exit 2 ;;
esac

if [ $bare = 0 ] && { [ ! -x "$resources/bin/helmd" ] || [ ! -f "$resources/web/index.html" ]; }; then
  echo "build-linux.sh: no bin/helmd or web/index.html in $resources. Run prepare-linux.sh first, or pass --bare." >&2
  exit 1
fi

export PATH="$HOME/.blood/bin:$PATH"
out=$here/build/linux
stage=$out/stage
rm -rf "$stage"
mkdir -p "$stage"

(cd "$here" && BLOOD_CPU="${BLOOD_CPU:-generic}" blood build --release --opt=z --lto=thin -o "$stage/helm")
strip -s "$stage/helm"
chmod 0755 "$stage/helm"

# Bundle gtk4-layer-shell beside the binary ($ORIGIN/lib) so it loads before system GTK4 on every distro
# (including Ubuntu 24.04 LTS, which does not package libgtk4-layer-shell0).
find_layer_shell() {
  for cand in \
    "${HELM_GTK4_LAYER_SHELL_LIB:-}" \
    /usr/local/lib/libgtk4-layer-shell.so.0 \
    /usr/lib/x86_64-linux-gnu/libgtk4-layer-shell.so.0 \
    /usr/lib/aarch64-linux-gnu/libgtk4-layer-shell.so.0 \
    /usr/lib64/libgtk4-layer-shell.so.0 \
    /usr/lib/libgtk4-layer-shell.so.0; do
    if [ -n "$cand" ] && [ -f "$cand" ]; then
      printf '%s\n' "$cand"
      return 0
    fi
  done
  return 1
}

find_layer_shell_license() {
  for cand in \
    "${HELM_GTK4_LAYER_SHELL_LICENSE:-}" \
    /usr/local/share/licenses/gtk4-layer-shell/LICENSE \
    /usr/share/licenses/gtk4-layer-shell/LICENSE \
    /usr/share/doc/libgtk4-layer-shell0/copyright; do
    if [ -n "$cand" ] && [ -f "$cand" ]; then
      printf '%s\n' "$cand"
      return 0
    fi
  done
  return 1
}

layer_shell_so=$(find_layer_shell) || { echo "build-linux.sh: libgtk4-layer-shell.so.0 not found. Run scripts/build-gtk4-layer-shell.sh first." >&2; exit 1; }
layer_shell_license=$(find_layer_shell_license) || { echo "build-linux.sh: gtk4-layer-shell LICENSE not found. Run scripts/build-gtk4-layer-shell.sh first." >&2; exit 1; }

command -v patchelf >/dev/null 2>&1 || { echo "build-linux.sh: patchelf is required to set \$ORIGIN/lib rpath." >&2; exit 1; }
patchelf --set-rpath '$ORIGIN/lib' "$stage/helm"

mkdir -p "$stage/lib" "$out/lib"
cp -L "$layer_shell_so" "$stage/lib/libgtk4-layer-shell.so.0"
strip --strip-unneeded "$stage/lib/libgtk4-layer-shell.so.0"
chmod 0644 "$stage/lib/libgtk4-layer-shell.so.0"
cp "$layer_shell_license" "$stage/lib/LICENSE.gtk4-layer-shell"
chmod 0644 "$stage/lib/LICENSE.gtk4-layer-shell"

cp "$stage/helm" "$out/helm"
cp "$stage/lib/libgtk4-layer-shell.so.0" "$out/lib/libgtk4-layer-shell.so.0"
cp "$stage/lib/LICENSE.gtk4-layer-shell" "$out/lib/LICENSE.gtk4-layer-shell"

bundle_id=$([ $release = 1 ] && echo dev.helm.desktop || echo dev.helm.linux.test)

populate_resources() {
  local dst=$1 kind=$2
  mkdir -p "$dst"
  printf '%s\n' "$version" > "$dst/VERSION"
  printf '%s\n' "$bundle_id" > "$dst/BUNDLE_ID"
  printf '%s\n' "$kind" > "$dst/INSTALL_KIND"
  if [ -n "${HELM_SENTRY_DSN:-}" ]; then printf '%s\n' "$HELM_SENTRY_DSN" > "$dst/SENTRY_DSN"; fi
  if [ -n "${HELM_BACKEND_SENTRY_DSN:-}" ]; then printf '%s\n' "$HELM_BACKEND_SENTRY_DSN" > "$dst/BACKEND_SENTRY_DSN"; fi
  mkdir -p "$dst/ardia-plugin"
  cp -R "$desktop/ardia-plugin/plugin.json" "$desktop/ardia-plugin/NOTICE" "$desktop/ardia-plugin/src" "$dst/ardia-plugin/"
  if [ $bare = 0 ]; then
    mkdir -p "$dst/bin"
    cp "$resources/bin/helmd" "$dst/bin/helmd"
    chmod 0755 "$dst/bin/helmd"
    cp -R "$resources/web" "$dst/web"
    find "$dst/web" -name '*.map' -type f -delete
  fi
}

write_desktop() {
  local dst=$1 exec_line=$2
  cat > "$dst" <<EOF
[Desktop Entry]
Type=Application
Name=Helm
Comment=Helm Desktop
Exec=$exec_line
Icon=helm
Terminal=false
Categories=Network;WebBrowser;Utility;
MimeType=x-scheme-handler/helm;
StartupWMClass=Helm
EOF
}

if [ $make_appimage = 1 ]; then
  appdir=$stage/Helm.AppDir
  mkdir -p "$appdir/usr/bin/lib"
  cp "$stage/helm" "$appdir/usr/bin/helm"
  cp "$stage/lib/libgtk4-layer-shell.so.0" "$appdir/usr/bin/lib/libgtk4-layer-shell.so.0"
  cp "$stage/lib/LICENSE.gtk4-layer-shell" "$appdir/usr/bin/lib/LICENSE.gtk4-layer-shell"
  populate_resources "$appdir/usr/bin/resources" appimage
  cp "$desktop/assets/icons/icon.png" "$appdir/helm.png"
  cp "$desktop/assets/icons/icon.png" "$appdir/.DirIcon"
  write_desktop "$appdir/Helm.desktop" 'helm %u'
  cat > "$appdir/AppRun" <<'EOF'
#!/bin/sh
HERE="$(dirname "$(readlink -f "$0")")"
BIN="$HERE/usr/bin/helm"
if command -v ldd >/dev/null 2>&1; then
  missing="$(ldd "$BIN" 2>/dev/null | awk '/=> not found/ { print "  - " $1 }')"
  if [ -n "$missing" ]; then
    msg="Helm cannot start because required Linux libraries are missing:
$missing

Install the required packages for your distribution:
  Debian / Ubuntu:
    sudo apt install libgtk-4-1 libwayland-client0 libdbus-1-3 libcurl4 libx11-6 pipewire-bin ffmpeg wtype wl-clipboard grim
  Fedora:
    sudo dnf install gtk4 libwayland-client dbus-libs libcurl libX11 pipewire-utils ffmpeg wtype wl-clipboard grim
  Arch Linux:
    sudo pacman -S gtk4 wayland dbus curl libx11 pipewire ffmpeg wtype wl-clipboard grim"
    printf '%s\n' "$msg" >&2
    if [ -n "${DISPLAY:-}${WAYLAND_DISPLAY:-}" ]; then
      if command -v zenity >/dev/null 2>&1; then
        zenity --error --title="Helm" --text="$msg" 2>/dev/null || true
      elif command -v kdialog >/dev/null 2>&1; then
        kdialog --error "$msg" --title "Helm" 2>/dev/null || true
      elif command -v notify-send >/dev/null 2>&1; then
        notify-send -u critical "Helm cannot start" "$msg" 2>/dev/null || true
      fi
    fi
    exit 127
  fi
fi
exec "$BIN" "$@"
EOF
  chmod 0755 "$appdir/AppRun"

  runtime=${HELM_APPIMAGE_RUNTIME:-$out/runtime-$rt_arch}
  check_rt() { [ -f "$runtime" ] && printf '%s  %s\n' "$rt_sha" "$runtime" | sha256sum -c - >/dev/null 2>&1; }
  if ! check_rt; then
    rm -f "$runtime"
    curl -fsSL --proto '=https' --retry 3 --connect-timeout 20 --max-time 300 \
      "https://github.com/AppImage/type2-runtime/releases/download/20251108/runtime-$rt_arch" -o "$runtime"
    check_rt || { rm -f "$runtime"; echo "build-linux.sh: AppImage runtime checksum mismatch." >&2; exit 1; }
  fi

  sqfs=$stage/helm.squashfs
  mksquashfs "$appdir" "$sqfs" -root-owned -noappend -comp gzip -quiet
  image=$out/Helm_${version}_${appimage_arch}.AppImage
  cat "$runtime" "$sqfs" > "$image"
  chmod 0755 "$image"
  echo "$image"
fi

if [ $make_deb = 1 ]; then
  pkg=$stage/deb
  mkdir -p "$pkg/DEBIAN" "$pkg/usr/lib/helm/lib" "$pkg/usr/bin" "$pkg/usr/share/applications" "$pkg/usr/share/icons/hicolor/256x256/apps" "$pkg/usr/share/doc/helm"
  cp "$stage/helm" "$pkg/usr/lib/helm/helm"
  cp "$stage/lib/libgtk4-layer-shell.so.0" "$pkg/usr/lib/helm/lib/libgtk4-layer-shell.so.0"
  cp "$stage/lib/LICENSE.gtk4-layer-shell" "$pkg/usr/lib/helm/lib/LICENSE.gtk4-layer-shell"
  populate_resources "$pkg/usr/lib/helm/resources" deb
  ln -s ../lib/helm/helm "$pkg/usr/bin/helm"
  cp "$desktop/assets/icons/icon.png" "$pkg/usr/share/icons/hicolor/256x256/apps/helm.png"
  write_desktop "$pkg/usr/share/applications/Helm.desktop" '/usr/bin/helm %u'
  {
    printf 'Helm Desktop\n\nThis package bundles gtk4-layer-shell (libgtk4-layer-shell.so.0):\n\n'
    cat "$stage/lib/LICENSE.gtk4-layer-shell"
  } > "$pkg/usr/share/doc/helm/copyright"
  installed_kb=$(du -sk "$pkg/usr" | awk '{print $1}')
  # Debian version must start with a digit.
  deb_ver=$version
  cat > "$pkg/DEBIAN/control" <<EOF
Package: helm
Version: $deb_ver
Section: utils
Priority: optional
Architecture: $deb_arch
Installed-Size: $installed_kb
Depends: libgtk-4-1, libwayland-client0, libdbus-1-3, libcurl4 | libcurl4t64, libx11-6, libc6
Recommends: pipewire-bin | pipewire, pipewire-audio | pulseaudio-utils, gstreamer1.0-tools, gstreamer1.0-pipewire, gstreamer1.0-plugins-good, gstreamer1.0-plugins-ugly | gstreamer1.0-plugins-bad, ffmpeg, wtype, wl-clipboard, grim, xdg-desktop-portal
Maintainer: Helm <hello@helm.dev>
Description: Helm Desktop
 Local companion for Helm pods and Ardia.
EOF
  find "$pkg" -type d -exec chmod 0755 {} +
  chmod 0644 "$pkg/DEBIAN/control" "$pkg/usr/share/applications/Helm.desktop" "$pkg/usr/share/icons/hicolor/256x256/apps/helm.png" \
    "$pkg/usr/lib/helm/lib/libgtk4-layer-shell.so.0" "$pkg/usr/lib/helm/lib/LICENSE.gtk4-layer-shell" "$pkg/usr/share/doc/helm/copyright"
  deb=$out/Helm_${version}_${deb_arch}.deb
  dpkg-deb --root-owner-group -Zgzip --build "$pkg" "$deb" >/dev/null
  echo "$deb"
fi

rm -rf "$stage"
echo "$out/helm"
