# Local CI on the direct path (.codecast/flows/change.cast): CI's own checks (scripts/ci/local.ts), run on this machine
# on exactly the change Check typechecked, before the reviewer reads it. Nothing lands red from here:
#   exit 0  green; or no verdict (a step hung or timed out, the run has no worktree here), carried on, since CI on main
#           judges the change once it lands; or back from a fix that changed nothing, which says what failed is main's
#   exit 1  red: the session the change came from fixes it (Fix Local CI), at most three times, and Local CI runs again
carry() { echo "$1"; [ -z "$CAST_STATION_OUTCOME" ] || echo carried > "$CAST_STATION_OUTCOME"; exit 0; }
if [ "$sent_back_from" = local_ci_fix ] && [ "$local_ci_fix.moved" = false ]; then
  carry "Fix Local CI changed nothing in the change: its session says what failed is not this change's, so the change goes on to review, and CI on main judges it once it lands."
fi
wt="$(cast ws path $worktree 2>/dev/null)"
{ [ -n "$wt" ] && cd "$wt"; } || carry "Local CI did not run: the run has no worktree on this machine. CI on main judges the change once it lands."
[ -f scripts/ci/local.ts ] || carry "Local CI did not run: this change's tree has no scripts/ci/local.ts. CI on main judges the change once it lands."
rm -f "$run_dir/local-ci.json"
base=$diff_base
bun scripts/ci/local.ts --no-typecheck --committed --base "${base:-origin/$default_branch}" --budget 20 --json "$run_dir/local-ci.json"
code=$?
[ "$code" -eq 1 ] && [ ! -s "$run_dir/local-ci.json" ] && code=2
[ "$code" -eq 2 ] && carry "Local CI gave no verdict (a step hung, timed out or crashed), so the change goes on; CI on main judges it once it lands."
exit "$code"
