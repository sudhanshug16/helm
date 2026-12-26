#!/usr/bin/env bash
set -euo pipefail

usage() {
  cat <<'EOF'
Usage: install.sh [options]

Install or update Helm on Apple Silicon macOS or Linux (x86_64 desktop + CLI; arm64 CLI & daemon).

  --version <tag>    Release to install (default: latest stable release)
  --cli-only         Install the helm / helmd CLI & daemon only (alias: --daemon-only)
  --daemon-only      Install the helm / helmd CLI & daemon only
  --desktop-only     Install the desktop app only
  --with-chrome-ext  Also install the unpacked Chrome extension
  --deb              Install the Linux desktop app with apt-get
  --bin-dir <dir>    Binary directory (default: ~/.local/bin)
  --app-dir <dir>    macOS application directory (default: /Applications)
  --repo <owner/name> GitHub repository (default: sudhanshug16/helm)
  -h, --help         Show this help
EOF
}

die() {
  printf 'Helm installer: %s\n' "$*" >&2
  exit 1
}

require() {
  command -v "$1" >/dev/null 2>&1 || die "Required command missing: $1"
}

valid_version() {
  [[ $1 =~ ^[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z][0-9A-Za-z.-]*)?$ ]]
}

absolute_dir() {
  case "$1" in
    /*) printf '%s\n' "$1" ;;
    '~') printf '%s\n' "$HOME" ;;
    \~/*) printf '%s/%s\n' "$HOME" "${1:2}" ;;
    *) printf '%s/%s\n' "$PWD" "$1" ;;
  esac
}

cleanup() {
  local status=$?
  if [[ -n $directory_stage ]]; then
    local previous="$directory_stage/previous"
    if [[ -e $previous || -L $previous ]] && [[ ! -e $directory_target && ! -L $directory_target ]]; then
      if ! mv -- "$previous" "$directory_target"; then
        printf 'Helm installer: previous installation is at %s\n' "$previous" >&2
        directory_stage=
        status=1
      fi
    fi
    [[ -z $directory_stage ]] || rm -rf -- "$directory_stage" || status=1
  fi
  [[ -z $binary_stage ]] || rm -rf -- "$binary_stage" || status=1
  [[ -z $marker_stage ]] || rm -f -- "$marker_stage" || status=1
  if [[ -n $mounted_at ]] && ! hdiutil detach -quiet "$mounted_at" && ! hdiutil detach -quiet -force "$mounted_at"; then
    printf 'Helm installer: could not detach the disk image at %s\n' "$mounted_at" >&2
    return 1
  fi
  [[ -z $work_dir ]] || rm -rf -- "$work_dir" || status=1
  return "$status"
}

curl_get() {
  curl -q -fsSL --connect-timeout 15 --retry 2 --proto '=https' --proto-redir '=https' "$@"
}

release_value() {
  local asset=${1-}
  if command -v jq >/dev/null 2>&1; then
    jq -er --arg asset "$asset" '
      if $asset == "" then .tag_name else .assets[] | select(.name == $asset) | .id end
    ' "$work_dir/release.json"
  elif command -v perl >/dev/null 2>&1 && perl -MJSON::PP -e 1 2>/dev/null; then
    # JSON::PP ships with the system Perl on macOS.
    perl -MJSON::PP -e '
      my $asset = shift;
      my $release = decode_json(do { local $/; <> });
      if ($asset eq "") { print $release->{tag_name} // ""; }
      else { print $_->{id} for grep { $_->{name} eq $asset } @{$release->{assets}}; }
    ' "$asset" "$work_dir/release.json"
  else
    require python3
    python3 -c '
import json, sys
release = json.load(sys.stdin)
name = sys.argv[1]
if name:
    for asset in release["assets"]:
        if asset["name"] == name:
            print(asset["id"])
else:
    print(release["tag_name"])
' "$asset" < "$work_dir/release.json"
  fi
}

release_error() {
  if [[ $transport == public ]]; then
    die "$1 Check the repository and release tag. For a private repo, run 'gh auth login' or set GH_TOKEN or GITHUB_TOKEN with Contents read access."
  fi
  die "$1 Check the release tag and that your GitHub credentials have Contents read access to $repo."
}

resolve_release() {
  if command -v gh >/dev/null 2>&1 && { [[ -n $token ]] || gh auth status --hostname github.com >/dev/null 2>&1; }; then
    transport=gh
    if [[ -z $version ]]; then
      tag=$(gh api --hostname github.com "repos/$repo/releases/latest" --jq '.tag_name') ||
        release_error "Could not find the latest release of $repo."
    fi
  else
    if [[ -n $token ]]; then
      transport=token
      local endpoint=latest
      [[ -z $version ]] || endpoint="tags/$tag"
      curl_get --header @- --header 'Accept: application/vnd.github+json' --output "$work_dir/release.json" \
        "$release_api/$endpoint" <<< "Authorization: Bearer $token" ||
        release_error "Could not access release $endpoint of $repo."
    elif [[ -z $version ]]; then
      curl_get --header 'Accept: application/vnd.github+json' --output "$work_dir/release.json" \
        "$release_api/latest" || release_error "Could not find the latest release of $repo."
    fi
    if [[ -z $version ]]; then
      tag=$(release_value) || die "Could not read the latest release tag."
    fi
  fi
  version=${tag#v}
  if [[ $tag != "v$version" ]] || ! valid_version "$version"; then
    die "Invalid release tag: $tag"
  fi
}

download_assets() {
  printf 'Downloading Helm %s from %s...\n' "$tag" "$repo"
  local asset id
  if [[ $transport == gh ]]; then
    local patterns=()
    for asset in "$@"; do
      patterns+=(--pattern "$asset")
    done
    gh release download "$tag" --repo "github.com/$repo" --dir "$work_dir" "${patterns[@]}" ||
      release_error "Could not download release $tag of $repo."
  else
    for asset in "$@"; do
      if [[ $transport == token ]]; then
        id=$(release_value "$asset") && [[ $id =~ ^[0-9]+$ ]] || die "Release $tag is missing asset $asset."
        curl_get --header @- --header 'Accept: application/octet-stream' --output "$work_dir/$asset" \
          "$release_api/assets/$id" <<< "Authorization: Bearer $token" ||
          release_error "Could not download $asset."
      else
        curl_get --output "$work_dir/$asset" "https://github.com/$repo/releases/download/$tag/$asset" ||
          release_error "Could not download $asset from $repo."
      fi
    done
  fi
}

verify_asset() {
  local asset=$1 expected actual
  [[ -f "$work_dir/$asset" ]] || die "Release $tag is missing asset $asset."
  expected=$(awk -v name="$asset" '
    NF == 2 && ($2 == name || $2 == "*" name) { print tolower($1); matches++ }
    END { if (matches != 1) exit 1 }
  ' "$work_dir/SHA256SUMS.txt") && [[ $expected =~ ^[0-9a-f]{64}$ ]] ||
    die "Expected one valid SHA-256 checksum for $asset in SHA256SUMS.txt."
  actual=$("${hash_command[@]}" < "$work_dir/$asset") || die "Could not hash $asset."
  [[ ${actual%% *} == "$expected" ]] || die "SHA-256 checksum mismatch for $asset."
}

install_binary() {
  local source=$1 name=$2 target="$bin_dir/$2"
  if [[ -z $binary_stage ]]; then
    mkdir -p -- "$bin_dir" || die "Cannot create $bin_dir. Choose a writable --bin-dir."
    binary_stage=$(mktemp -d "$bin_dir/.helm-install.XXXXXXXX") || die "Cannot write to $bin_dir."
  fi
  [[ ! -d $target ]] || die "Cannot install $target because it is a directory."
  install -m 0755 -- "$source" "$binary_stage/$name"
  if [[ $os == Darwin ]]; then
    xattr -cr "$binary_stage/$name" 2>/dev/null || true
  fi
  mv -f -- "$binary_stage/$name" "$target"
  printf 'Installed %s\n' "$target"
}

install_symlink() {
  local link_target=$1 name=$2 target="$bin_dir/$2"
  if [[ -z $binary_stage ]]; then
    mkdir -p -- "$bin_dir" || die "Cannot create $bin_dir. Choose a writable --bin-dir."
    binary_stage=$(mktemp -d "$bin_dir/.helm-install.XXXXXXXX") || die "Cannot write to $bin_dir."
  fi
  [[ ! -d $target ]] || die "Cannot install $target because it is a directory."
  if [[ -e $target || -L $target ]]; then
    local existing_target=''
    if [[ -L $target ]]; then
      existing_target=$(readlink -- "$target" 2>/dev/null || true)
    fi
    if [[ -z $existing_target || ( $existing_target != "$link_target" && $existing_target != */"$link_target" ) ]]; then
      printf 'Helm installer: skipping %s (already exists and is not managed by Helm, e.g. Kubernetes helm). Use %s or pass a different --bin-dir.\n' "$target" "$bin_dir/$link_target" >&2
      return 0
    fi
  fi
  ln -sfn -- "$link_target" "$binary_stage/$name"
  mv -f -- "$binary_stage/$name" "$target"
  printf 'Installed %s -> %s\n' "$target" "$link_target"
}

stage_directory() {
  local target=$1 parent=${1%/*} stage
  parent=${parent:-/}
  stage="$parent/.${target##*/}.helm-install"
  mkdir -p -- "$parent" || die "Cannot create $parent."
  mkdir -m 700 -- "$stage" || die "Cannot stage $target. Check permissions and whether another installer is using $stage."
  directory_target=$target
  directory_stage=$stage
}

publish_directory() {
  if [[ -e $directory_target || -L $directory_target ]]; then
    mv -- "$directory_target" "$directory_stage/previous"
  fi
  mv -- "$directory_stage/new" "$directory_target"
  rm -rf -- "$directory_stage"
  directory_stage=
  printf 'Installed %s\n' "$directory_target"
}

install_desktop() {
  local asset=$1
  case "$asset" in
    *.dmg)
      local mount_point="$work_dir/mount"
      mkdir -- "$mount_point"
      hdiutil attach -nobrowse -quiet -mountpoint "$mount_point" "$work_dir/$asset"
      mounted_at=$mount_point
      [[ -d "$mount_point/Helm.app" ]] || die "Helm.app is missing from $asset."
      stage_directory "${app_dir%/}/Helm.app"
      ditto "$mount_point/Helm.app" "$directory_stage/new"
      xattr -cr "$directory_stage/new" || die "Could not clear extended attributes on Helm.app."
      publish_directory
      ;;
    *.deb)
      "${apt_command[@]}" install -y "$work_dir/$asset" </dev/null
      ;;
    *.AppImage)
      install_binary "$work_dir/$asset" Helm.AppImage
      if [[ $bin_dir == "$HOME/.local/bin" ]]; then
        mkdir -p -- "$HOME/.helm"
        marker_stage=$(mktemp "$HOME/.helm/.desktop-version.XXXXXXXX")
        printf '%s\n' "$version" > "$marker_stage"
        mv -f -- "$marker_stage" "$HOME/.helm/desktop-version"
        marker_stage=''
      fi
      ;;
  esac
}

main() {
  local version='' tag='' repo=sudhanshug16/helm app_dir='' bin_dir='' mode=both with_chrome=false deb=false
  while (( $# )); do
    case "$1" in
      --version|--bin-dir|--app-dir|--repo)
        [[ -n ${2-} && $2 != --* ]] || die "Missing value for $1. See --help."
        case "$1" in
          --version) version=${2#v}; valid_version "$version" || die "Invalid version: $2" ;;
          --bin-dir) bin_dir=$2 ;;
          --app-dir) app_dir=$2 ;;
          --repo) repo=$2 ;;
        esac
        shift 2
        ;;
      --cli-only|--daemon-only)
        [[ $mode == both || $mode == daemon-only ]] || die "--cli-only/--daemon-only and --desktop-only are mutually exclusive."
        mode=daemon-only
        shift
        ;;
      --desktop-only)
        [[ $mode == both || $mode == desktop-only ]] || die "--cli-only/--daemon-only and --desktop-only are mutually exclusive."
        mode=desktop-only
        shift
        ;;
      --with-chrome-ext) with_chrome=true; shift ;;
      --deb) deb=true; shift ;;
      -h|--help) usage; return ;;
      *) die "Unknown option: $1. See --help." ;;
    esac
  done

  [[ $repo =~ ^[A-Za-z0-9-]+/[A-Za-z0-9_.-]+$ && ${repo#*/} != . && ${repo#*/} != .. ]] || die "Expected --repo <owner/name>."
  bin_dir=$(absolute_dir "${bin_dir:-$HOME/.local/bin}")
  app_dir=$(absolute_dir "${app_dir:-/Applications}")
  local os arch platform desktop_suffix
  local -a hash_command apt_command
  os=$(uname -s)
  arch=$(uname -m)
  case "$os/$arch" in
    Darwin/arm64) platform=darwin-arm64; desktop_suffix=aarch64.dmg; hash_command=(shasum -a 256) ;;
    Linux/x86_64) platform=linux-x64; desktop_suffix=amd64.AppImage; hash_command=(sha256sum) ;;
    Linux/aarch64|Linux/arm64)
      platform=linux-arm64; desktop_suffix=''; hash_command=(sha256sum)
      if [[ $mode != daemon-only ]]; then
        die "Linux arm64 releases currently ship the helm / helmd CLI & daemon only. Re-run with --cli-only (or --daemon-only)."
      fi
      ;;
    *) die "Unsupported platform: $os/$arch. Use Apple Silicon macOS or Linux (x86_64, or arm64 with --cli-only)." ;;
  esac
  require "${hash_command[0]}"
  if [[ $mode != desktop-only ]]; then
    require tar
    require ln
    require readlink
  fi
  if [[ $os == Darwin ]]; then
    require xattr
    if [[ $mode != daemon-only ]]; then
      require hdiutil
      require ditto
    fi
  fi
  if [[ $deb == true ]]; then
    [[ $os == Linux && $mode != daemon-only ]] || die "--deb requires a Linux desktop install."
    require apt-get
    apt_command=(apt-get)
    if (( EUID != 0 )); then
      require sudo
      apt_command=(sudo -- apt-get)
    fi
    desktop_suffix=amd64.deb
  fi
  [[ $with_chrome == false ]] || require unzip

  # EXIT also runs after a signal, and keeps the disk image mounted only during installation.
  work_dir='' binary_stage='' directory_stage='' directory_target='' mounted_at='' marker_stage=''
  trap cleanup EXIT
  trap 'exit 130' INT
  trap 'exit 143' TERM
  work_dir=$(mktemp -d "$(absolute_dir "${TMPDIR:-/tmp}")/helm-install.XXXXXXXX")
  local transport=public token=${GH_TOKEN:-${GITHUB_TOKEN:-}}
  local release_api="https://api.github.com/repos/$repo/releases"
  [[ -z $version ]] || tag="v$version"
  resolve_release

  local daemon_asset='' desktop_asset='' chrome_asset='' asset
  local assets=(SHA256SUMS.txt)
  if [[ $mode != desktop-only ]]; then
    daemon_asset="helmd-$version-$platform.tar.gz"
    assets+=("$daemon_asset")
  fi
  if [[ $mode != daemon-only ]]; then
    desktop_asset="Helm_${version}_$desktop_suffix"
    assets+=("$desktop_asset")
  fi
  if [[ $with_chrome == true ]]; then
    chrome_asset="helm-chrome-extension-$version.zip"
    assets+=("$chrome_asset")
  fi
  download_assets "${assets[@]}"
  [[ -f "$work_dir/SHA256SUMS.txt" ]] || die "Release $tag is missing SHA256SUMS.txt."
  for asset in "${assets[@]:1}"; do
    verify_asset "$asset"
  done

  if [[ -n $daemon_asset ]]; then
    tar -xOzf "$work_dir/$daemon_asset" helmd > "$work_dir/helmd" || die "Cannot extract helmd from $daemon_asset."
    [[ -s "$work_dir/helmd" ]] || die "The helmd executable in $daemon_asset is empty."
    install_binary "$work_dir/helmd" helmd
    install_symlink helmd helm
  fi
  [[ -z $desktop_asset ]] || install_desktop "$desktop_asset"
  if [[ -n $chrome_asset ]]; then
    local chrome_dir="$HOME/.local/share/helm/chrome-extension"
    stage_directory "$chrome_dir"
    mkdir -- "$directory_stage/new"
    unzip -q "$work_dir/$chrome_asset" -d "$directory_stage/new"
    [[ -f "$directory_stage/new/manifest.json" ]] || die "Chrome extension manifest.json is missing."
    publish_directory
    printf 'In chrome://extensions, enable Developer mode and choose Load unpacked. Select %s\n' "$chrome_dir"
  fi

  if [[ -n $binary_stage ]]; then
    case ":${PATH:-}:" in
      *":${bin_dir%/}:"*|*":${bin_dir%/}/:"*) ;;
      *) printf "Add the binary directory to PATH with: export PATH=%q:\"\$PATH\"\n" "$bin_dir" ;;
    esac
  fi
  [[ -z $daemon_asset ]] || printf 'Start the daemon with: helm d (or helmd); connect to Hub with: helm hub login\n'
  case "$desktop_asset" in
    *.dmg) printf 'Open the desktop app with: open -a Helm\n' ;;
    *.AppImage) printf 'Open the desktop app with: %q\n' "$bin_dir/Helm.AppImage" ;;
    *.deb) printf 'Open Helm from your application menu.\n' ;;
  esac
}

main "$@"
