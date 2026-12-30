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
# `convex run --push` sends this tree's code to the deployment first, with none
# of deploy.sh's checks, and the CLI's own refusal knows only cloud production.
# It is the one option of `run` and `data` that pushes (convex 1.36.1; --watch
# only follows a query). Refused before anything is started or a key is read.
for a in "$@"; do
    case "$a" in --push|--push=*)
        echo "run.sh: --push would send this tree's code to production with none of the checks a deploy makes. Code goes out through packages/convex/deploy.sh only; nothing was run." >&2
        exit 2 ;;
    esac
done
# For now the production key is for deploy.sh alone, reading included. Until
# that ends this script goes on for a person at their own terminal, who is asked
# first, and for the runs and the person named below. Every other caller is
# refused (exit 2) before a key is fetched or a file is moved.
# KEY_FOR_DEPLOY_ONLY=no ends it.
KEY_FOR_DEPLOY_ONLY=yes
NAMED_RUN="${CODECAST_PROD_RUN:-}"
WARNS_ONLY=jasonbenn # the person whose calls go on with a warning: warns only until agreed, "" ends it
# The named run whose hashes come from a file (scripts/rows-by-hash.mjs), given by its full path:
#   CODECAST_PROD_RUN=row-check run.sh apiTokens:statusByHash /path/to/file
#   CODECAST_PROD_RUN=row-check run.sh apiTokens:endByHash /path/to/file [confirm]
# Without `confirm` nothing is written. The access log gets the call and the count.
by_hash_call() {
    case "$NAMED_RUN $#: ${1:-} ${3:-}" in
        "row-check 2: apiTokens:statusByHash "|"row-check 2: apiTokens:endByHash "|"row-check 3: apiTokens:endByHash confirm") ;;
        *) return 1 ;;
    esac
    case "$2" in /*) ;; *) return 1 ;; esac
}
# The named run of two approved mails (scripts/account-mail.mjs, which knows them by their sums). Ashot allowed it on
# 2026-12-29 for the first and on 2026-12-30 for the second; it goes once both are out.
#   CODECAST_PROD_RUN=account-mail run.sh accountNotice:<call> /path/to/mail.json /path/to/test-list '<options>'
mail_call() {
    case "$NAMED_RUN $#: ${1:-}" in
        "account-mail 4: accountNotice:"count|"account-mail 4: accountNotice:"vaultUse|"account-mail 4: accountNotice:"test|"account-mail 4: accountNotice:"send|"account-mail 4: accountNotice:"sendNamed) ;;
        "account-mail 4: accountNotice:"status|"account-mail 4: accountNotice:"stop|"account-mail 4: accountNotice:"resume) ;;
        *) return 1 ;;
    esac
    case "$2" in /*) ;; *) return 1 ;; esac
    case "$3" in /*) ;; *) return 1 ;; esac
}
# The named run that moves the Vault, signing in and the GitHub App to the key service (docs/architecture/vault.md "Moving to the
# key service"). It works only behind a person's yes, the decision named in CODECAST_PROD_YES (scripts/decision-yes.mjs). It has
# its reads, its move of what is stored, and `key-move`, which changes the settings scripts/key-move.mjs lists, each once
# its own conditions hold, and puts each back.
#   CODECAST_PROD_RUN=vault-key-move CODECAST_PROD_YES=sd-N run.sh connectionKeyRotation:run '{"dry":false}'
#   CODECAST_PROD_RUN=vault-key-move CODECAST_PROD_YES=sd-N run.sh key-move switch VAULT_KEY_SOURCE
#   CODECAST_PROD_RUN=vault-key-move CODECAST_PROD_YES=sd-N run.sh key-move retire JWKS /path/to/save/it
key_move_call() {
    [ "$NAMED_RUN" = vault-key-move ] || return 1
    case "$#: $*" in
        "1: connectionKeyRotation:keyServiceCheck"|"1: connectionKeyRotation:check"|"1: connectionKeyRotation:run"|"1: refreshSecrets:countOld"|"1: mailKey:kind") ;;
        "2: connectionKeyRotation:check {"*"}"|"2: connectionKeyRotation:run {"*"}") ;; # `resume` and `dry`: the function takes nothing else
        "2: key-move state"|"2: key-move unsend"|"3: key-move send /"*|"3: key-move switch "*|"3: key-move back "*) ;;
        "5: key-move replace RESEND_API_KEY /"*|"4: key-move retire "*|"4: key-move restore "*) ;; # the names and files are checked by the script
        *) return 1 ;;
    esac
}
# The named runs and the exact calls they may make.
named_run_call() {
    by_hash_call "$@" && return
    mail_call "$@" && return
    key_move_call "$@" && return
    case "$NAMED_RUN: $*" in
        "product-fit: data teams --limit 5000 --format jsonArray") ;;
        "product-fit: data team_memberships --limit 20000 --format jsonArray") ;;
        "product-fit: users:listUsers {}") ;;
        *) return 1 ;;
    esac
}
# A terminal on both ends and none of the marks an agent's shell carries
# (packages/cli/src/agentEnv.ts, packages/cli/src/browser/owner.ts).
person_here() {
    [ -t 0 ] && [ -t 1 ] || return 1
    [ -z "${CLAUDECODE:-}${CLAUDE_CODE_ENTRYPOINT:-}${CLAUDE_CODE_CHILD_SESSION:-}${CLAUDE_CODE_SESSION_ID:-}${CLAUDE_CODE_BRIDGE_SESSION_ID:-}" ] || return 1
    [ -z "${CODEX_SESSION_ID:-}${CODEX_THREAD_ID:-}${CODEX_SANDBOX:-}${GROK_SESSION_ID:-}${GEMINI_CLI:-}${CURSOR_AGENT:-}${AI_AGENT:-}" ] || return 1
    [ -z "${CAST_SESSION_ID:-}${CODECAST_SESSION_ID:-}${CODECAST_CONVERSATION_ID:-}${CODECAST_MANAGED_SESSION:-}${CODECAST_LAUNCH_TOKEN:-}${CODECAST_SDK_SESSION:-}" ]
}
# The handle the machine's cast is signed in as, or nothing when it cannot be read within 3 seconds.
signed_in() {
    node -e 'try {
        const { stdout } = require("child_process").spawnSync("cast", ["teams", "members", "--json"], { encoding: "utf-8", timeout: 3000, killSignal: "SIGKILL", stdio: ["ignore", "pipe", "ignore"] });
        console.log(JSON.parse(stdout).people.find((p) => p.is_you).handle || "");
    } catch {}' 2>/dev/null || true
}
# The git user's name, written the way a handle is.
git_name() { git -C "$ROOT" config user.name 2>/dev/null | tr '[:upper:]' '[:lower:]' | tr -cd 'a-z0-9' || true; }
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
MARK=""
if [ "$KEY_FOR_DEPLOY_ONLY" = yes ]; then
    WHY="run.sh: the production key is for deploy.sh alone until further notice, reading included."
    ASK="Report 'waits for @infra', look for no other way, and send the exact question or function to the Infra lead."
    [ "${1:-}" = verification:mintSession ] && ASK="Automatic local sign-in is off until further notice: sign in on the page itself. $ASK"
    if [ -n "$NAMED_RUN" ]; then
        named_run_call "$@" || { echo "$WHY '$NAMED_RUN' is no named run that may make this call. $ASK" >&2; exit 2; }
        MARK="$NAMED_RUN, "
    elif person_here; then
        printf '%s Run it anyway? [y/N] ' "$WHY" >&2
        read -r ANSWER || ANSWER=""
        case "$ANSWER" in y|Y|yes) ;; *) echo "run.sh: nothing was run" >&2; exit 2 ;; esac
    else
        WHO="${WARNS_ONLY:+$(signed_in)}"
        if [ -n "$WARNS_ONLY" ] && [ -z "$WHO" ]; then
            echo "$WHY Who is signed in to cast here could not be read, so this call is refused: try again. If that stays so: $ASK" >&2
            exit 2
        elif [ -z "$WARNS_ONLY" ] || { [ "$WHO" != "$WARNS_ONLY" ] && [ "$(git_name)" != "$WARNS_ONLY" ]; }; then
            echo "$WHY $ASK" >&2
            exit 2
        fi
        echo "$WHY This call goes on for now; please ask the Infra lead before the next one." >&2
        MARK="warned only, "
    fi
fi
HASH_COUNT=""
MAIL_LOG=""
case "$*" in
    *apiTokens*ByHash*)
        by_hash_call "$@" || { echo "run.sh: this function is only for the named run row-check, with its hashes in a file" >&2; exit 2; }
        HASH_COUNT="$(node "$ROOT/packages/convex/scripts/rows-by-hash.mjs" count "$2" "$1")" || exit 2
        ;;
    *accountNotice*)
        mail_call "$@" || { echo "run.sh: this function is only for the named run account-mail, with its text in a file" >&2; exit 2; }
        MAIL_LOG="$(node "$ROOT/packages/convex/scripts/account-mail.mjs" log "$@")" || exit 2
        ;;
esac
KEY_MOVE=""
if [ "${1:-}" = key-move ]; then
    key_move_call "$@" || { echo "run.sh: settings are only changed by the named run vault-key-move" >&2; exit 2; }
    KEY_MOVE="$2"
    node "$ROOT/packages/convex/scripts/key-move.mjs" --local "${@:2}" || exit 2
fi
if [ "$NAMED_RUN" = vault-key-move ]; then
    case "$KEY_MOVE" in state|unsend|back|restore) UNDO=undo ;; *) UNDO="" ;; esac
    node "$ROOT/packages/convex/scripts/decision-yes.mjs" "${CODECAST_PROD_YES:-}" $UNDO || exit 2
fi
cd "$ROOT/packages/convex"
. "$ROOT/scripts/convex-prod-env.sh"
hold_convex_env runhold "$ROOT/.env.local" "$PWD/.env.local"
trap restore_convex_env EXIT
CMD=run
case "${1:-}" in data) CMD="$1"; shift ;; esac
FN="${1:-}"
FN_ARGS="${2:-}"
case "$FN_ARGS" in -*) FN_ARGS="" ;; esac
[ -n "$HASH_COUNT" ] && FN_ARGS="{\"count\":$HASH_COUNT,\"confirm\":$([ "${3:-}" = confirm ] && echo true || echo false)}"
[ -n "$MAIL_LOG" ] && FN_ARGS="$MAIL_LOG"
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
if [ -n "$KEY_MOVE" ]; then
    # What is changed and on whose yes: never a value. The time keeps a switch set, taken back and set
    # again as three entries: the log drops a repeat.
    FN="key-move:$KEY_MOVE"
    case "$KEY_MOVE" in send) WHAT="the key service's settings, from their file" ;; *) WHAT="${3:-}" ;; esac
    FN_ARGS="{\"setting\":\"$WHAT\",\"decision\":\"$CODECAST_PROD_YES\",\"at\":\"$(date -u +%FT%TZ)\"}"
fi
if [ -n "$FN" ] && [ "${FN#-}" = "$FN" ] && [ "$FN" != "accessLog:recordStaffRun" ]; then
    ACTOR="$MARK$(git -C "$ROOT" config user.email 2>/dev/null || whoami) on $(hostname -s)"
    LOG_ARGS="$(node -e 'const [a, f, j] = process.argv.slice(1); console.log(JSON.stringify({ actor: a, fn: f, ...(j ? { args_json: j } : {}) }))' "$ACTOR" "$FN" "$FN_ARGS")"
    if ! ${CONVEX_WITH_KEY[@]+"${CONVEX_WITH_KEY[@]}"} env -u CONVEX_DEPLOYMENT npx convex run accessLog:recordStaffRun "$LOG_ARGS" >/dev/null; then
        echo "run.sh: WARNING: this staff read was not recorded in the access log (accessLog:recordStaffRun failed)" >&2
        if [ -n "$HASH_COUNT" ] && [ "${3:-}" = confirm ]; then echo "run.sh: stopped, nothing was ended" >&2; exit 2; fi
        # Stopping the send never waits for the log.
        if [ -n "$MAIL_LOG" ] && [ "$FN" != accountNotice:stop ]; then echo "run.sh: stopped, the call was not made" >&2; exit 2; fi
        # A way back goes on without its entry: it may be needed because something is broken.
        if [ -n "$KEY_MOVE" ] && [ -z "$UNDO" ]; then echo "run.sh: stopped, nothing was changed" >&2; exit 2; fi
    fi
fi
if [ -n "$HASH_COUNT" ]; then
    ${CONVEX_WITH_KEY[@]+"${CONVEX_WITH_KEY[@]}"} node scripts/rows-by-hash.mjs call "$2" "$1" "$HASH_COUNT" ${3:+"$3"}
    exit
fi
if [ -n "$MAIL_LOG" ]; then
    ${CONVEX_WITH_KEY[@]+"${CONVEX_WITH_KEY[@]}"} node scripts/account-mail.mjs call "$@"
    exit
fi
# What writes in the key move holds codecast's turn (`cast repo lease`), the line every landing and deploy waits in, on any
# machine: two of them never run beside each other or beside a deploy. deploy.sh does the same, and says more about it. The
# line is kept by the backend this changes, so KEY_MOVE_NO_LEASE=1 lets a way back out when that is what is broken.
TURN=()
case "$KEY_MOVE $FN" in
    "state "*) ;;
    " connectionKeyRotation:run"|[a-z]*" "*)
        if [ "${KEY_MOVE_NO_LEASE:-}" = 1 ] && [ -n "${UNDO:-}" ]; then
            echo "run.sh: warning: going on without codecast's turn: a deploy or another change of the settings may run beside this one" >&2
        else
            REPOSITORY="$("$ROOT/scripts/convex-base-remote.sh" --repository)" || { echo "run.sh: whose line to wait in cannot be told; nothing was changed" >&2; exit 2; }
            [ -z "$REPOSITORY" ] || TURN=(cast repo lease --repo "$REPOSITORY" --holder "key move: ${KEY_MOVE:-run}" --wait 20m --strict --require --)
        fi ;;
esac
if [ -n "$KEY_MOVE" ]; then
    shift
    restore_convex_env # only the Convex CLI reads those files, and the wait in line can be long
    set -- node scripts/key-move.mjs "$@"
else
    set -- env -u CONVEX_DEPLOYMENT npx convex "$CMD" "$@"
fi
CODE=0
${CONVEX_WITH_KEY[@]+"${CONVEX_WITH_KEY[@]}"} ${TURN[@]+"${TURN[@]}"} "$@" || CODE=$?
[ ${#TURN[@]} -eq 0 ] || [ $CODE -ne 75 ] || echo "run.sh: codecast's turn did not come, so nothing was changed" >&2
exit $CODE
