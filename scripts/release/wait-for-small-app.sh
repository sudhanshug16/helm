#!/usr/bin/env bash
# Whether this release gets the small Mac app. Prints `there=true` or `there=false`, with a warning that says why not.
#
# The other files are ready by now and must not wait long: not at all for a job that failed or that GitHub has no runner for,
# and at most WAIT_SECONDS for one that is under way. Needs `gh`, GITHUB_REPOSITORY and GITHUB_RUN_ID.
set -euo pipefail
deadline=$((SECONDS + ${WAIT_SECONDS:-240}))
missing() {
  echo "::warning::This release has no small Mac app: $1" >&2
  echo "there=false"
  exit 0
}
while :; do
  # "<status> <conclusion> <has a runner>"; an API error or a missing job reads as "unknown".
  job="$(gh api "repos/$GITHUB_REPOSITORY/actions/runs/$GITHUB_RUN_ID/jobs?per_page=100" --jq '
    [.jobs[] | select(.name == "Small Mac app (arm64)")][0]
    | "\(.status) \(.conclusion) \((.runner_name // "") != "" or (.steps // [] | length) > 0)"' 2> /dev/null || echo unknown)"
  case "$job" in
    "completed success "*) echo "there=true"; exit 0 ;;
    completed*) missing "its job failed. See \"Small Mac app (arm64)\" in this run." ;;
    queued*false | waiting*false | pending*false) missing "GitHub had no Apple silicon runner for it." ;;
  esac
  if [ "$SECONDS" -ge "$deadline" ]; then missing "its job took too long ($job)."; fi
  sleep "${POLL_SECONDS:-10}"
done
