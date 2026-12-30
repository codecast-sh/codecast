# CI on the direct path (.codecast/flows/change.cast): the round's commit goes to codecast's CI pool as a landing run,
# after its one review. The pool runs all of ci.yml, typecheck included, in about four minutes on hosts of its own, so no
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
# The station ends at 20 minutes, which would stop the run as untested. Two changes ended so on 2026-12-29, waiting on a
# CI job that hung: the wait ends first, and Land, which asks CI itself, takes the change.
ends=$(($(date +%s) + 1140))
judge() {
  left=$((ends - $(date +%s)))
  [ "$left" -gt 0 ] || return 142
  perl -e 'alarm shift; exec @ARGV' "$left" bun packages/cli/src/index.ts ci judge HEAD --base "origin/$default_branch" --run "$run_id"
}
judge
code=$?
# A machine short of memory ends small processes (earlyoom), this wait among them, while the pool goes on testing: on
# 2026-12-30 that stopped a change whose CI was running. The wait is taken up again once, on the run already asked for.
case "$code" in 137|143) echo "This machine ended the wait for CI; it is taken up again."; judge; code=$? ;; esac
case "$code" in 137|143) carry "This machine ended the wait for CI twice." ;; esac
[ "$code" -eq 142 ] && carry "CI gave no verdict within 19 minutes."
[ "$code" -eq 3 ] && carry "CI gave no verdict on the change."
[ "$code" -eq 0 ] && rm -f "$run_dir/rebase-unchecked"
exit "$code"
