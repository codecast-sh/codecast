#!/bin/bash
# Run a Convex function against PROD the way deploy.sh reaches it. Prod is
# self-hosted, and an .env.local naming a CONVEX_DEPLOYMENT (the repo root's
# `anonymous` dev pointer, or a stale cloud project in packages/convex) sends
# the CLI elsewhere: "You don't have access to the selected project". Both are
# moved aside for the run, and the admin key comes from the vault when the
# shell does not carry it. Usage:
#   packages/convex/run.sh syncLogPrune:markResyncAll
#   packages/convex/run.sh teamScopeSweep:run '{"dry":true}'
#   packages/convex/run.sh data <table> [convex data options]   (read rows)
# Every run is a staff read through the admin key, so it is first recorded in
# the access log (accessLog:recordStaffRun): who ran it (git user and machine),
# which function, with which arguments. A regulated team's admins see the rows
# for their team's objects. The Convex dashboard is admin-key access too and
# is not recorded here.
set -e
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
cd "$ROOT/packages/convex"
. "$ROOT/scripts/convex-prod-env.sh"
hold_convex_env runhold "$ROOT/.env.local" "$PWD/.env.local"
trap restore_convex_env EXIT
CMD=run
[ "${1:-}" = data ] && { CMD=data; shift; }
FN="${1:-}"
FN_ARGS="${2:-}"
case "$FN_ARGS" in -*) FN_ARGS="" ;; esac
if [ "$CMD" = data ]; then
    TABLE="" SKIP=""
    for a in "$@"; do
        if [ -n "$SKIP" ]; then SKIP=""; continue; fi
        case "$a" in
            --limit|--order|--format|--component|--env-file|--deployment|--url|--admin-key) SKIP=1 ;;
            -*) ;;
            *) TABLE="$a"; break ;;
        esac
    done
    FN="data:${TABLE:-(tables)}"
    FN_ARGS=""
fi
if [ -n "$FN" ] && [ "${FN#-}" = "$FN" ] && [ "$FN" != "accessLog:recordStaffRun" ]; then
    ACTOR="$(git -C "$ROOT" config user.email 2>/dev/null || whoami) on $(hostname -s)"
    LOG_ARGS="$(node -e 'const [a, f, j] = process.argv.slice(1); console.log(JSON.stringify({ actor: a, fn: f, ...(j ? { args_json: j } : {}) }))' "$ACTOR" "$FN" "$FN_ARGS")"
    if ! ${CONVEX_WITH_KEY[@]+"${CONVEX_WITH_KEY[@]}"} env -u CONVEX_DEPLOYMENT npx convex run accessLog:recordStaffRun "$LOG_ARGS" >/dev/null; then
        echo "run.sh: WARNING: this staff read was not recorded in the access log (accessLog:recordStaffRun failed)" >&2
    fi
fi
${CONVEX_WITH_KEY[@]+"${CONVEX_WITH_KEY[@]}"} env -u CONVEX_DEPLOYMENT npx convex "$CMD" "$@"
