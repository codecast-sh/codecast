#!/bin/bash
# The desktop deploy target's send (.codecast/deploy.toml): cut a macOS desktop
# release in CI (.github/workflows/cut-desktop-release.yml), so any machine can
# send it, not only the one holding the Developer ID identity. It builds the commit
# it is given ($1, the deploy's sha: the one CI passed), else main's head, which
# must carry this deploy's commit. A given commit from before main's last version
# bump would number the release as the one already published, so then it builds
# main's head too. If the published release already
# carries it, the deploy is recorded live and nothing is cut; while another cut
# is in flight it waits for it. The release goes live when
# dl.codecast.sh/desktop/release.json names its commit; the deploy run waits for that.
set -euo pipefail
# A connection to GitHub that dies is dropped within a minute: one with no such limit held a CLI release for 77 minutes (dp-9650).
export GIT_SSH_COMMAND="${GIT_SSH_COMMAND:-$(git config core.sshCommand || echo ssh)} -o ConnectTimeout=20 -o ServerAliveInterval=15 -o ServerAliveCountMax=4"
source "$(dirname "$0")/deploy-phase.sh"
deploy_phase preparing
REPO=codecast-sh/codecast
WORKFLOW=cut-desktop-release.yml
# Under the Send station's 5400s timeout (line-deploy.cast), which would kill this script before it says why it stopped.
WAIT_SECONDS=${CUT_WAIT_SECONDS:-4800}
POLL_SECONDS=${CUT_POLL_SECONDS:-60}
deadline=$(( $(date +%s) + WAIT_SECONDS ))

while :; do
  busy=$(gh run list -R "$REPO" --workflow "$WORKFLOW" -L 5 --json status,databaseId -q '.[] | select(.status != "completed") | "\(.databaseId) "')
  [[ -z "$busy" ]] && break
  if (( $(date +%s) >= deadline )); then
    echo "Still waiting for the desktop release in flight (runs $busy) after ${WAIT_SECONDS}s"
    exit 75 # SEND_NOTHING_SENT: this send never tried its commit, so it is sent again
  fi
  echo "Waiting for the desktop release in flight (runs $busy)"
  sleep "$POLL_SECONDS"
done

git fetch --quiet origin main || { sleep 3; git fetch --quiet origin main; } # another fetch may hold the ref
live=$(curl -fsSL --retry 3 -H 'Cache-Control: no-cache' https://dl.codecast.sh/desktop/release.json || true)
live_sha=$(jq -r '.sourceCommit // ""' <<<"$live" 2>/dev/null || true)
live_version=$(jq -r '.version // ""' <<<"$live" 2>/dev/null || true)
if [[ -n "${CAST_DEPLOY_SHA:-}" && -n "${CAST_DEPLOY_ID:-}" && -n "$live_sha" ]] &&
  git merge-base --is-ancestor "$CAST_DEPLOY_SHA" "$live_sha" 2>/dev/null; then
  echo "Desktop $live_version (${live_sha:0:10}) already carries ${CAST_DEPLOY_SHA:0:10}: no new release cut"
  deploy_phase publishing
  cast ship mark --surface desktop --sha "$live_sha" --version "$live_version" --deploy "$CAST_DEPLOY_ID"
  exit 0
fi

electron_version() { git show "$1:packages/electron/package.json" | jq -r '.version'; }
if [[ -n "${1:-}" ]] && source=$(git rev-parse --verify "$1^{commit}") &&
  [[ "$(electron_version "$source")" == "$(electron_version origin/main)" ]]; then
  if ! git merge-base --is-ancestor "$source" origin/main; then
    echo "${source:0:10} is not a commit of main"
    exit 1
  fi
  echo "Cutting desktop from ${source:0:10}, the commit CI passed"
else
  source=$(git rev-parse origin/main)
  if [[ -n "${CAST_DEPLOY_SHA:-}" ]] && ! git merge-base --is-ancestor "$CAST_DEPLOY_SHA" "$source"; then
    echo "origin/main (${source:0:10}) does not carry ${CAST_DEPLOY_SHA:0:10}"
    exit 1
  fi
  echo "Cutting desktop from ${source:0:10}, main's head"
fi
deploy_phase publishing
since=$(date -u +%Y-%m-%dT%H:%M:%SZ)
gh workflow run "$WORKFLOW" -R "$REPO" -f source_commit="$source"
# The run this dispatch made: the first dispatch created at or after it (the list is newest first).
for _ in $(seq 1 12); do
  url=$(gh run list -R "$REPO" --workflow "$WORKFLOW" --event workflow_dispatch -L 10 --json url,createdAt \
    -q "[.[] | select(.createdAt >= \"$since\")] | last | .url // empty")
  [[ -n "$url" ]] && { echo "$url"; exit 0; }
  sleep 5
done
echo "Dispatched; its run did not show within a minute: gh run list -R $REPO --workflow $WORKFLOW"
