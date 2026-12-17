#!/bin/bash
# Pull the rows the Ship → Live page reads into $1 (default ~/.local/state/ship-to-live/data): prod workflow_runs,
# repo_lease_grants, ci_leases and deploys (read-only, admin key from the vault), and union-mobile's deploy.yml runs.
# Runs the Convex CLI from the data dir, never the checkout: run.sh moves the checkout's .env.local aside while it
# works, which a shared checkout's dev servers would notice every hour. Each fetch is recorded in the access log,
# as run.sh records a staff read.
set -euo pipefail
OUT="${1:-$HOME/.local/state/ship-to-live/data}"; mkdir -p "$OUT"
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
CONVEX="$ROOT/node_modules/.bin/convex"
UNION_REPO="${UNION_REPO:-$HOME/code/union-mobile}"
export CONVEX_SELF_HOSTED_URL="${CONVEX_SELF_HOSTED_URL:-https://convex.codecast.sh}"
KEY=(); [ -z "${CONVEX_SELF_HOSTED_ADMIN_KEY:-}" ] && KEY=(cast vault run convex-admin-key --)
cd "$OUT"
# `convex run` wants a package.json naming convex; `convex data` reads none.
echo "{\"private\":true,\"dependencies\":{\"convex\":\"$(node -p "require('$ROOT/node_modules/convex/package.json').version")\"}}" > package.json
convex() { ${KEY[@]+"${KEY[@]}"} env -u CONVEX_DEPLOYMENT "$CONVEX" "$@"; }
convex run accessLog:recordStaffRun "{\"actor\":\"ship-to-live on $(hostname -s)\",\"fn\":\"data:workflow_runs,repo_lease_grants,ci_leases,deploys\"}" >/dev/null \
  || echo "fetch.sh: WARNING: this staff read was not recorded in the access log" >&2
for t in "workflow_runs 9000" "repo_lease_grants 8000" "ci_leases 8000" "deploys 4000"; do
  set -- $t
  convex data "$1" --limit "$2" --order desc --format jsonl > "$1.jsonl.tmp" && mv "$1.jsonl.tmp" "$1.jsonl"
done
git -C "$UNION_REPO" fetch -q origin
(cd "$UNION_REPO" && gh run list --workflow deploy.yml --limit 300 --json databaseId,headSha,createdAt,updatedAt,conclusion,status) > union_deploys.json.tmp && mv union_deploys.json.tmp union_deploys.json
