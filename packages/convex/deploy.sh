#!/bin/bash
# THE Convex deploy path. Convex deploys push whole-tree snapshots, so a tree
# that is behind origin/main doesn't just lack new code — it DELETES newer
# functions and routes from prod (the 2026-07-15 reparent-route outage,
# three separate clobbers in one day). This script refuses that class of
# deploy outright. Raw `npx convex deploy` is banned; see CLAUDE.md.
set -euo pipefail
cd "$(dirname "$0")"
ROOT="$(git rev-parse --show-toplevel)"

# One deploy at a time across machines, too: a push from another machine can
# finish after this one and take off prod what this one put there. So a deploy
# started by hand waits its turn in the line every landing waits in
# (`cast repo lease`), and is ended if it loses that turn. Land and
# `cast ship checkout` hold the turn already when they run this script, and say
# so with CAST_SHIP_TIP. A dry run sends nothing, and a repository of its own
# (scripts/convex-base-remote.sh) has no such line. The line is kept by the very
# backend this script deploys, so while that backend answers nothing,
# DEPLOY_NO_LEASE=1 lets its repair out.
DRY_RUN=""
# Only as the first argument is it surely a dry run: after another option it can be that option's value (Convex reads
# `--message --dry-run` as a real deploy with a message), so there it is refused, never guessed at.
[ "${1:-}" = "--dry-run" ] && DRY_RUN="--dry-run"
for arg in "${@:2}"; do
    if [ "$arg" = "--dry-run" ]; then
        echo "REFUSING to deploy: put --dry-run first (deploy.sh --dry-run ...); after another option it may be read as that option's value. Nothing was pushed." >&2
        exit 1
    fi
done
# CAST_DEPLOY_HOLDERS is the processes this deploy holds its turn through: the one
# that took it, and this one, which on a Mac becomes the relay of the job below.
if [ -n "${CAST_SHIP_TIP:-}" ] || [ "${CAST_DEPLOY_LEASED:-}" = "1" ]; then
    CAST_DEPLOY_LEASED=1
    CAST_DEPLOY_HOLDERS="${CAST_DEPLOY_HOLDERS:-$PPID $$}"
else
    CAST_DEPLOY_LEASED=""
    CAST_DEPLOY_HOLDERS=""
fi
[ -n "$DRY_RUN" ] && CAST_DEPLOY_LEASED=1
if [ "${DEPLOY_NO_LEASE:-}" = "1" ]; then
    echo "warning: DEPLOY_NO_LEASE is set: a landing or a deploy on another machine may run beside this one" >&2
    CAST_DEPLOY_LEASED=1
fi
if ! REPOSITORY="$("$ROOT/scripts/convex-base-remote.sh" --repository)"; then
    echo "REFUSING to deploy: the address of the remote this tree is judged against cannot be read, so whether to wait in codecast's line cannot be told. Nothing was pushed." >&2
    exit 1
fi
if [ -z "${CAST_DEPLOY_LEASED:-}" ] && [ -n "$REPOSITORY" ]; then
    if ! command -v cast >/dev/null 2>&1; then
        echo "REFUSING to deploy: cast is not on PATH, so this deploy cannot wait its turn behind the landings and deploys of other machines. Nothing was pushed." >&2
        exit 1
    fi
    exec cast repo lease --repo "$REPOSITORY" --holder "deploy.sh by hand" --strict --require -- /usr/bin/env CAST_DEPLOY_LEASED=1 "$PWD/deploy.sh" "$@"
fi

# Run as an Interactive launchd job on macOS. Started from an agent shell, a
# deploy inherits the utility QoS clamp and spends most of an hour in its
# typecheck under load, holding the lock below that every other deploy waits
# on (2026-10-02, 2026-10-04). The job reruns this script with
# CAST_LAUNCHD_LABEL set, which skips this step.
if [ "$(uname)" = "Darwin" ] && [ -z "${CAST_LAUNCHD_LABEL:-}" ] && [ -z "${DEPLOY_NO_INTERACTIVE:-}" ]; then
    # The job starts with a bare environment, so what Land's CI passed (below), the turn held and the switch for the entry filter go along by name.
    exec bun "$ROOT/packages/cli/scripts/run-interactive.ts" -- /usr/bin/env "CAST_LANDING_CI_SHA=${CAST_LANDING_CI_SHA:-}" "CAST_DEPLOY_LEASED=${CAST_DEPLOY_LEASED:-}" "CAST_DEPLOY_HOLDERS=${CAST_DEPLOY_HOLDERS:-}" "CONVEX_DEPLOY_ALL_FILES=${CONVEX_DEPLOY_ALL_FILES:-}" "$PWD/deploy.sh" "$@"
fi

# One deploy at a time per checkout. A push ships the tree as it was bundled,
# and under load a run spends most of an hour typechecking, so two overlapping
# runs can finish out of order and the older snapshot reverts the newer one.
# A second run waits for the first, then checks freshness and bundles anew.
LOCK="$(git rev-parse --path-format=absolute --git-common-dir)/convex-deploy.lock"
while ! mkdir "$LOCK" 2>/dev/null; do
    HOLDER="$(cat "$LOCK/pid" 2>/dev/null || true)"
    if [ -n "$HOLDER" ] && ! kill -0 "$HOLDER" 2>/dev/null; then
        rm -rf "$LOCK"
        continue
    fi
    # A holder that died between taking the lock and writing its pid leaves a
    # lock nobody can name; past a few seconds it is no deploy's.
    AGE=$(( $(date +%s) - $(stat -f %m "$LOCK" 2>/dev/null || stat -c %Y "$LOCK" 2>/dev/null || date +%s) ))
    if [ -z "$HOLDER" ] && [ "$AGE" -gt 30 ]; then
        rm -rf "$LOCK"
        continue
    fi
    echo "waiting for the deploy already running from this checkout (pid ${HOLDER:-unknown}) to finish..." >&2
    sleep 15
done
echo $$ > "$LOCK/pid"
release_lock() { rm -rf "$LOCK"; }
trap release_lock EXIT

# Freshness is judged against codecast-sh/codecast's main, not a fork's
# origin (see scripts/convex-base-remote.sh).
BASE_REMOTE="$("$ROOT/scripts/convex-base-remote.sh")"
require_fresh() {
    # By name: a plain fetch succeeds without main in a clone that tracks other
    # branches only, and leaves the old one to be compared with.
    if ! git fetch --quiet "$BASE_REMOTE" "+refs/heads/main:refs/remotes/$BASE_REMOTE/main"; then
        echo "REFUSING to deploy: 'git fetch $BASE_REMOTE main' failed, so freshness against $BASE_REMOTE/main cannot be verified." >&2
        exit 1
    fi
    if ! git merge-base --is-ancestor "refs/remotes/$BASE_REMOTE/main" HEAD; then
        echo "REFUSING to deploy: this tree is BEHIND $BASE_REMOTE/main." >&2
        echo "Commits it is missing:" >&2
        git log --oneline "HEAD..refs/remotes/$BASE_REMOTE/main" >&2
        echo "Pull or rebase onto $BASE_REMOTE/main, then retry." >&2
        exit 1
    fi
}
require_fresh

# Reaching self-hosted prod: the env files that would hijack the CLI are held
# aside for the deploy and always restored, and the admin key comes from the
# vault when the shell does not carry it (the macOS Interactive re-exec above
# keeps no credentials, and this session's id survives it, so the vault's Ask
# first gate still applies). scripts/convex-prod-env.sh, shared with run.sh.
. "$ROOT/scripts/convex-prod-env.sh"
hold_convex_env deployhold "$ROOT/.env.local" "$PWD/.env.local"
OWN_CHANGES=""
trap 'restore_convex_env; release_lock; [ -n "$OWN_CHANGES" ] && rm -f "$OWN_CHANGES"' EXIT

# Read before the push, since the push ships what is on disk at that moment:
# uncommitted edits to what the backend bundles (its functions, shared code,
# the vendored platform packages).
DIRTY="$(git -C "$ROOT" status --porcelain -- packages/convex/convex packages/shared platform/packages | wc -l | tr -d ' ')"
# The same sources as one hash, for a push sent again below. _generated is left out: the CLI rewrites it as it pushes.
sources_now() {
    (
        cd "$ROOT"
        set -- packages/convex/convex packages/shared platform/packages ':(exclude)packages/convex/convex/_generated'
        git rev-parse HEAD
        git diff HEAD -- "$@"
        git ls-files -o --exclude-standard -- "$@"
        git ls-files -o --exclude-standard -- "$@" | while IFS= read -r f; do if [ -f "$f" ]; then echo "$f"; fi; done | git hash-object --stdin-paths
    ) | git hash-object --stdin
}
SOURCES="$(sources_now)"

# What this push changes on prod (scripts/prod-diff.ts, read-only): every
# function, route, index and table prod has that this tree lacks is gone
# after the push, so each is printed with the recorded push that put it
# there. It warns: the marker below carries the list, and the server tells
# whoever's uncommitted push it was. Prod unreadable, the push goes ahead
# without it. A tree without the held list of the shared folders is refused
# whatever prod has (scripts/held-list.ts). A refusal takes the file with it, so nobody records a push.
# Under `cast ship checkout` the ship names the file (CAST_PUSH_CHANGES_FILE),
# reads it after this step and puts it on the deploy it records.
if [ -n "${CAST_PUSH_CHANGES_FILE:-}" ]; then
    CHANGES="$CAST_PUSH_CHANGES_FILE"
else
    CHANGES="$(mktemp "${TMPDIR:-/tmp}/convex-push-changes.XXXXXX" 2>/dev/null)" || CHANGES=""
    OWN_CHANGES="$CHANGES"
fi
require_held_list() {
    bun scripts/held-list.ts && return 0
    [ -z "${CAST_PUSH_CHANGES_FILE:-}" ] || rm -f "$CAST_PUSH_CHANGES_FILE"
    echo "REFUSING to deploy: the check that this tree has the held list did not pass (above). Nothing was pushed." >&2
    exit 1
}
require_held_list
if [ -z "$CHANGES" ] || ! ${CONVEX_WITH_KEY[@]+"${CONVEX_WITH_KEY[@]}"} bun scripts/prod-diff.ts --out "$CHANGES"; then
    echo "warning: could not read what this push changes on prod; pushing without that check" >&2
    # The ship still records where the push came from; with no lists in it, nobody reads it as "dropped nothing".
    if [ -n "${CAST_PUSH_CHANGES_FILE:-}" ]; then echo '{}' > "$CAST_PUSH_CHANGES_FILE"; elif [ -n "$CHANGES" ]; then rm -f "$CHANGES"; fi
    CHANGES=""
fi

# The whole-program typecheck goes through `cast check convex`, which queues
# for the machine's memory with every other check, and the CLI's own fresh tsc is skipped
# (scripts/typecheck.ts says why: a Land's deploy beside five watchers ran a
# host out of memory for 30 minutes on 2026-12-21).
# Land with the landing gate on names the commit its landing CI passed
# (CAST_LANDING_CI_SHA, cli mergeStation.ts). That CI typechecked this very
# tree, and a second pass here held every landing in line for up to 17 minutes
# (ct-116801), so a clean tree at that commit is pushed without one.
if [ -n "${CAST_LANDING_CI_SHA:-}" ] && [ "$CAST_LANDING_CI_SHA" = "$(git rev-parse HEAD)" ] && [ "$DIRTY" = "0" ]; then
    echo "convex typecheck skipped: the landing CI passed ${CAST_LANDING_CI_SHA:0:10}, this tree" >&2
else
    echo "typechecking convex (cast check convex)..." >&2
    if ! bun scripts/typecheck.ts; then
        echo "REFUSING to deploy: the convex typecheck is red, or cast check had no room to run it (above)." >&2
        exit 1
    fi
fi

# Part of what the backend runs is @convex-dev/auth as patches/ changes it, and the bundle takes it from node_modules. A
# tree installed before a patch landed would push the library without it, so the patches are applied here too: each is
# skipped where it already is.
if ! (cd "$ROOT" && bash patches/convex-auth-iss-fix.sh) >&2; then
    echo "REFUSING to deploy: the patches to @convex-dev/auth do not apply to this tree's node_modules (above). Run 'bun install' at $ROOT." >&2
    exit 1
fi

# The typecheck can wait a long time for its turn, and main moves meanwhile:
# the tree that was fresh above may now delete what landed since.
require_fresh
# So may the files here.
require_held_list

# The CLI rewrites convex/_generated as it pushes. A landing's own folder (cli landPlace.ts names it, and releases
# before it made merge-scratch-*) is pushed as committed and used again by the next landing, and one with a file of
# its own left in it is kept as somebody's work, so there the files stay as committed. The push needs nothing newer
# from them: types and fixed stubs, while the functions come from the modules.
# The folder says it, not a variable, since the Interactive re-exec above drops the environment.
CODEGEN=()
case "$ROOT" in */.codecast/worktrees/land-place-*|*/.codecast/worktrees/merge-scratch-*) CODEGEN=(--codegen disable) ;; esac

# A deploy told to stop (its turn lost, or cancelled) must not leave the push
# finishing behind it, beside whoever has the turn next. Bash alone would die
# and leave its children. So the push runs in a process group of its own (set -m),
# and the signal ends that group whole, however deep its processes go, with
# nothing to look up that could fail, and at once: every moment it gets to finish
# in is one beside the next holder. A script killed outright runs no trap, nor does
# a process that held its turn: a watch inside the group sees either gone and ends
# the group within a fifth of a second.
held() {
    local pid
    for pid in "$$" ${CAST_DEPLOY_HOLDERS:-}; do kill -0 "$pid" 2>/dev/null || return 1; done
}
stop_push() {
    trap '' TERM INT HUP
    if [ -n "$PUSHING" ] && [ -n "${!:-}" ]; then
        kill -KILL -- "-$!" 2>/dev/null || true
    fi
    echo "deploy stopped by a signal; the push was ended with it" >&2
    exit "$1"
}
run_push() {
    local code=0
    if ! held; then
        echo "REFUSING to deploy: the process that held this deploy's turn is gone. Nothing was pushed." >&2
        exit 1
    fi
    PUSHING=1
    set -m
    # No terminal on stdin: a group in the background is stopped the moment it reads one or changes its settings.
    (
        (while held; do sleep 0.2; done; kill -KILL 0) >/dev/null 2>&1 &
        exec "$@"
    ) </dev/null &
    set +m
    wait "$!" || code=$?
    # The watch goes with the push it watched.
    kill -KILL -- "-$!" 2>/dev/null || true
    PUSHING=""
    trap - TERM INT HUP
    return "$code"
}
# Files that register no function are left out of the push as modules of their own (scripts/entry-filter.cjs says why).
# CONVEX_DEPLOY_ALL_FILES=1 in front of this script pushes every file.
ENTRY_FILTER="--require=\"$PWD/scripts/entry-filter.cjs\""
# The push carries a header that says it comes from here (scripts/push-header.cjs: a marker against old tools, no
# secret). Asked first, because production may refuse a push without it.
PUSH_HEADER="--require=\"$PWD/scripts/push-header.cjs\""
if ! NODE_OPTIONS="$PUSH_HEADER" node -e 'process.exit(fetch.marksPushes ? 0 : 1)'; then
    echo "REFUSING to deploy: packages/convex/scripts/push-header.cjs, which marks the push as coming from this script, did not load into node. Nothing was pushed." >&2
    exit 1
fi
# A push that something else killed is sent again while this deploy still has its turn: on 2026-12-30 a machine short of
# memory killed the push of three landings CI had passed, and each lost its place in line. Only the
# tree that was checked goes out, and only while it still holds all of main, which can move in the wait.
PUSHING=""
for try in 1 2 3; do
    trap 'stop_push 143' TERM
    trap 'stop_push 130' INT
    trap 'stop_push 129' HUP
    code=0
    run_push ${CONVEX_WITH_KEY[@]+"${CONVEX_WITH_KEY[@]}"} env -u CONVEX_DEPLOYMENT NODE_OPTIONS="${NODE_OPTIONS:+$NODE_OPTIONS }$ENTRY_FILTER $PUSH_HEADER" npx convex deploy -y --typecheck disable ${CODEGEN[@]+"${CODEGEN[@]}"} "$@" || code=$?
    case "$code" in 137|143) ;; *) break ;; esac
    if [ "$try" = 3 ] || ! held; then break; fi
    echo "the push was killed on this machine (exit $code), not by this deploy; sending it again in 20s (try $((try + 1)) of 3)" >&2
    sleep 20
    require_fresh
    if [ "$(sources_now)" != "$SOURCES" ]; then
        echo "REFUSING to send the push again: the backend's sources here changed since they were checked." >&2
        exit 1
    fi
done
[ "$code" = 0 ] || exit "$code"
restore_convex_env

# Tell the Changes page the backend now runs this commit (deploy marker,
# docs/proposals/changes-page.md 7.3). A mark that cannot be recorded (cast
# missing or logged out, offline, an older server) warns and never fails the
# deploy, which has already succeeded. --dry-run prints the mark instead.
# The marker names a commit, so a deploy from a tree with uncommitted edits
# still marks HEAD (every commit up to it is live) and records how many files
# went out uncommitted with it (--dirty), which the deploy shows.
SHA="$(git rev-parse HEAD)"
if [ "$DIRTY" != "0" ]; then
    echo "warning: deployed with $DIRTY uncommitted file(s) under the backend's sources; the marker records ${SHA:0:7}, which does not include them" >&2
fi
MARK_EXTRA=()
[ "$DIRTY" != "0" ] && MARK_EXTRA+=(--dirty "$DIRTY")
# The machine it went out from and what it changed, for a cast that knows those flags (an older one records the rest).
MARK_HELP="$(command -v cast >/dev/null 2>&1 && cast ship mark --help 2>/dev/null || true)"
if [[ "$MARK_HELP" == *--changes* ]]; then
    MARK_EXTRA+=(--via deploy.sh)
    [ -n "$CHANGES" ] && MARK_EXTRA+=(--changes "$CHANGES")
fi
# A deploy codecast asked for (dp-N, run by the line-deploy graph) is finished with the sha that actually went out.
[ -n "${CAST_DEPLOY_ID:-}" ] && MARK_EXTRA+=(--deploy "$CAST_DEPLOY_ID")
if [ -n "${CAST_SHIP:-}" ] && [ -z "${CAST_DEPLOY_ID:-}" ]; then
    # Under `cast ship checkout` the ship records this deploy after its push, with the sha it pushed (deploys.md DP11).
    echo "deploy marker left to the ship, which records it after the push" >&2
elif ! command -v cast >/dev/null 2>&1; then
    echo "warning: deploy marker skipped: cast is not on PATH" >&2
elif CAST_HTTP_TIMEOUT_MS=15000 cast ship mark --surface backend --sha "$SHA" ${MARK_EXTRA[@]+"${MARK_EXTRA[@]}"} $DRY_RUN; then
    :
else
    echo "warning: deploy marker for backend at ${SHA:0:7} not recorded; the deploy itself succeeded" >&2
fi
exit 0
