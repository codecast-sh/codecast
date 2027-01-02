#!/bin/bash
# Who may use the production key, asked before the key is read. One copy for
# every script that reads production with it: packages/convex/run.sh sources
# this file, packages/evals/org-comms/export.ts runs it.
#
# For now the production key is for deploy.sh alone, reading included. Until
# that ends a script goes on for a person at their own terminal, who is asked
# first, and for the runs and the person named. Every other caller is refused
# (exit 2) before a key is fetched or a file is moved.
# KEY_FOR_DEPLOY_ONLY=no ends it.
KEY_FOR_DEPLOY_ONLY=yes
WARNS_ONLY=jasonbenn # the person whose calls go on with a warning: warns only until agreed, "" ends it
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
git_name() { git -C "$(dirname "${BASH_SOURCE[0]}")" config user.name 2>/dev/null | tr '[:upper:]' '[:lower:]' | tr -cd 'a-z0-9' || true; }
# prod_key_rule <script> <argument>...: returns when the call may go on, else says why and exits 2. The script says
# with named_run_call which calls the run named in CODECAST_PROD_RUN may make. MARK is left saying how it came through.
prod_key_rule() {
    local SCRIPT="$1" NAMED_RUN="${CODECAST_PROD_RUN:-}" WHY ASK WHO ANSWER
    shift
    [ "$KEY_FOR_DEPLOY_ONLY" = yes ] || return 0
    WHY="$SCRIPT: the production key is for deploy.sh alone until further notice, reading included."
    ASK="Look for no other way: ask the person you work for, with the exact question or function (cast decide)."
    [ "${1:-}" = verification:mintSession ] && ASK="Automatic local sign-in is off until further notice: sign in on the page itself. $ASK"
    if [ -n "$NAMED_RUN" ]; then
        named_run_call "$@" || { echo "$WHY '$NAMED_RUN' is no named run that may make this call. $ASK" >&2; exit 2; }
        MARK="$NAMED_RUN, "
    elif person_here; then
        printf '%s Run it anyway? [y/N] ' "$WHY" >&2
        read -r ANSWER || ANSWER=""
        case "$ANSWER" in y|Y|yes) ;; *) echo "$SCRIPT: nothing was run" >&2; exit 2 ;; esac
    else
        WHO="${WARNS_ONLY:+$(signed_in)}"
        if [ -n "$WARNS_ONLY" ] && [ -z "$WHO" ]; then
            echo "$WHY Who is signed in to cast here could not be read, so this call is refused: try again. If that stays so: $ASK" >&2
            exit 2
        elif [ -z "$WARNS_ONLY" ] || { [ "$WHO" != "$WARNS_ONLY" ] && [ "$(git_name)" != "$WARNS_ONLY" ]; }; then
            echo "$WHY $ASK" >&2
            exit 2
        fi
        echo "$WHY This call goes on for now; please ask a person before the next one." >&2
        MARK="warned only, "
    fi
}
# Run by itself (bash scripts/convex-prod-key-rule.sh <script> <argument>...), it answers by its exit code: 0 goes on.
if [ "${BASH_SOURCE[0]}" = "$0" ]; then
    set -e
    # The named run of the weekly check on how agents message each other (packages/evals/org-comms/monitor.py and
    # weekly_checks.py, which set it themselves). Ashot allowed it on 2027-01-02, reading only, once a week. export.ts
    # alone may use it, for the tables those two ask for, each with the filter and the fields they ask it with; run.sh
    # has its own list and refuses it. The name is the caller's word, as for run.sh's runs: it is for that check alone.
    named_run_call() {
        case "$SCRIPT $NAMED_RUN: $*" in
            "export.ts org-comms-weekly: pending_messages --where from_user_id="?*) ;;
            "export.ts org-comms-weekly: conversations --fields _id,_creationTime,short_id,title,user_id,parent_conversation_id,spawned_by_conversation_id,standing_role_id,org_role_id,session_id,workflow_run_id,agent_type") ;;
            "export.ts org-comms-weekly: conversation_context --fields conversation_id,stable_context") ;;
            "export.ts org-comms-weekly: workflow_runs --fields _id,_creationTime,workflow_name,spawner_conversation_id,primary_conversation_id") ;;
            "export.ts org-comms-weekly: chat_agent_quota") ;;
            "export.ts org-comms-weekly: chat_channels") ;;
            *) return 1 ;;
        esac
    }
    prod_key_rule "$@"
    exit 0
fi
