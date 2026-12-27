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
true

# deploy.sh's key has a vault entry of its own, so who may deploy is decided
# apart from who may run functions (run.sh and ship-to-live/fetch.sh keep
# convex-admin-key). Call it after sourcing; it does nothing when the shell
# carries the key. Only an entry the vault says does not exist falls back to
# convex-admin-key, and existence is looked up by name, never by reading the
# value. A vault that refuses, waits for a person or cannot be reached returns
# non-zero with its own message, and no other entry is tried.
CONVEX_DEPLOY_ENTRY=convex-deploy-key
use_convex_deploy_key() {
    [ -n "${CONVEX_SELF_HOSTED_ADMIN_KEY:-}" ] && return 0
    local listed found rc=0
    listed="$(cast vault ls "$CONVEX_DEPLOY_ENTRY" --json)" || rc=$?
    if [ "$rc" != 0 ]; then
        echo "REFUSING to deploy: could not ask the vault whether $CONVEX_DEPLOY_ENTRY exists (above); no other key is tried." >&2
        return "$rc"
    fi
    # ls matches part of a name and other fields too, so the exact name decides.
    found="$(printf '%s' "$listed" | bun --no-env-file -e '
        const rows = JSON.parse(await Bun.stdin.text());
        if (!Array.isArray(rows)) throw new Error("not a list");
        console.log(rows.some((r) => r.name === process.argv[1]) ? "yes" : "no");
    ' "$CONVEX_DEPLOY_ENTRY" 2>/dev/null)" || found=""
    case "$found" in
        yes) CONVEX_WITH_KEY=(cast vault run "$CONVEX_DEPLOY_ENTRY" --) ;;
        no) return 0 ;;
        *)
            echo "REFUSING to deploy: the vault's answer about $CONVEX_DEPLOY_ENTRY could not be read; no other key is tried." >&2
            return 1
            ;;
    esac
    # Asked for now, before the prod diff (which only warns) and the typecheck.
    # An entry that fills another variable stops here too: the Convex CLI would
    # go on with whatever key packages/convex/.env.local holds.
    "${CONVEX_WITH_KEY[@]}" sh -c '[ -n "${CONVEX_SELF_HOSTED_ADMIN_KEY:-}" ] || { echo "the entry does not fill CONVEX_SELF_HOSTED_ADMIN_KEY" >&2; exit 1; }' || rc=$?
    [ "$rc" = 0 ] || echo "REFUSING to deploy: the vault gave no key from $CONVEX_DEPLOY_ENTRY (above); no other key is tried." >&2
    return "$rc"
}
