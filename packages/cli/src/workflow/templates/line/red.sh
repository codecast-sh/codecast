# The prove station's check (LE8): the miss shows before anyone fixes it.
# Prints {"red", "dir", "why"} and always exits 0, so the edges route on the
# answer. The run's files are $run_dir, never committed.
wt="$(cast ws path $worktree)"
[ -n "$wt" ] && cd "$wt" || exit 1
dir=$run_dir
mkdir -p "$dir"
clean() { tail -c 300 "$1" 2>/dev/null | tr -d '\000-\037\\"'; }
answer() { printf '{"red": %s, "dir": "%s", "why": "%s"}\n' "$1" "$dir" "$2"; }
# The miss is shown on the base. A rerun reattaches this cause's branch with
# the last round's commits on it, so the run's own worktree goes to the merge
# base for the check and comes back to the branch after. It always returns to
# the run's branch, even when an earlier station left the worktree detached:
# returning to "wherever HEAD was" would leave it on the base and send the
# builder to work there. The base is where the branch leaves the default
# branch as the remote has it: a checkout's local copy can lag the remote by
# many commits, and a project's prove command measures from the remote too.
# `to_base with_proof` also brings along the proof: the changes of every
# commit on the branch marked with a `Line-Proof: $task_id` trailer, which
# prove.md has the prove station add to each commit it makes. A proof is often
# a case added to a file that already exists (a perf case, a test file), so
# red carries the proof's own diffs, never whole files at the branch's version:
# on a rerun the branch also holds an earlier round's fix, and every fix
# commit, including its hunks in a file the proof also touched, stays as the
# base has it. A proof whose diffs do not apply to the base without the fix is
# said so, since it could never fail there. So is a branch with commits and
# none marked: run on the bare base, a proof in a new file is missing and its
# test fails for that, a red for the wrong reason. The marker is in the
# message, so it survives the rebase station rewriting the commits.
home=$branch
proof=""
to_base() {
  local upstream=$default_branch base
  git rev-parse --verify --quiet "origin/$default_branch" >/dev/null && upstream="origin/$default_branch"
  base="$(git merge-base "$home" $upstream 2>/dev/null)"
  [ -n "$home" ] && trap 'git checkout -q "$home"' EXIT
  [ -n "$base" ] && [ "$(git rev-parse HEAD)" != "$base" ] || return 0
  [ -z "$(git status --porcelain --untracked-files=no)" ] || { answer false "the worktree has uncommitted changes, so it cannot go to the base to show the miss"; exit 0; }
  if [ "$1" = with_proof ]; then
    proof="$(git log --reverse --no-merges --format=%H --grep="^Line-Proof: $task_id\$" "$base..$home")"
    [ -n "$proof" ] || [ -z "$(git rev-list -n 1 "$base..$home")" ] || { answer false "no commit on the branch carries the trailer Line-Proof: $task_id, so the base cannot carry the proof and repro.sh was not run"; exit 0; }
  fi
  git checkout -q --detach "$base" || { answer false "could not check out the base $base"; exit 0; }
  trap 'git cherry-pick --quit >/dev/null 2>&1; git reset -q --hard; git checkout -q "$home"' EXIT
  [ -n "$proof" ] || return 0
  # Word splitting on the shas is wanted: one argument per commit, oldest first.
  if ! git cherry-pick --no-commit $proof > "$dir/red-proof.log" 2>&1; then
    local files
    files="$(git diff --name-only --diff-filter=U | tr '\n' ' ')"
    answer false "the proof's commits do not apply to the base without the rest of the branch${files:+ (in ${files% })}, so it cannot show the miss there: keep the proof's changes independent of any fix"
    exit 0
  fi
  return 0
}
if [ $category = prompt ]; then
  # A prompt's miss is shown by the project's prove command (LP4): it exits 0
  # only when every miss moment fails on the base and every guard passes.
  cmd=$line.commands.prove
  if [ -z "$cmd" ]; then
    cast task comment $task_id "This project's flow profile names no prove command, so the prove station passed without showing the miss." -t progress > /dev/null
    answer true "no prove command; passed with a note"
    exit 0
  fi
  to_base
  if bash -c "$cmd" > "$dir/prove.log" 2>&1; then
    answer true "the prove command shows the miss on the base"
  else
    answer false "the prove command did not show the miss on the base: $(clean "$dir/prove.log")"
  fi
  exit 0
fi
# A change to the line itself (line-map.md LX6) is shown on the line's own
# recorded runs: the prove station names them in line-proof.json, and every
# claim there is checked against the run records. When it also left a check it
# can rerun (repro.sh, for the line's graph, profile or a script), that check
# must fail on the base as well, the way a code cause's does.
if [ $category = line ]; then
  cast line proof-check "$dir/line-proof.json" > "$dir/line-proof.log" 2>&1 || { answer false "the flow proof does not hold: $(clean "$dir/line-proof.log")"; exit 0; }
  [ -f "$dir/repro.sh" ] || { answer true "$(clean "$dir/line-proof.log")"; exit 0; }
fi
[ -f "$dir/repro.sh" ] || { answer false "no repro.sh"; exit 0; }
to_base with_proof
if bash "$dir/repro.sh" > "$dir/red.log" 2>&1; then
  answer false "repro.sh passes before any fix, so it does not show the miss"
else
  answer true "repro.sh fails"
fi
