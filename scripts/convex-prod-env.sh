# Sourced by packages/convex/deploy.sh and run.sh: how a script on this
# machine reaches prod. One copy, so a fix to it reaches both (run.sh drifted
# from deploy.sh's 2026-11-12 fix and could not reach prod for a month).
#
# Prod is self-hosted. An .env.local naming a CONVEX_DEPLOYMENT (the repo
# root's `anonymous` dev pointer, or a stale cloud project in packages/convex)
# hijacks the CLI away from it: "You don't have access to the selected
# project". `hold_convex_env <suffix> <file>...` moves each such file aside and
# `restore_convex_env` puts them back; the caller owns the EXIT trap that calls
# it. The admin key comes from the vault when the shell does not carry it:
# prefix the CLI call with ${CONVEX_WITH_KEY[@]+"${CONVEX_WITH_KEY[@]}"}.
# Run by itself it starts packages/evals/org-comms/export.ts, and nothing else,
# with the key in its environment, once convex-prod-key-rule.sh lets the call go on:
#   bash scripts/convex-prod-env.sh <since> <out> <table> [--where f=v] [--fields a,b]
CONVEX_ENV_HELD=()
CONVEX_ENV_SUFFIX=""
hold_convex_env() {
    CONVEX_ENV_SUFFIX="$1"
    shift
    for f in "$@"; do
        if [ -f "$f" ] && grep -q '^CONVEX_DEPLOYMENT=' "$f"; then
            mv "$f" "$f.$CONVEX_ENV_SUFFIX"
            CONVEX_ENV_HELD+=("$f")
        fi
    done
}
restore_convex_env() {
    for f in ${CONVEX_ENV_HELD[@]+"${CONVEX_ENV_HELD[@]}"}; do [ -f "$f.$CONVEX_ENV_SUFFIX" ] && mv "$f.$CONVEX_ENV_SUFFIX" "$f"; done
    CONVEX_ENV_HELD=()
}
export CONVEX_SELF_HOSTED_URL="${CONVEX_SELF_HOSTED_URL:-https://convex.codecast.sh}"
CONVEX_WITH_KEY=()
[ -z "${CONVEX_SELF_HOSTED_ADMIN_KEY:-}" ] && CONVEX_WITH_KEY=(cast vault run convex-admin-key --)
if [ "${BASH_SOURCE[0]}" = "$0" ]; then
    SINCE="${1:-}" OUT="${2:-}"
    shift 2 || exit 2
    HERE="$(cd "$(dirname "$0")" && pwd)" || exit 2
    bash "$HERE/convex-prod-key-rule.sh" export.ts "$@" || exit 2
    # A vault entry that fills another variable stops here, before the command.
    exec ${CONVEX_WITH_KEY[@]+"${CONVEX_WITH_KEY[@]}"} bash -c '[ -n "${CONVEX_SELF_HOSTED_ADMIN_KEY:-}" ] || { echo "convex-prod-env.sh: the vault gave no CONVEX_SELF_HOSTED_ADMIN_KEY, so nothing was run" >&2; exit 1; }; exec "$@"' convex-prod-env.sh \
        bun --env-file=/dev/null "$HERE/../packages/evals/org-comms/export.ts" "$@" "--since=$SINCE" "--out=$OUT"
fi
true
