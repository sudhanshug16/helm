#!/usr/bin/env bash
# Runs a compiled helmd and fails unless it works: version, MCP bridge, bytecode in use, start to /health.
#
#   scripts/release/smoke-helmd.sh <helmd binary> <expected version>
#
# Needs only bash and curl, so CI and the macOS and Windows release jobs share it. helmd gets a temporary
# home and data directory, a free port picked by the OS, and no integrations.
set -euo pipefail

bin="$1"
version="$2"
pid=""
tmp="$(mktemp -d)"
cleanup() {
  if [ -n "$pid" ]; then
    kill "$pid" 2>/dev/null || true
    wait "$pid" 2>/dev/null || true
  fi
  rm -rf "$tmp" || true
}
trap cleanup EXIT
fail() {
  echo "::error::$1"
  exit 1
}

home="$tmp"
if command -v cygpath > /dev/null; then home="$(cygpath -m "$tmp")"; fi
export HOME="$home" USERPROFILE="$home" HELM_DATA_DIR="$home/data" HELM_HOST=127.0.0.1 HELM_PORT=0
export HELM_TAILSCALE=0 HELM_PLAYWRIGHT=0 HELM_SEED_MAIN_AGENT=0 HELM_SLACK_SOCKET_MODE=0 HELM_UPDATE_CHECK_MS=0 HELM_TELEMETRY=0
unset HELM_MCP_URL HELM_DB_PATH HELM_PEERS

reported="$("$bin" --version | tr -d '\r')"
[ "$reported" = "$version" ] || fail "helmd --version printed '$reported', expected '$version'"

code=0
"$bin" mcp-stdio-proxy < /dev/null || code=$?
[ "$code" -eq 2 ] || fail "mcp-stdio-proxy exited $code, expected 2"

# JavaScriptCore silently falls back to parsing the source when it rejects the embedded bytecode.
cache="$(BUN_JSC_verboseDiskCache=1 "$bin" --version 2>&1)"
grep -q 'Cache hit for sourceCode' <<< "$cache" || fail "helmd did not use its embedded bytecode: $cache"

# Create the log first: the loop below can read it before the background job has opened it.
: > "$tmp/helmd.log"
"$bin" > "$tmp/helmd.log" 2>&1 &
pid=$!
for _ in $(seq 150); do
  url="$(sed -nE 's/.* listening on (http:[^ ]+).*/\1/p' "$tmp/helmd.log" | head -n 1)"
  health="$([ -z "$url" ] || curl -fsS --max-time 2 "$url/health" 2>/dev/null || true)"
  if [[ "$health" == *'"service":"helmd"'* ]]; then
    echo "helmd $version: version, MCP bridge, bytecode and /health OK"
    exit 0
  fi
  kill -0 "$pid" 2>/dev/null || break
  sleep 0.2
done
cat "$tmp/helmd.log"
fail "helmd did not become healthy"
