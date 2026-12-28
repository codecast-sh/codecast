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
# Local CI's scratch workspaces: one name per change and kind, numbered when it is taken, so a machine that keeps every
# workspace holds one of each and not one per round (ct-120026). One left in place is used again only by the rule in
# open_scratch. Nothing here uses --force.
scratch=""
scratch_at=""
scratch_reuse=""
scratch_lock=""
scratch_made=""
tree=""
scratch_log="$run_dir/local-ci-tree.log"
# Kept beside the repository and not in the scratch: the commit Local CI left each one at, and who uses it now.
scratch_records="$(git rev-parse --path-format=absolute --git-common-dir)/codecast/local-ci-scratch"
# Whether a copy may go is the rule in packages/cli/src/workspace/ownCopy.ts: a run removes only one it made itself, with
# nothing in it that cannot be built again, and none on a machine kept for records. On a machine whose hold refuses cast ws
# destroy, the same file removes the run's own copy where it may. Read from the default branch, as this script is: the
# change's tree may be older.
# The run and not its folder, which a later run of the same task uses again.
own_run="$run_id"
run_branch="$(git symbolic-ref -q --short HEAD)"
own_file="$run_dir/ownCopy.ts"
if git show "origin/$default_branch:packages/cli/src/workspace/ownCopy.ts" > "${own_file}.$$" 2>/dev/null; then mv -f "${own_file}.$$" "${own_file}"
else rm -f "${own_file}.$$" "${own_file}"; fi
own_copy() {
  own_verb="$1"
  shift
  [ -s "${own_file}" ] || { echo "main has no rule for it yet"; return 1; }
  (cd / && bun "${own_file}" "${own_verb}" --record "${scratch_records}/${scratch}.run" "$@")
}
record_scratch() { git -C "${tree}" rev-parse HEAD > "${scratch_records}/${scratch}.head"; }
# Moves a scratch from an earlier round through the commits given. git writes over a file it ignores without a word when
# the commit has one of that name, so it is told not to: such a scratch is left alone.
move_scratch() {
  for at in "$@"; do
    git -c core.hooksPath=/dev/null -C "${tree}" checkout -q --detach --no-overwrite-ignore "${at}" >> "${scratch_log}" 2>&1 || return 1
    record_scratch
  done
}
# Makes one as the station, not as an agent whose environment the run was started in: cast writes the session it finds
# there into the workspace's record, and a copy a session worked in is not the run's to remove.
make_scratch() {
  env -u CLAUDE_CODE_SESSION_ID -u CODEX_THREAD_ID -u CODEX_SESSION_ID -u GROK_SESSION_ID -u ANTIGRAVITY_CONVERSATION_ID \
    -u CODECAST_SESSION_ID -u CODECAST_MANAGED_SESSION cast ws acquire "$@"
}
# One round at a time uses a name. A round that was killed leaves its lock behind; the next takes it over once that
# process is gone, and only one can, since making a folder succeeds once.
lock_scratch() {
  mkdir -p "${scratch_records}"
  scratch_lock="${scratch_records}/${scratch}.lock"
  if ! mkdir "${scratch_lock}" 2>/dev/null; then
    owner="$(cat "${scratch_lock}/pid" 2>/dev/null)"
    if [ -z "${owner}" ] || ps -p "${owner}" >/dev/null 2>&1 || ! mkdir "${scratch_lock}/after-${owner}" 2>/dev/null \
      || [ "$(cat "${scratch_lock}/pid" 2>/dev/null)" != "${owner}" ]; then scratch_lock=""; return 1; fi
  fi
  echo "$$" > "${scratch_lock}/pid"
}
unlock_scratch() { [ -z "${scratch_lock}" ] || rm -r "${scratch_lock}"; scratch_lock=""; }
# Whether a process has its working folder in the tree: a killed round's test may still write there. True too when the
# processes cannot be read.
tree_in_use() {
  real="$(cd "${tree}" && pwd -P)"
  if [ -d /proc/self/cwd ]; then readlink /proc/[0-9]*/cwd 2>/dev/null
  else lsof -w -a -d cwd -Fn 2>/dev/null | sed -n 's/^n//p'; fi | {
    read_any=""
    while IFS= read -r at; do
      read_any=1
      if [ "${at}" = "${real}" ] || [ "${at#"${real}/"}" != "${at}" ]; then exit 0; fi
    done
    [ -z "${read_any}" ]
  }
}
# open_scratch <name> <commit> [the commit it will be rebased onto]: a workspace with that commit checked out, off any
# branch: the first of <name>, <name>-2, <name>-3 that does not exist, or that Local CI left clean at the commit it recorded with
# nobody at work in it. Any other is left alone and named: nobody can say from here what it holds. A name is free only
# where cast says there is no such workspace, and one is this round's only where cast says it made it: acquire attaches
# to one that exists. Returns 3 when the disk is short of room, 1 when there is none.
open_scratch() {
  base="$1"
  scratch_at="$2"
  later="${3:-}"
  for n in "" -2 -3; do
    scratch="${base}${n}"
    scratch_reuse=""
    lock_scratch || { echo "Local CI left ${scratch} alone: another round uses it."; continue; }
    if tree="$(cast ws path "${scratch}" 2>/dev/null)"; then
      if [ -z "${tree}" ] || [ ! -d "${tree}" ]; then why="cast names no folder for it"
      elif [ -n "$(git -C "${tree}" status --porcelain 2>&1)" ]; then why="it holds files that are not committed"
      elif ! [ -s "${scratch_records}/${scratch}.head" ]; then why="Local CI has no record of it"
      elif [ "$(git -C "${tree}" rev-parse HEAD 2>/dev/null)" != "$(cat "${scratch_records}/${scratch}.head")" ]; then why="it is not at the commit Local CI left it at"
      elif tree_in_use; then why="a process still works in it"
      elif ! move_scratch ${later:+"${later}"} "${scratch_at}"; then why="git could not move it (${scratch_log})"
      else
        scratch_reuse=1
        scratch_made=1
        return 0
      fi
    elif ! cast ws path "${scratch}" 2>&1 | grep -qF "Workspace '${scratch}' not found"; then why="cast could not say whether it exists"
    # Made here and only where there is none, so that it is this round's: acquire takes over one that exists.
    elif ! git update-ref "refs/heads/codecast/${scratch}" "${scratch_at}" "0000000000000000000000000000000000000000" 2>> "${scratch_log}"; then why="its branch exists"
    else
      # Made from the manifest alone, so none of the checkout's env files or notes are copied into it: CI has none either,
      # and a copy that holds them is not Local CI's to remove.
      inputs="${scratch_records}/${scratch}.input"
      mkdir -p "${inputs}/.codecast"
      git show "${scratch_at}:.codecast/workspace.toml" > "${inputs}/.codecast/workspace.toml" 2>/dev/null || { forget_inputs; inputs=""; }
      made="$(make_scratch "${scratch}" --branch "codecast/${scratch}" --no-ports ${inputs:+--input-root "${inputs}"} 2>&1)"
      acquired=$?
      printf '%s\n' "${made}" >> "${scratch_log}"
      # Nothing was made with it, so it goes again, as long as nobody moved it or has it checked out.
      if ! printf '%s\n' "${made}" | grep -qxE "(created|attached): ${scratch}" \
        && trees="$(git worktree list --porcelain)" && ! printf '%s\n' "${trees}" | grep -qxF "branch refs/heads/codecast/${scratch}"; then
        git update-ref -d "refs/heads/codecast/${scratch}" "${scratch_at}" 2>> "${scratch_log}"
      fi
      [ "${acquired}" -eq 3 ] && return 3
      if printf '%s\n' "${made}" | grep -qxF "attached: ${scratch}"; then why="somebody else made it meanwhile"
      else
        printf '%s\n' "${made}" | grep -qxF "created: ${scratch}" || return 1
        tree="$(cast ws path "${scratch}" 2>/dev/null)" && [ -d "${tree}" ] || return 1
        scratch_made=1
        record_scratch
        own_copy mark --run "${own_run}" --tree "${tree}" --branch "codecast/${scratch}" ${run_branch:+--run-branch "${run_branch}"} >> "${scratch_log}" 2>&1
        [ "${acquired}" -eq 0 ] || return 1
        git -c core.hooksPath=/dev/null -C "${tree}" checkout -q --detach "${scratch_at}" >> "${scratch_log}" 2>&1 || return 1
        record_scratch
        return 0
      fi
    fi
    echo "Local CI left its scratch workspace ${scratch} alone: ${why}."
    unlock_scratch
  done
  scratch=""
  return 1
}
# Brings the packages of a scratch that was moved to its commit, and proves it: tests on the packages of another commit
# let a red change through, or fail on main too. The repository's own install step runs (cast ws install, which waits until
# it is done), since a plain bun install can keep an older copy of a file: package (@platform); then each copy is
# compared with its folder, whatever the install did.
refresh_packages() {
  (cd "${tree}" && cast ws install) >> "${scratch_log}" 2>&1 || return 1
  [ -f "${tree}/bun.lock" ] || return 0
  grep -oE '"[^" ]+@file:[^"]+"' "${tree}/bun.lock" | tr -d '"' | sort -u | while IFS= read -r dep; do
    name="${dep%%@file:*}"
    found=""
    for copy in "${tree}"/node_modules/.bun/"${name//\//+}"@file+*/node_modules/"${name}"; do
      [ -d "${copy}" ] || continue
      found=1
      diff -rq -x node_modules "${tree}/${dep#*@file:}" "${copy}" >> "${scratch_log}" 2>&1 || exit 1
    done
    [ -n "${found}" ] || { echo "no copy of ${dep}" >> "${scratch_log}"; exit 1; }
  done
}
# Removes this round's scratch only while it holds nothing that exists nowhere else: no file that is not committed, no
# commit but the ones this script made. Looked at here and not only by cast ws destroy, since an older cast removes
# without looking. The run's own rule is asked first, on every machine (ct-120471) and on the copy as the run left it: cast
# ws destroy does not ask whose copy it is, and only warns about files git ignores. Then, moved back to the commit it was
# opened at, which origin or the change's own branch has, it needs no --force. Its branch goes only once the scratch is
# gone. Where a hold on the machine refuses the removal, the rule decides on that too; if it keeps the copy, both stay
# and the next round uses them again. What stays is named.
forget_inputs() {
  rm -f "${scratch_records}/${scratch}.head" "${scratch_records}/${scratch}.input/.codecast/workspace.toml"
  rmdir "${scratch_records}/${scratch}.input/.codecast" "${scratch_records}/${scratch}.input" 2>/dev/null
}
forget_scratch() { forget_inputs; rm -f "${scratch_records}/${scratch}.run"; }
drop_scratch() {
  cd "${wt}" || return 0
  [ -n "${scratch_made}" ] || return 0
  scratch_made=""
  last="$(git -C "${tree}" rev-parse HEAD 2>/dev/null)"
  if [ -n "$(git -C "${tree}" status --porcelain 2>&1)" ]; then kept="it holds files that are not committed"
  elif [ "${last}" != "$(cat "${scratch_records}/${scratch}.head" 2>/dev/null)" ]; then kept="it holds a commit Local CI did not make"
  elif ! own="$(own_copy check --run "${own_run}" 2>> "${scratch_log}")" || [ "${own}" != "may go" ]; then
    kept="the run may not remove it itself: ${own:-its rule gave no answer (${scratch_log})}"
  elif ! git -c core.hooksPath=/dev/null -C "${tree}" checkout -q --detach "${scratch_at}" >> "${scratch_log}" 2>&1; then kept="its removal was refused (${scratch_log})"
  else
    record_scratch
    kept=""
    if ! refused="$(cast ws destroy "${scratch}" 2>&1)"; then
      printf '%s\n' "${refused}" >> "${scratch_log}"
      kept="its removal was refused (${scratch_log})"
      # Refused by the machine's hold, which cast asks before anything else: the run's own rule decides, on the copy as
      # the run left it.
      if [ -z "${stopped}" ] && printf '%s\n' "${refused}" | grep -qF "${scratch} is kept: on this host's never-touch list" \
        && git -c core.hooksPath=/dev/null -C "${tree}" checkout -q --detach "${last}" >> "${scratch_log}" 2>&1; then
        # Without its record no later round uses this copy again, so one whose removal is killed halfway is left alone.
        rm -f "${scratch_records}/${scratch}.head"
        own="$(own_copy remove --run "${own_run}" 2>&1)"
        removed=$?
        if [ "${removed}" -eq 0 ] || [ "${removed}" -eq 3 ]; then
          echo "${own}" | tee -a "${scratch_log}"
          # The marker is the rule's to put away: where that failed, its line says so.
          [ "${removed}" -eq 3 ] || forget_inputs
          return 0
        fi
        if [ "${removed}" -eq 1 ]; then
          record_scratch
          kept="${kept}, and the run may not remove it itself: ${own}"
        else kept="${kept}, and the run's own removal was cut short (exit ${removed}), so no round uses it again"; fi
      fi
    fi
  fi
  if [ -n "${kept}" ]; then echo "Local CI left its scratch workspace ${scratch} in place: ${kept}."; return 0; fi
  forget_scratch
  git show-ref -q --verify "refs/heads/codecast/${scratch}" || return 0
  if [ -n "$(git log -1 --format=%h "codecast/${scratch}" --not --remotes=origin "${scratch_at}" 2>&1)" ]; then
    echo "Local CI left its scratch branch codecast/${scratch} in place: it holds a commit that is nowhere else."
  else git branch -D "codecast/${scratch}" >> "${scratch_log}" 2>&1; fi
}
trap 'drop_scratch; unlock_scratch' EXIT
# A stopped station has seconds left, too few to remove a copy whole, so the run's own removal is left out then.
stopped=""
trap 'stopped=1; exit 143' TERM INT
# main_check [more for the check]: whose the failing files are, run alone on main in a scratch of their own. In a shell
# of its own, so this round's own scratch and lock stay as they are.
main_check() (
  scratch_lock=""
  scratch_made=""
  trap 'drop_scratch; unlock_scratch' EXIT
  trap 'stopped=1; exit 143' TERM INT
  here="$(pwd)"
  main_at="$(git rev-parse "origin/$default_branch")"
  # Everything in this copy is main's, so the run's branch says nothing about it.
  run_branch=""
  cd "${wt}" || exit 2
  open_scratch "local-main-${wt##*/}" "${main_at}"
  opened=$?
  cd "${here}" || exit 2
  problem=""
  if [ "${opened}" -eq 3 ]; then problem="the disk is short of room for a scratch workspace"
  elif [ "${opened}" -ne 0 ]; then problem="no scratch workspace could be made at main (${scratch_log})"
  elif [ -n "${scratch_reuse}" ]; then
    echo "The check against main uses its scratch workspace ${scratch} again, with what git ignores there from an earlier round."
    if ! refresh_packages; then
      problem="the packages of its scratch workspace ${scratch} could not be brought to main's (${scratch_log})"
    fi
  fi
  if [ -n "${problem}" ]; then set -- --main-problem "${problem}" "$@"; else set -- --main-tree "${tree}" "$@"; fi
  bun scripts/ci/local-main-check.ts --json "$run_dir/local-ci.json" --onto "${main_at}" --task "$task_id" "$@" --until "$(( $(date +%s) + 2340 - SECONDS ))"
)
if [ "$sent_back_from" = checks_fix ] && [ "$checks_fix.moved" = false ] && [ -n "${change_head}" ] \
  && [ "$(cat "$run_dir/local-ci.head" 2>/dev/null)" = "${change_head}" ] && judged; then
  grep -q -- '"--main-tree"' scripts/ci/local-main-check.ts 2>/dev/null || carry "The fix changed nothing in the change, and its tree predates the check against main, so Local CI does not hold the change, and CI on main judges it once it lands."
  main_check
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

# The commits the rebase made in the scratch, and none the change already had.
note_rebased() { own_copy made --run "${own_run}" $(git rev-list "${onto}..HEAD" --not "${head_sha}") >> "${scratch_log}" 2>&1; }

if ! git merge-base --is-ancestor "${onto}" HEAD 2>/dev/null; then
  head_sha="$(git rev-parse HEAD)"
  : > "${scratch_log}"
  open_scratch "local-ci-${wt##*/}" "${head_sha}" "${onto}"
  opened=$?
  # Exit 3: the disk is short of room and refused the tree (diskFull.ts). Run as committed instead, the change would be
  # tested on its older base, on a disk that cannot hold the run either, so Local CI gives no verdict and says why.
  [ "${opened}" -eq 3 ] && carry "Local CI did not run: $(grep -m1 -o 'no new worktree.*' "${scratch_log}"). CI on main judges the change once it lands."
  older=""
  if [ "${opened}" -ne 0 ] || ! cd "${tree}"; then older="no scratch workspace could be made (${scratch_log})"
  # No hook of the repo runs on these moves.
  elif ! git -c core.hooksPath=/dev/null rebase -q "${onto}" >> "${scratch_log}" 2>&1; then
    note_rebased
    git -c core.hooksPath=/dev/null rebase --abort >> "${scratch_log}" 2>&1
    older="it does not rebase cleanly onto ${onto}"
  else
    record_scratch
    note_rebased
    if ! refresh_packages; then
      older="the packages of its scratch workspace ${scratch} could not be brought to its commit (${scratch_log})"
    fi
  fi
  if [ -z "${older}" ]; then
    echo "Local CI ran on this change rebased onto ${onto} ($(git rev-parse --short HEAD)), the tree Land pushes."
    [ -z "${scratch_reuse}" ] || echo "It used its scratch workspace ${scratch} again, with what git ignores there from an earlier round."
  else
    cd "${wt}" || exit 2
    drop_scratch
    echo "Local CI ran on this change as committed, on its older base: ${older}, so a failure ${onto} has fixed since can show here."
  fi
fi

# The station is killed at 40 minutes: a slow tree and install come off the run's 20, so its reds can still run again.
budget=$(( SECONDS < 900 ? 20 - SECONDS / 60 : 5 ))
bun scripts/ci/local.ts --no-typecheck --committed --base "${onto}" --budget "${budget}" --json "$run_dir/local-ci.json"
code=$?
[ "$code" -eq 1 ] && [ ! -s "$run_dir/local-ci.json" ] && code=2
# A check that predates --main-tree would make a scratch of its own and remove it by force, so the red stands.
if [ "$code" -eq 1 ] && grep -q -- '"--main-tree"' scripts/ci/local-main-check.ts 2>/dev/null; then
  main_check --tree "$(pwd)" && carry ""
fi
[ "$code" -eq 2 ] && carry "Local CI did not finish (a step hung, timed out or crashed) and found no failing test, so the change goes on; CI judges it in full before it lands."
exit "$code"
