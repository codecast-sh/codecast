# CI on the direct path (.codecast/flows/change.cast): the round's commit goes to codecast's CI pool as a landing run,
# after its one review. The pool runs all of ci.yml, typecheck included, in about six minutes on hosts of its own, so no
# round waits for room on the machine the run is on. Land takes this pass when main has not moved, and runs CI on the
# new tree when it has, so nothing lands on this verdict alone.
#   exit 0  green; or no verdict (`carried`) with the landing gate on: Land asks the pool itself
#   exit 1  red: what failed goes to the session
#   exit 4  no verdict, and the landing gate is off or could not be read: nothing else would test it, so the run stops
# The cast it runs is the change's own tree's, as every script here is.
# A carried change is marked as the Rebase station marks one it did not check (landSplit.ts UNCHECKED_FILE), naming the
# repository whose gate was read: should the gate go off before Land, Land sends the change back to be checked.
carry() {
  gate="$(cast ci gate --json 2>/dev/null)"
  repository="$(printf '%s\n' "$gate" | sed -n 's/.*"repository": "\([^"]*\)".*/\1/p')"
  { printf '%s\n' "$gate" | grep -q '"on": true' && [ -n "$repository" ] && printf '%s' "$repository" > "$run_dir/rebase-unchecked"; } || {
    echo "$1 Land would not test it either: the landing gate is off, or could not be read."
    exit 4
  }
  echo "$1 Land asks CI again before anything lands."
  [ -z "$CAST_STATION_OUTCOME" ] || echo carried > "$CAST_STATION_OUTCOME"
  exit 0
}
wt="$(cast ws path $worktree 2>/dev/null)"
{ [ -n "$wt" ] && cd "$wt"; } || carry "CI did not run: the run has no worktree on this machine."
grep -q 'command("judge")' packages/cli/src/ciCommand.ts 2>/dev/null || carry "CI did not run here: this change's tree predates cast ci judge."
# The station ends at 75 minutes, which would stop the run as untested. Two changes ended so on 2026-12-29, waiting on a
# CI job that hung: the wait ends first (checkCi.ts: an hour for a host, 7 minutes more for a run it started), and Land,
# which asks CI itself, takes the change.
# Killed from outside is no answer either: a machine short of memory killed the wait of two changes on 2026-12-30, and
# both stopped as untested though CI had passed one. CI runs elsewhere and keeps its verdict, so it is asked again.
ends=$(($(date +%s) + 4260))
for try in 1 2 3; do
  perl -e 'alarm shift; exec @ARGV' "$((ends - $(date +%s)))" bun packages/cli/src/index.ts ci judge HEAD --base "origin/$default_branch" --run "$run_id"
  code=$?
  case "$code" in 137|143) echo "The wait for CI was killed on this machine (exit $code)."; [ "$try" -eq 3 ] || sleep 60 ;; *) break ;; esac
done
case "$code" in 137|143) carry "CI's answer was not read." ;; esac
[ "$code" -eq 142 ] && carry "CI gave no verdict within 71 minutes."
[ "$code" -eq 3 ] && carry "CI gave no verdict on the change."
[ "$code" -eq 0 ] && rm -f "$run_dir/rebase-unchecked"
exit "$code"
