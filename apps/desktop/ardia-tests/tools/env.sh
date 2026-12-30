# Sourced by the launchers in run/ and by the tools here: where things are, for this SLOT, and what has to be there.
tests=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd); repo=$(cd -- "$tests/../../.." && pwd)
export HELM_ARDIA_CACHE=${HELM_ARDIA_CACHE:-${XDG_CACHE_HOME:-$HOME/.cache}/helm-ardia}
cache=$HELM_ARDIA_CACHE; run=$cache/run; slot=${SLOT:-0}; a=d1${SLOT:+s$SLOT}
helmd=$run/helmd${SLOT:-}; own=$run/app${SLOT:-}; web=${HELM_WEB_DIR:-$cache/helm-web${SLOT:-}}
ardia=${HELM_ARDIA_BIN:-$cache/app/ardia/bin/ardia}; xvfb=${XVFB:-$(command -v Xvfb || true)}
PATH=$tests/tools:$PATH

# need NAME PATH HINT: ends with one sentence instead of a pile of failures, and never counts as passed.
need() { [[ -n $2 && -e $2 ]] || { echo "$1 is missing. $3" >&2; exit 2; }; }
# A real binary, never a version manager's shim: with an empty HOME a shim installs every tool again.
real_bun() { local bun=${BUN:-$(bun -e 'console.log(process.execPath)' 2>/dev/null || true)}; need bun "$bun" "Set BUN to its program." && echo "$bun"; }
electron_bin() { local found=${ELECTRON:-$(ls "$repo"/node_modules/.bun/electron@*/node_modules/electron/dist/electron 2>/dev/null | tail -1)}; need Electron "$found" "Run bun install in the repo, or set ELECTRON." && echo "$found"; }
# ready PROGRAM…: what every suite needs, and the programs this one needs besides.
ready() {
  need Ardia "$ardia" "Unpack its Linux release in $cache/app, or set HELM_ARDIA_BIN."
  need Xvfb "$xvfb" "Install it, or set XVFB."
  need "Helm's built interface" "$web/index.html" "Run apps/desktop/ardia-tests/tools/app-scratch build${SLOT:+ with SLOT=$SLOT}."
  for program in node python3 curl dbus-run-session "$@"; do need "$program" "$(command -v "$program" || true)" "Install it."; done
}
# The made-up web pages of e2e/pages.
pages() {
  local port=${1:-4391}
  curl -s -m1 -o /dev/null "http://127.0.0.1:$port/" || { (exec setsid python3 -I -m http.server "$port" --bind 127.0.0.1 --directory "$tests/e2e/pages") >/dev/null 2>&1 </dev/null & }
}
# A certificate for the stand-in web sites. Only a scratch Ardia that is told to accept any takes it.
certificate() {
  cert=$cache/slacktest; mkdir -p "$cert"
  [[ -s $cert/cert.pem ]] || openssl req -x509 -newkey rsa:2048 -nodes -keyout "$cert/key.pem" -out "$cert/cert.pem" -days 3650 -subj /CN=app.slack.com 2>/dev/null
}
# plugin_quiet NAME…: fails when the plugin wrote anything but "ready" to Ardia's log.
plugin_quiet() { for name in "$@"; do ! grep -hE 'ardia_shell.*\[helm\]' "$run/$name/app.log" | grep -vE '\] ready$' || return 1; done; }
