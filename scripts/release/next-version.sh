#!/usr/bin/env bash
# Computes the next automatic release for a commit that passed CI on master.
#
#   scripts/release/next-version.sh <sha>
#
# Runs inside a git checkout with full history and tags. Prints `key=value` lines
# (should_release, version, tag, reason) suitable for appending to $GITHUB_OUTPUT.
#
# Rules:
#   - <sha> already has a v* tag, or is already contained in the latest release → no release.
#   - no vX.Y.Z tag yet                                  → 0.1.0
#   - any commit since the latest tag is breaking         → minor bump while 0.x (0.1.4 → 0.2.0),
#     (`type!:` / `type(scope)!:` subject, or a            major bump from 1.0.0 on (1.2.3 → 2.0.0)
#     `BREAKING CHANGE:` / `BREAKING-CHANGE:` footer)
#   - otherwise                                          → patch bump (0.1.0 → 0.1.1)
# Larger jumps (e.g. v1.0.0) are cut manually by pushing a tag, which the next run builds on.
set -euo pipefail

sha="${1:?usage: next-version.sh <sha>}"
sha="$(git rev-parse --verify "${sha}^{commit}")"

emit_skip() {
  echo "should_release=false"
  echo "reason=$1"
  exit 0
}

existing="$(git tag --points-at "$sha" --list 'v*' | head -n1)"
[ -n "$existing" ] && emit_skip "commit ${sha:0:12} is already released as $existing"

# Latest stable release tag (prerelease tags such as v0.3.0-beta.1 are ignored).
latest="$(git tag --list 'v[0-9]*.[0-9]*.[0-9]*' --sort=-v:refname | grep -E '^v[0-9]+\.[0-9]+\.[0-9]+$' | head -n1 || true)"

if [ -z "$latest" ]; then
  version="0.1.0"
  reason="first release"
else
  if git merge-base --is-ancestor "$sha" "$latest"; then
    emit_skip "commit ${sha:0:12} is already included in $latest"
  fi
  IFS=. read -r major minor patch <<< "${latest#v}"

  breaking=false
  # %x1e separates commits so multi-line bodies stay attached to their subject.
  while IFS= read -r -d $'\x1e' message; do
    message="${message#$'\n'}"
    subject="${message%%$'\n'*}"
    if [[ "$subject" =~ ^[A-Za-z]+(\([^\)]*\))?!: ]] || grep -qE '^BREAKING[ -]CHANGE:?' <<< "$message"; then
      breaking=true
      break
    fi
  done < <(git log --format='%B%x1e' "$latest..$sha")

  if [ "$breaking" = true ]; then
    if [ "$major" -eq 0 ]; then
      version="0.$((minor + 1)).0"
    else
      version="$((major + 1)).0.0"
    fi
    reason="breaking change since $latest"
  else
    version="$major.$minor.$((patch + 1))"
    reason="patch release since $latest"
  fi
fi

if git rev-parse -q --verify "refs/tags/v$version" > /dev/null; then
  echo "::error::computed tag v$version already exists on another commit; push a higher tag manually" >&2
  exit 1
fi

echo "should_release=true"
echo "version=$version"
echo "tag=v$version"
echo "reason=$reason"
