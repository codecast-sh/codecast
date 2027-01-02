# Asks CI about the change as it stands and goes on at once (`cast ci early`): before the review, and after each fix.
# The quick tests (.codecast/quick-tests.toml) run first, here. When one fails, CI is not asked: the brief goes to
# <run>-ci-brief.md in the run's directory, and `quick_red` sends it to the session with its next fix. On
# 2027-01-02, 34 of 39 changes CI found red by their own fault failed a test of that kind, and heard so 7 minutes later,
# in a fix of its own. Anything that goes wrong here stops nothing: Land asks for what it lacks.
dir=$run_dir
run=$run_id
# A step's JSON is read from its whole output or a fenced block, so the verdict is fenced under CI's words.
verdict() { printf '```json\n{"quick_red": %s}\n```\n' "$1"; }
brief="$dir/${run}-ci-brief.md"
rm -f "$brief"
cd "$(cast ws path $worktree)" || exit 0
out="$(cast ci early HEAD --into "$default_branch" --run "$run")"
code=$?
if [ "$code" -eq 7 ]; then
  mkdir -p "$dir"
  printf '%s\n' "$out" > "$brief"
  printf '%s\n' "$out" | head -n 1
  verdict true
else
  printf '%s\n' "$out"
  verdict false
fi
exit 0
