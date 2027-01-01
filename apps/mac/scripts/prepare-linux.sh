#!/bin/bash
# Compiles Linux helmd and the web pages it serves into apps/desktop/resources for build-linux.sh.
#
#   scripts/prepare-linux.sh [--arch amd64|arm64]
#
# HELM_BUILD_VERSION is baked into helmd.
set -euo pipefail
arch=$(uname -m)
while [ $# -gt 0 ]; do
  case $1 in
    --arch) arch=$2; shift ;;
    *) echo "prepare-linux.sh: unknown option $1" >&2; exit 2 ;;
  esac
  shift
done
case "$arch" in
  amd64|x86_64|x64)   bun_target=bun-linux-x64 ;;
  arm64|aarch64)      bun_target=bun-linux-arm64 ;;
  *) echo "prepare-linux.sh: unsupported arch $arch" >&2; exit 2 ;;
esac
cd "$(dirname "$0")/../../.."
mkdir -p "$PWD/apps/desktop/resources/bin"
bun run --cwd packages/daemon build:binary --target="$bun_target" --outfile="$PWD/apps/desktop/resources/bin/helmd" &
helmd=$!
(cd apps/desktop && bun x vite build && bun scripts/prepare-web.ts)
wait "$helmd"
