# The rebase station (the-line.md L12): a card waits hours for its answer and
# the default branch moves under it, so a Ship answer first puts the branch on
# the default branch as the remote has it and runs the project's check on what
# that makes. A failed run resumed onto the default branch (cast workflow
# resume --onto-main) runs it too, with the check left to the station it
# resumes at. Prints {"rebased", "landed", "why"}.
#   exit 0: on the default branch and checked, or nothing of the change is left
#           on the branch because it is already there (landed: true, the run
#           goes to watch rather than shipping it twice)
#   exit 1: the rebase conflicted, git refused to start it (a lock, a dirty
#           index), or the check failed on the rebased
#           branch; what happened goes on the change and the run goes back to
#           implement, or stops where the flow has no implement
#   exit 2: no worktree here, the default branch could not be fetched, the
#           rebased branch could not be pushed, or no machine could run the
#           check (its exit 2, LP4, or the workspace's install it needs after
#           the rebase failed) and nothing else judges it; ship decides on
#           the branch as it is
# A check no machine could run is not a failed check. Where the repository
# lands only what its CI pool passed (`cast ci gate` on), the rebased branch
# goes on with exit 0 and the landing CI judges it; with the gate on the check
# does not run here at all, since that CI typechecks the tree that lands.
target=$default_branch
br=$branch
dir=$run_dir
mkdir -p "$dir"
# merge.json is written only once the change is found on the default branch (here when it already is, else by ship),
# and the deploy clock is for the commit it names.
rm -f "$dir/merge.json" "$dir/deploy-clock.json"
clean() { printf '%s' "$1" | tr -d '\000-\037\\"'; }
answer() { printf '{"rebased": %s, "landed": %s, "why": "%s"}\n' "$1" "$2" "$(clean "$3")"; }

wt="$(cast ws path $worktree 2>/dev/null)"
if [ -z "$wt" ] || ! cd "$wt" 2>/dev/null; then
  answer false false "the run's worktree $worktree is not on this machine"
  exit 2
fi

if ! git fetch -q origin "$target"; then
  answer false false "git fetch origin $target failed"
  exit 2
fi
upstream="origin/$target"
was="$(git rev-parse HEAD)"
# The files the change touched since it forked from the default branch.
fork="$(git merge-base "$was" "$upstream")"
touched=()
while IFS= read -r f; do touched+=("$f"); done < <(git diff --name-only --no-renames "$fork" "$was")

# An untracked file the default branch has since begun to track blocks the
# checkout (git refuses to overwrite it). A worktree starts with copies of the
# main tree's untracked agent files, which is how one usually gets there, but
# it may be work the agent wrote too. Each moves into this attempt's folder in
# the run's directory so the rebase can go on, and back into the worktree on
# every path that leaves the branch as it was.
aside=()
back="$dir/aside/$(date +%Y%m%d-%H%M%S)"
while IFS= read -r f; do aside+=("$f"); done < <(comm -12 <(git -c core.quotePath=off ls-files --others --exclude-standard | sort) <(git -c core.quotePath=off ls-tree -r --name-only "$upstream" | sort))
for f in "${aside[@]}"; do mkdir -p "$back/$(dirname "$f")" && mv "$f" "$back/$f"; done
restore() { for f in "${aside[@]}"; do mkdir -p "$(dirname "$f")" && mv "$back/$f" "$f"; done; }
# The workspace's own install step, when what an install reads changed between $1 and HEAD (`cast ws install --since`;
# a cast older than that verb reads it as unknown and skips it, as before), its output in $2. What it rewrote in
# tracked files (an unfrozen fallback rewriting the lockfile) is kept in ${2}.diff and taken back out, so the tree holds
# only its commits and `git reset --keep` still works. Sets installed=1 when it ran; returns the install's exit code.
installed=0
install_since() {
  local before code=0 rewrote=()
  # An unknown verb's --help prints the ws group's help and exits 0, so the probe reads the verb's own --since.
  cast ws install --help 2>&1 | grep -q -- --since || return 0
  before="$(git diff --name-only HEAD)"
  cast ws install --since "$1" > "$2" 2>&1 || code=$?
  [ "$code" = 0 ] && tail -n 1 "$2" | grep -q '^installed' && installed=1
  while IFS= read -r f; do [ -n "$f" ] && rewrote+=("$f"); done < <(comm -13 <(printf '%s\n' "$before" | sort) <(git diff --name-only HEAD | sort))
  if [ "${#rewrote[@]}" -gt 0 ]; then
    git diff --binary HEAD -- "${rewrote[@]}" > "${2}.diff"
    git apply --binary -R "${2}.diff"
    # The file now reads as HEAD has it but carries a new mtime, and `reset --keep` trusts the index's stat data.
    git update-index -q --refresh > /dev/null
  fi
  return "$code"
}
# The branch went back to where it was after the rebase's install: install for it again, so the next check there does
# not read the new base's dependencies. Best effort: what it said is in the run's directory.
deps_back() { [ "$installed" = 1 ] && install_since "$upstream" "$dir/rebase-install-back.log"; return 0; }
[ "${#aside[@]}" -eq 0 ] || cast flow note "Moved ${#aside[@]} untracked file(s) that $upstream tracks out of the run's worktree, into $back, so the rebase could check $upstream out; they go back if the branch stays as it was: ${aside[*]}" -t progress > /dev/null

# A git killed mid-write leaves an index.lock that nobody holds, and the rebase then cannot start: `cast ws free-index`
# removes one that is stale, and the rebase runs once more. One in use stays, and the refusal is reported below.
start_rebase() { git rebase --autostash "$upstream" > "$dir/rebase.log" 2>&1; }
if ! start_rebase && ! { grep -q 'index\.lock' "$dir/rebase.log" && cast ws free-index "$dir/rebase.log" > /dev/null 2>&1 && start_rebase; }; then
  conflicted=()
  while IFS= read -r f; do conflicted+=("$f"); done < <(git diff --name-only --diff-filter=U | head -20)
  git rebase --abort > /dev/null 2>&1
  restore
  said="$(tail -n 5 "$dir/rebase.log" | tr '\n' ' ')"
  if [ "${#conflicted[@]}" -eq 0 ]; then
    # No file conflicted: git refused before replaying anything (a lock, a
    # dirty index), so it is no conflict to resolve. Git's own first
    # complaint says what to fix.
    why="$(grep -m 1 -E '^(error|fatal):' "$dir/rebase.log" | sed -E 's/^(error|fatal): //')"
    [ -n "$why" ] || why="$said"
    cast flow note "Rebasing $br onto $upstream could not start, so nothing of the change was tried and the branch is as it was. Git said: $(tr '\n' ' ' < "$dir/rebase.log") Fix that in the run's worktree $worktree; the rebase then has to run again." -t review > /dev/null
    answer false false "rebase could not start: $why"
    exit 1
  fi
  # The default branch changed these files after the branch forked, and one of
  # those commits may already carry the change, reworked after review (the
  # shared tree is committed while a change waits for its answer). Which side
  # holds what is for whoever resolves it to read, so the note names the
  # commits and asks to keep both sides, never to overwrite the default branch.
  where=""
  for f in "${conflicted[@]}"; do
    where="$where${where:+; }$f: $(git log --format='%h %s' "$fork..$upstream" -- "$f" | head -5 | awk 'NR > 1 { printf ", " } { printf "%s", $0 }')"
  done
  names="${conflicted[*]}"
  cast flow note "Rebasing $br onto $upstream conflicted${names:+ in $names}. The branch is as it was before the rebase. $upstream changed those files after the branch forked ($where), and one of those commits may already carry part or all of this change, reworked after review. Rebase onto $upstream keeping both sides: drop the branch's side of a hunk only where $upstream already holds it, and never overwrite $upstream's own edits. Say what $upstream already had. Then run the check and hand off again. Git said: $said" -t review > /dev/null
  answer false false "rebase onto $upstream conflicted${names:+ in $names} ($where)"
  exit 1
fi

if [ "$(git rev-list --count "$upstream..HEAD")" = 0 ]; then
  # Every commit of the change is already on the default branch: it landed
  # another way (git drops a commit whose patch is already upstream). Where:
  # the first commit after the fork whose every file the change touched reads
  # as the change left it, which finds a hand landing that carried more too.
  landed="$([ "${#touched[@]}" -gt 0 ] && git log --reverse --format=%H "$fork..$upstream" -- "${touched[@]}" | while read -r c; do
    same=1
    for f in "${touched[@]}"; do [ "$(git rev-parse -q --verify "$c:$f")" = "$(git rev-parse -q --verify "$was:$f")" ] || { same=0; break; }; done
    [ "$same" = 1 ] && { echo "$c"; break; }
  done)"
  # Nothing left to replay proves the change landed only when the change was here to replay. A worktree with no commit
  # of its own (made again, or reset onto the default branch) has nothing to replay either, while the branch on the
  # remote may still hold the change: that is not on the default branch, so it goes back rather than to watch. A
  # worktree that had commits had them dropped by the rebase because their patches are upstream (cherry-picked,
  # squashed), so it is landed. The branch is read the way the rebase read the worktree, by patch.
  tip=""
  [ "$fork" = "$was" ] && git fetch -q origin "+refs/heads/$br:refs/remotes/origin/$br" 2>/dev/null && tip="$(git rev-parse -q --verify "refs/remotes/origin/$br")"
  if [ -z "$landed" ] && [ -n "$tip" ] && git cherry "$upstream" "$tip" | grep -q '^+'; then
    git reset -q --keep "$was"
    restore
    cast flow note "The run's worktree $worktree does not hold the change: it has no commit that is not already on $upstream, but $br on origin (${tip:0:10}) has commits $upstream lacks. Nothing was landed. Put the branch back in the worktree (git reset --keep origin/$br there) and run Land again." -t review > /dev/null
    answer false false "the run's worktree does not hold the change: origin/$br at ${tip:0:10} is not on $upstream"
    exit 1
  fi
  # The commit that carries it goes where Deploy starts from, and on the run as its merge, as Land would have done.
  # Where the change started: what Land read before landing it ($run_dir/since), else the commit the run froze the
  # change on (change.json's base), else the fork here unless that is the branch's own tip (after a fast-forward it is,
  # and a branch with no commit of its own sits there too). With none of them nothing says this tip is the change, so
  # no merge.json is written and Deploy says nothing was merged.
  since="$(cat "$dir/since" 2>/dev/null)"
  [ -n "$since" ] || since="$(sed -n 's/^ *"base": *"\([0-9a-f]*\)".*/\1/p' "$dir/change.json" 2>/dev/null | head -n 1)"
  [ -n "$since" ] || { [ "$fork" != "$was" ] && since="$fork"; }
  [ -n "$since" ] && cast flow landed --branch "$was" --as "$br" --base "$target" --files "$change_files" --since "$since" --out "$dir/merge.json" --run "$run_id" > /dev/null 2>&1
  cast flow note "Already on $target${landed:+ as ${landed:0:10}}: nothing of $br is left to ship, so the flow goes on to watch." -t progress > /dev/null
  answer true true "already on $upstream${landed:+ as ${landed:0:10}}"
  exit 0
fi

# A change that sets back what the default branch changed recently rebases clean, and Land refuses it at its turn. Said
# here it costs no wait in line, and it goes to the change's session: rebasing again would only make the same tree. A
# cast without the verb exits otherwise, and Land still looks.
undoes="$(cast flow set-back --branch "$br" --base "$target" 2>/dev/null)"
if [ $? = 5 ] && [ -n "$undoes" ]; then
  git reset -q --keep "$was"
  restore
  cast flow note "Not rebased: $undoes. The branch is as it was." -t review > /dev/null
  answer false false "$undoes"
  exit 1
fi

# Where a rebase skipped the check because the landing gate was on, it leaves $dir/rebase-unchecked naming the
# repository whose gate it read (landSplit.ts UNCHECKED_FILE): Land, finding the gate off by then, sends the change
# back here, and the check runs even when the base has not moved again. A check that passes takes it away, and so
# does one no machine could run: the run then goes on as any gate-off run with no machine does.
unchecked="$dir/rebase-unchecked"
# A flow that ships straight to the default branch may leave out its Check, since Land tests the change (codecast's own
# does). Nothing has judged such a change yet, so with the gate on it carries the mark whether or not the base moved,
# and with the gate off the check runs here. No machine to run it leaves an empty mark, on which Land refuses.
reviewed="$direct_review.outcome" verified="$direct_check__verify.outcome" unseen=""
[ "$reviewed" = success ] && [ "$verified" != success ] && unseen=1
if [ "$(git rev-parse HEAD)" != "$was" ] || [ -f "$unchecked" ] || [ -n "$unseen" ]; then
  # The base moved: the approved change is checked again on what it now sits on.
  # A tree installed on the old base is stale when the rebase changed what an
  # install reads (the lockfiles, or a file: dependency's folder, which bun
  # copies and never refreshes on its own: 65 type errors nobody wrote,
  # ct-113611), so the workspace's own install runs again before the check.
  # An install that fails leaves nothing judged here.
  cmd=$line.commands.check
  checked=0
  : > "$dir/rebase-check.log"
  gate=0
  gateread="$(cast ci gate --json 2>/dev/null)"
  printf '%s' "$gateread" | grep -Eq '"on": *true' && gate=1
  unjudged=""
  # The install runs either way: the run's worktree is where an agent fixes a red landing CI, on this new base.
  if ! install_since "$fork" "$dir/rebase-install.log"; then
    echo "the workspace's install failed after the rebase changed what it reads: $(grep -v '^[[:space:]]*$' "$dir/rebase-install.log" | tail -n 1)" > "$dir/rebase-check.log"
    checked=2
    cmd=""
  fi
  if [ "$gate" = 1 ]; then
    # The landing CI typechecks and tests the exact tree that lands, this change with whatever main and the batch
    # hold, so a check of the rebased branch alone here would only repeat it on Land's critical path.
    cmd=""
    unjudged=", not checked here: the landing CI judges it"
    if [ "${checked}" = 2 ]; then
      said="$(grep -v '^[[:space:]]*$' "$dir/rebase-check.log" | tail -n 1)"
      unjudged="${unjudged}; ${said}, so this worktree's dependencies are stale until an install passes"
      cast flow note "After rebasing $br onto $upstream ${said}. The landing CI judges the change, but this worktree's installed dependencies are from the old base until an install passes." -t progress > /dev/null
    fi
    checked=0
    printf '%s' "$gateread" | sed -n 's/.*"repository": *"\([^"]*\)".*/\1/p' | head -n 1 > "$unchecked"
  fi
  [ -n "$cmd" ] && { bash -c "$cmd" > "$dir/rebase-check.log" 2>&1; checked=$?; }
  if [ "${checked}" = 2 ]; then
    said="$(grep -v '^[[:space:]]*$' "$dir/rebase-check.log" | tail -n 1)"
    git reset -q --keep "$was"
    restore
    deps_back
    decides="ship decides on the branch as it was"
    if [ -n "$unseen" ]; then : > "$unchecked"; decides="it does not land"; else rm -f "$unchecked"; fi
    cast flow note "After rebasing $br onto $upstream no machine could run the project's check, and nothing else judges it before it lands, so ${decides}. The check said: ${said}" -t progress > /dev/null
    answer false false "no machine could run the check on the branch rebased onto $upstream: ${said}"
    exit 2
  elif [ "${checked}" != 0 ]; then
    said="$(tail -n 30 "$dir/rebase-check.log")"
    git reset -q --keep "$was"
    restore
    deps_back
    cast flow note "After rebasing $br onto $upstream the project's check fails, so the change no longer fits the default branch as it is now. The branch is as it was before the rebase. Rebase it, make the check pass, and hand off again. The check said:
$said" -t review > /dev/null
    answer true false "the check fails on the branch rebased onto $upstream"
    exit 1
  fi
  # The review of the branch before the rebase covers it after, once the run holds the link; a report that fails costs
  # the change one more review.
  head="$(git rev-parse HEAD)"
  [ "$head" = "$was" ] || cast flow record-rebase --from "$was" --to "$head" > /dev/null
  # The branch on the remote is the one the ship command lands; it follows the rebase. A push the remote
  # refuses (the lease, the network, credentials) leaves the remote unrebased: ship then decides on the
  # branch as it is, knowingly, and the worktree goes back to match it.
  if ! git push --no-follow-tags -q --force-with-lease origin "HEAD:$br" > "$dir/rebase-push.log" 2>&1; then
    said="$(tail -n 3 "$dir/rebase-push.log" | tr '\n' ' ')"
    git reset -q --keep "$was"
    restore
    deps_back
    answer false false "push of the rebased branch failed: $said"
    exit 2
  fi
  [ "$gate" = 1 ] || rm -f "$unchecked"
fi
answer true false "on $upstream at $(git rev-parse --short HEAD)${unjudged}"
exit 0
