#!/bin/bash
# What build.sh puts into the app: helmd for Apple silicon, and the pages it serves. Both go to apps/desktop/resources.
# HELM_BUILD_VERSION is what helmd says of itself.
set -euo pipefail
cd "$(dirname "$0")/../../.."
bun run --cwd packages/daemon build:binary --target=bun-darwin-arm64 --outfile="$PWD/apps/desktop/resources/bin/helmd" &
helmd=$!
(cd apps/desktop && bun x vite build && bun scripts/prepare-web.ts)
wait "$helmd"
