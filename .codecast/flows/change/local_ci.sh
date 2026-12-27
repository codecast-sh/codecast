# Local CI on the direct path (.codecast/flows/change.cast): CI's own checks (scripts/ci/local.ts), run on this machine
# on the change the round froze, beside Check and the review. Nothing lands red from here:
#   exit 0  green; or no verdict (a step hung or timed out, the run has no worktree here, the disk is short of room), carried on, since CI on main
#           judges the change once it lands; or back from a fix that changed nothing, when no test that failed is shown
#           to be the change's (scripts/ci/local-main-check.ts asks main's CI, then runs each failing file on main)
#           Or a red that is not the change's: each failing file runs again alone, on the change and on main, and passes
#           on the change (flaky under load), fails on main too, or runs out of time on main twice (not judged); the
#           output names and counts them (ct-113737)
#   exit 1  red: the session the change came from fixes it, and Local CI runs again; back from a fix that changed
#           nothing, red again when a failing test passes on main (ct-112846: the session's word no longer carries it),
#           while main is where that round ran it; on a newer main, or when that round was killed before its verdict,
#           Local CI runs again in full
# Land pushes the change rebased onto the newest main, so a change whose branch is behind runs in a scratch workspace
# holding exactly that tree. Run as committed, a branch cut before main fixed a red whole-tree guard (a ratchet) failed
# on main's old red, and its session spent its fix turns arguing the failure was not its own (ct-111729). Where the
# rebase conflicts, the change runs as committed and Land sends the conflict back. The flow is read as the default
# branch has it, so this applies to every branch at once; the script's own variables are braced, since the runner
# expands a bare $name from the run's context.
carry() { [ -z "$1" ] || echo "$1"; [ -z "$CAST_STATION_OUTCOME" ] || echo carried > "$CAST_STATION_OUTCOME"; exit 0; }
wt="$(cast ws path $worktree 2>/dev/null)"
{ [ -n "$wt" ] && cd "$wt"; } || carry "Local CI did not run: the run has no worktree on this machine. CI on main judges the change once it lands."
# Back from a fix that changed nothing, the last local-ci.json is the only record of that round, so it is read before
# the rm below; a red one's failing test files are judged against main. It counts only when it judged this change
# (local-ci.head): a round that waited out its slot never ran, and left an older round's results behind. The change
# is its patch (git patch-id of its diff from where it leaves main), never its commit: every round freezes the change
# again onto the newest main, a new commit each time, so a head never matched the last round's and an unchanged
# change ran Local CI in full every round, red on the same load-only timeouts until its fixes ran out (ct-114137).
change_head="$(git diff "$(git merge-base "origin/$default_branch" HEAD 2>/dev/null)" HEAD 2>/dev/null | git patch-id --stable | cut -d' ' -f1)"
# The same change on a newer main is not the same round, though: main may have fixed a file it failed then. So the
# round also records the main it ran on (local-ci.main), and a red from the check counts only on that main.
main_head="$(git rev-parse "origin/$default_branch" 2>/dev/null)"
# A round killed as it ran (out of memory, past the station's timeout) leaves its local-ci.head with no local-ci.json, or
# half of one: no test judged the change, so Local CI runs again in full. That is told here and not in the check, which
# is the change's own copy and may be older. A run that finished with no verdict wrote its file, and is still carried.
# The error is caught because `bun -e` exits 0 when code that uses require() throws (bun 1.3.14).
judged() { LAST="$run_dir/local-ci.json" bun -e 'let ok = false; try { ok = Array.isArray(JSON.parse(require("node:fs").readFileSync(process.env.LAST, "utf8")).failing) } catch {} process.exit(ok ? 0 : 1)' 2>/dev/null; }
if [ "$sent_back_from" = checks_fix ] && [ "$checks_fix.moved" = false ] && [ -n "${change_head}" ] \
  && [ "$(cat "$run_dir/local-ci.head" 2>/dev/null)" = "${change_head}" ] && judged; then
  [ -f scripts/ci/local-main-check.ts ] || carry "The fix changed nothing in the change, and its tree predates the check against main, so Local CI does not hold the change, and CI on main judges it once it lands."
  bun scripts/ci/local-main-check.ts --json "$run_dir/local-ci.json" --onto "origin/$default_branch" --scratch "localci-main-${wt##*/}-$(date -u +%m%d%H%M%S)" --task "$task_id" --until "$(( $(date +%s) + 2340 - SECONDS ))"
  checked=$?
  [ "${checked}" -eq 0 ] && carry ""
  [ "${checked}" -eq 1 ] && [ "$(cat "$run_dir/local-ci.main" 2>/dev/null)" = "${main_head}" ] && exit 1
  [ "${checked}" -eq 1 ] || carry "The check against main gave no verdict, so Local CI does not hold the change, and CI on main judges it once it lands."
  echo "Main moved since the round that found these failures, so Local CI runs again in full on the newest main."
fi
[ -f scripts/ci/local.ts ] || carry "Local CI did not run: this change's tree has no scripts/ci/local.ts. CI on main judges the change once it lands."
rm -f "$run_dir/local-ci.json"
echo "${change_head}" > "$run_dir/local-ci.head"
echo "${main_head}" > "$run_dir/local-ci.main"
base=$diff_base
onto="${base:-origin/$default_branch}"

# One scratch name per round, never one that exists, so all that bears it is this round's own. A tree a killed round
# left behind stays: nobody can say from here what it holds (ct-119985).
scratch="localci-${wt##*/}-$(date -u +%m%d%H%M%S)"
scratch_log="$run_dir/local-ci-tree.log"
scratch_made=""
scratch_head=""
# Removes this round's scratch and its branch, each only while it holds nothing that exists nowhere else: no file that
# is not committed, no commit but the change's rebased by this script, and a branch whose head origin or the change's
# own branch has. Looked at here and not only by cast ws destroy, since an older cast removes without looking. Moved
# back to the change's own commit first, the tree needs no --force. What stays is named.
drop_scratch() {
  cd "${wt}" || return 0
  [ -n "${scratch_made}" ] || return 0
  tree="$(cast ws path "${scratch}" 2>/dev/null)"
  kept=""
  if [ -n "${tree}" ] && [ -d "${tree}" ]; then
    if [ -n "$(git -C "${tree}" status --porcelain 2>&1)" ]; then kept="it holds files that are not committed"
    elif [ "$(git -C "${tree}" rev-parse HEAD 2>/dev/null)" != "${scratch_head}" ]; then kept="it holds a commit Local CI did not make"
    elif ! git -c core.hooksPath=/dev/null -C "${tree}" checkout -q --detach "${head_sha}" >> "${scratch_log}" 2>&1 \
      || ! cast ws destroy "${scratch}" >> "${scratch_log}" 2>&1; then kept="its removal was refused (${scratch_log})"
    fi
  fi
  [ -z "${kept}" ] || echo "Local CI left its scratch workspace ${scratch} in place: ${kept}."
  drop_scratch_branch
  return 0
}
drop_scratch_branch() {
  git show-ref -q --verify "refs/heads/codecast/${scratch}" || return 0
  if [ -n "$(git log -1 --format=%h "codecast/${scratch}" --not --remotes=origin "${head_sha}" 2>&1)" ]; then
    echo "Local CI left its scratch branch codecast/${scratch} in place: it holds a commit that is nowhere else."
    return 1
  fi
  git branch -D "codecast/${scratch}" >> "${scratch_log}" 2>&1
}
if ! git merge-base --is-ancestor "${onto}" HEAD 2>/dev/null; then
  head_sha="$(git rev-parse HEAD)"
  : > "${scratch_log}"
  # cast ws acquire attaches to a workspace of that name, so one that exists is another's and is not touched.
  acquired=1
  if [ -z "$(cast ws path "${scratch}" 2>/dev/null)" ] && ! git show-ref -q --verify "refs/heads/codecast/${scratch}"; then
    scratch_made=1
    cast ws acquire "${scratch}" --branch "codecast/${scratch}" --no-ports >> "${scratch_log}" 2>&1
    acquired=$?
  fi
  # Exit 3: the disk is short of room and refused the tree (diskFull.ts). Run as committed instead, the change would be
  # tested on its older base, on a disk that cannot hold the run either, so Local CI gives no verdict and says why.
  [ "${acquired}" -eq 3 ] && carry "Local CI did not run: $(grep -m1 -o 'no new worktree.*' "${scratch_log}"). CI on main judges the change once it lands."
  if [ "${acquired}" -eq 0 ] \
    && scratch_dir="$(cast ws path "${scratch}" 2>/dev/null)" && [ -n "${scratch_dir}" ] && cd "${scratch_dir}"; then
    scratch_head="$(git rev-parse HEAD)"
    trap drop_scratch EXIT
    trap 'exit 143' TERM INT
    # Detached at the change's head, the workspace branch goes at once; no hook of the repo runs on these moves.
    if git -c core.hooksPath=/dev/null checkout -q --detach "${head_sha}" >> "${scratch_log}" 2>&1 \
      && scratch_head="${head_sha}" && drop_scratch_branch \
      && git -c core.hooksPath=/dev/null rebase -q "${onto}" >> "${scratch_log}" 2>&1; then
      scratch_head="$(git rev-parse HEAD)"
      { bun install --frozen-lockfile || bun install; } >> "${scratch_log}" 2>&1
      echo "Local CI ran on this change rebased onto ${onto} ($(git rev-parse --short HEAD)), the tree Land pushes."
    else
      git -c core.hooksPath=/dev/null rebase --abort >> "${scratch_log}" 2>&1
      cd "${wt}" || exit 2
      drop_scratch
      trap - EXIT
      echo "Local CI ran on this change as committed, on its older base: it does not rebase cleanly onto ${onto}, so a failure ${onto} has fixed since can show here."
    fi
  else
    cd "${wt}" || exit 2
    drop_scratch
    echo "Local CI ran on this change as committed, on its older base: no scratch workspace could be made (${scratch_log}), so a failure ${onto} has fixed since can show here."
  fi
fi

# The station is killed at 40 minutes: a slow tree and install come off the run's 20, so its reds can still run again.
budget=$(( SECONDS < 900 ? 20 - SECONDS / 60 : 5 ))
bun scripts/ci/local.ts --no-typecheck --committed --base "${onto}" --budget "${budget}" --json "$run_dir/local-ci.json"
code=$?
[ "$code" -eq 1 ] && [ ! -s "$run_dir/local-ci.json" ] && code=2
# A tree that predates --tree would read the check as the one after an unchanged fix, which lets more through.
if [ "$code" -eq 1 ] && grep -q -- '"--tree"' scripts/ci/local-main-check.ts 2>/dev/null; then
  bun scripts/ci/local-main-check.ts --json "$run_dir/local-ci.json" --onto "origin/$default_branch" --scratch "localci-main-${wt##*/}-$(date -u +%m%d%H%M%S)" --task "$task_id" --tree "$(pwd)" --until "$(( $(date +%s) + 2340 - SECONDS ))"
  [ $? -eq 0 ] && carry ""
fi
[ "$code" -eq 2 ] && carry "Local CI did not finish (a step hung, timed out or crashed) and found no failing test, so the change goes on; CI judges it in full before it lands."
exit "$code"
